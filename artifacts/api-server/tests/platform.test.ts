import { compactProcessedCheckoutWebhooks } from "../src/lib/webhook-retention";
import { boundarySha256 } from '../src/data/rockwood/boundary';
import { ProviderEvidenceError } from '../src/lib/provider-balance-evidence';
import { inspectOriginalTestCharge, reconcileDispute, reconcilePayment } from "../src/lib/financial-holds";
import { processStripeEvent } from "../src/routes/payment-webhook";
import { processOrderTiming } from "../src/lib/order-timing";
import { processReservationExpiry } from "../src/lib/reservation-expiry";
import { runOrderWorkerTick } from "../src/lib/order-worker";
import { recordPayment } from "../src/lib/commerce";
import { pruneDriverLocations } from "../src/lib/duty-location";
import { runMaintenanceTick } from "../src/lib/maintenance-worker";
import { orderWorkerComponents, recordWorkerHeartbeat } from "../src/lib/worker-heartbeat";
import assert from "node:assert/strict";
import { before, after, test, type TestContext } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID,createHash,generateKeyPairSync } from "node:crypto";
import Stripe from "stripe";
import { eq, sql, inArray, and } from "drizzle-orm";
import app from "../src/app";
import {
  engine,
  db,
  guestSessionsTable,
  mobileAuthFlowsTable,
  telephoneConfirmationsTable,
  profilesTable,
  requestLimitsTable,
  workerHeartbeatsTable,
  restaurantsTable,
  menuCategoriesTable,
  menuItemsTable,
  addressesTable,
  restaurantHoursTable,
  ordersTable,
  orderEventsTable,
  orderIncidentsTable,
  partialRefundsTable,
  financialHoldsTable,
  providerBalanceEntriesTable,
  supportMessagesTable,
  supportCasesTable,
  orderItemsTable,
  paymentsTable,
  notificationsTable,
  auditLogsTable,
  payoutsTable,
  refundsTable,
  platformSettingsTable,
  financialOperationsTable,
  driverPresenceTable,
  driverApplicationsTable,
  driverOfferDeclinesTable,
  driverDutyLocationsTable,
  deliveryLocationsTable,
  deliveriesTable,
  webhookInboxTable,
  connectedAccountsTable,
  payoutProvisioningTable,
  ledgerTransactionsTable,
  ledgerLinesTable,
  notificationDevicesTable,
  pushDeliveriesTable,
} from "./database";
import { testPricing } from "../src/lib/testing/pricing";
import { fanOutPushNotifications, processPushDelivery, pushConfiguration } from "../src/lib/push";
import { processWebhookInbox } from "../src/lib/webhook-worker";
import { processPayoutProvisioning } from "../src/lib/payout-onboarding";
import { executeStripeOperation, processFinancialOperation, reconcileFinancialOperation } from "../src/lib/financial-operations";
import { postJournal, journalAllocation, journalRefund, journalReversal, journalTransfer } from "../src/lib/ledger";
import { enqueueFinancialOperation } from "../src/lib/finance-queue";
import { requireLockedDriverAccess } from "../src/lib/driver-access";
import { databaseNow } from "../src/lib/database-clock";
const ids = {
  customer: randomUUID(),
  other: randomUUID(),
  restaurant: randomUUID(),
  driver: randomUUID(),
  driver2: randomUUID(),
  unapproved: randomUUID(),
  admin: randomUUID(),
  business: randomUUID(),
  category: randomUUID(),
  item: randomUUID(),
  address: randomUUID(),
};
let server: ReturnType<typeof app.listen>;
let origin: string;
async function api(
  path: string,
  user: string | null,
  method = "GET",
  data?: unknown,
  key?: string,
) {
  const response = await fetch(`${origin}/api${path}`, {
    method,
    headers: {
      ...(user ? { "x-test-user": user } : {}),
      ...(data ? { "content-type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}
async function beforeMutationTransaction(
  send: () => ReturnType<typeof api>,
  change: () => Promise<unknown>,
) {
  const original = db.transaction.bind(db);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const started = new Promise<void>(resolve => entered = resolve);
  db.transaction = new Proxy(original, {
    async apply(target, receiver, args) {
      entered();
      await gate;
      return Reflect.apply(target, receiver, args);
    },
  });
  const pending = send();
  try {
    await Promise.race([started, pending.then(() => assert.fail("Request never entered its transaction"))]);
    await change();
    release();
    return await pending;
  } finally {
    db.transaction = original;
    release();
    await pending;
  }
}
async function fixturePosition() {
  return { latitude: 35.87, longitude: -84.68, accuracyMeters: 8, observedAt: (await databaseNow()).toISOString() };
}
const goOnline = async (driver: string) =>
  api("/driver/availability", driver, "PUT", { available: true, position: await fixturePosition() });

const input = () => ({
  restaurantId: ids.business,
  addressId: ids.address,
  items: [{ menuItemId: ids.item, quantity: 2 }],
  tipCents: 300,
});
async function create() {
  const quote = await api("/orders/quote", ids.customer, "POST", input());
  assert.equal(quote.status, 200, JSON.stringify(quote.data));
  const created = await api(
    "/orders",
    ids.customer,
    "POST",
    { ...input(), expectedTotalCents: quote.data.totalCents },
    randomUUID(),
  );
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data;
}
async function pay(id: string) {
  assert.equal(
    (await api(`/orders/${id}/checkout`, ids.customer, "POST")).status,
    200,
  );
  const result = await api(
    `/orders/${id}/sandbox-payment`,
    ids.customer,
    "POST",
    { outcome: "succeeded" },
  );
  assert.equal(result.status, 200, JSON.stringify(result.data));
}
async function ready(id: string) {
  await pay(id);
  for (const status of ["accepted", "preparing", "ready_for_pickup"]) {
    const result = await api(`/orders/${id}`, ids.restaurant, "PATCH", {
      status,
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
}
before(async () => {
  process.env.ROCOEATS_ORDERING_ENABLED="true";
  process.env.PAYMENT_PROVIDER = "sandbox";
  process.env.NODE_ENV = "test";
  process.env.API_MUTATION_LIMIT_PER_MINUTE = "10000";
  process.env.ROCOEATS_TEST_PAYOUTS_ENABLED = "true";
  process.env.API_ANONYMOUS_MUTATION_LIMIT_PER_MINUTE = "10000";
  delete process.env.STRIPE_SECRET_KEY;
  for (const file of (await readdir("../../lib/db/drizzle"))
    .filter((f) => f.endsWith(".sql"))
    .sort())
    await engine.exec(await readFile(`../../lib/db/drizzle/${file}`, "utf8"));
  await db
    .insert(platformSettingsTable)
    .values({ settingKey: "test_pricing", value: testPricing });
  for (const role of [
    "customer",
    "other",
    "restaurant",
    "driver",
    "driver2",
    "unapproved",
    "admin",
  ] as const)
    await db.insert(profilesTable).values({
      id: ids[role],
      clerkUserId: ids[role],
      displayName: `Test ${role}`,
      role:
        role === "other"
          ? "customer"
          : role === "driver2" || role === "unapproved"
            ? "driver"
            : role,
      driverApproved: role === "driver" || role === "driver2",
    });
  for (const profileId of [ids.driver, ids.driver2, ids.unapproved]) {
    await db.insert(driverPresenceTable).values({ profileId, available: true });
    if (profileId !== ids.unapproved)
      await db.insert(driverDutyLocationsTable).values({
        ...await fixturePosition(), profileId, observedAt: await databaseNow(),
      });
  }
  await db.insert(restaurantsTable).values({
    id: ids.business,
    ownerProfileId: ids.restaurant,
    name: "TEST FIXTURE ONLY",
    street1: "Test pickup",
    city: "Rockwood",
    postalCode: "37854",
    status: "approved",
    acceptingOrders: true,
  });
  for (let weekday = 0; weekday < 7; weekday++)
    await db.insert(restaurantHoursTable).values({
      restaurantId: ids.business,
      weekday,
      openTime: "00:00",
      closeTime: "24:00",
    });
  await db.insert(menuCategoriesTable).values({
    id: ids.category,
    restaurantId: ids.business,
    name: "Test category",
  });
  await db.insert(menuItemsTable).values({
    id: ids.item,
    restaurantId: ids.business,
    categoryId: ids.category,
    name: "Test item",
    priceCents: 1000,
  });
  await db.insert(addressesTable).values({
    id: ids.address,
    profileId: ids.customer,
    street1: "PRIVATE CUSTOMER STREET",
    city: "Rockwood",
    region: "TN",
    postalCode: "37854",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  await engine.close();
});
test("real relational HTTP platform flows", { timeout: 120000 }, async (t) => {
  t.afterEach(() => {
    delete process.env.ROCOEATS_PRIVATE_STAGING;
    delete process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS;
    process.env.ROCOEATS_ORDERING_ENABLED="true";
    process.env.PAYMENT_PROVIDER = "sandbox";
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    process.env.API_MUTATION_LIMIT_PER_MINUTE = "10000";
    process.env.ROCOEATS_TEST_PAYOUTS_ENABLED = "true";
    process.env.API_ANONYMOUS_MUTATION_LIMIT_PER_MINUTE = "10000";
  });
  await t.test("closed payout gate rejects administrator requests without changing financial records", async () => {
    delete process.env.ROCOEATS_TEST_PAYOUTS_ENABLED;
    const before = await db.select().from(financialOperationsTable);
    const response = await api(`/admin/payouts/${randomUUID()}/transfer`, ids.admin, 'POST');
    assert.equal(response.status, 503);
    assert.match(response.data.error, /payouts are disabled/i);
    assert.deepEqual(await db.select().from(financialOperationsTable), before);
    assert.equal((await api(`/admin/payouts/${randomUUID()}/transfer`, ids.customer, 'POST')).status,403);
  });
  await t.test("closed payout gate preserves queued and unknown transfer outcomes without calling provider", async () => {
    const order = await create(); await pay(order.id);
    const id = `transfer:disabled:${order.id}`;
    await db.transaction(tx => enqueueFinancialOperation(tx, {id, orderId:order.id, kind:'transfer', resourceId:randomUUID(), payload:{amount:100,currency:'usd',accountId:'acct_fixture'}}));
    delete process.env.ROCOEATS_TEST_PAYOUTS_ENABLED;
    for (const [firstAttemptAt,state] of [[null,'queued'],[new Date(),'queued'],[new Date(),'processing'],[new Date(),'pending']] as const) {
      await db.update(financialOperationsTable).set({firstAttemptAt,state,leaseExpiresAt:state === 'processing' ? new Date(0) : null}).where(eq(financialOperationsTable.id,id));
      const [before] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,id));
      let calls=0;
      await processFinancialOperation(async () => {calls++; throw Error('No provider send permitted');});
      assert.equal(calls,0);
      const [after] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,id));
      assert.deepEqual(after,before);
      await assert.rejects(executeStripeOperation(before), /payouts are disabled/i);
    }
    await db.delete(financialOperationsTable).where(eq(financialOperationsTable.id,id));
  });
  await t.test("closed ordering pauses untouched checkout and holds unknown attempts while other recovery continues", async () => {
    const fresh = await create();
    const ambiguous = await create();
    const separate = await create();
    const freshId = `checkout:closed:${fresh.id}`;
    const attemptedId = `checkout:closed:${ambiguous.id}`;
    const blockedExpiry = `expire:closed:${ambiguous.id}`;
    const independentExpiry = `expire:closed:${separate.id}`;
    const recentHistory = Array.from({ length: 200 }, (_, i) => ({
      id: `completed:closed:${separate.id}:${i}`, orderId: separate.id,
      resourceId: separate.id, kind: "expire_checkout", provider: "stripe_test",
      payload: {}, state: i % 2 ? "cancelled" : "succeeded", createdAt: new Date(),
    }));
    const prior = process.env.ROCOEATS_ORDERING_ENABLED;
    const [freshPayment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
      .where(eq(paymentsTable.orderId, fresh.id)).returning();
    const [separatePayment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
      .where(eq(paymentsTable.orderId, separate.id)).returning();
    await db.insert(financialOperationsTable).values([
      { id: freshId, orderId: fresh.id, resourceId: freshPayment.id, provider: "stripe_test", kind: "checkout", payload: { attempt: freshPayment.checkoutAttempt } },
      { id: attemptedId, orderId: ambiguous.id, resourceId: ambiguous.id, provider: "stripe_test", kind: "checkout", payload: {},
        state: "pending", attempts: 1, firstAttemptAt: new Date(1), nextAttemptAt: new Date(Date.now() + 60000) },
      { id: blockedExpiry, orderId: ambiguous.id, resourceId: ambiguous.id, provider: "stripe_test", kind: "expire_checkout", payload: {}, createdAt: new Date(2) },
      { id: independentExpiry, orderId: separate.id, resourceId: separatePayment.id, provider: "stripe_test", kind: "expire_checkout", payload: {}, createdAt: new Date(3) },
    ]);
    async function operation(id: string) {
      const [row] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id));
      return row;
    }
    try {
      process.env.ROCOEATS_ORDERING_ENABLED = "false";
      const pristine = await operation(freshId);
      const executed: string[] = [];
      await processFinancialOperation(async job => {
        executed.push(job.id);
        return { status: "expired" };
      });
      assert.deepEqual(executed, [independentExpiry]);
      assert.deepEqual(await operation(freshId), pristine);
      assert.equal((await operation(attemptedId)).errorCode, "CHECKOUT_PAUSED_WITH_UNKNOWN_OUTCOME");
      assert.equal((await operation(attemptedId)).state, "reconciliation");
      assert.equal((await operation(blockedExpiry)).attempts, 0);
      await db.insert(financialOperationsTable).values(recentHistory);
      const path = "/admin/financial-operations?openOnly=true";
      assert.equal((await api(path, ids.other)).status, 403);
      const open = await fetch(`${origin}/api${path}`, { headers: { "x-test-user": ids.admin } });
      assert.equal(open.status, 200);
      assert.equal(open.headers.get("cache-control"), "no-store");
      const queue = await open.json();
      assert.ok(queue.every((row: { state: string }) => !["succeeded", "cancelled"].includes(row.state)));
      const queued = (id: string) => queue.find((row: { id: string }) => row.id === id);
      assert.equal(queued(blockedExpiry).blockedByReconciliation, true);
      assert.equal(queued(blockedExpiry).attempts, 0);
      assert.equal(queued(freshId).blockedByReconciliation, false);
      assert.equal(queued(attemptedId).blockedByReconciliation, false);
      assert.equal((await operation(blockedExpiry)).attempts, 0);
      assert.deepEqual(executed, [independentExpiry]);
      await assert.rejects(executeStripeOperation(pristine), /ordering is not open/i);
      process.env.ROCOEATS_ORDERING_ENABLED = "true";
      await processFinancialOperation(async job => {
        executed.push(job.id);
        return { id: "cs_ordering_reopened_fixture", status: "open" };
      });
      assert.deepEqual(executed, [independentExpiry, freshId]);
      assert.equal((await operation(freshId)).state, "succeeded");
      assert.equal((await operation(attemptedId)).state, "reconciliation");
    } finally {
      if (prior === undefined) delete process.env.ROCOEATS_ORDERING_ENABLED;
      else process.env.ROCOEATS_ORDERING_ENABLED = prior;
      await db.delete(financialOperationsTable).where(inArray(financialOperationsTable.id, [freshId, attemptedId, blockedExpiry, independentExpiry, ...recentHistory.map(row => row.id)]));
    }
  });
  await t.test("checkout workers skip untouched expired reservations and leave them for inventory recovery", async () => {
    const expired = await create();
    const active = await create();
    const expiredId = `checkout:past-deadline:${expired.id}`;
    const activeId = `checkout:before-deadline:${active.id}`;
    const uncertainId = `checkout:uncertain-expired:${expired.id}`;
    const [expiredPayment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
      .where(eq(paymentsTable.orderId, expired.id)).returning();
    const [activePayment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
      .where(eq(paymentsTable.orderId, active.id)).returning();
    await db.update(ordersTable).set({ reservationExpiresAt: new Date(1) }).where(eq(ordersTable.id, expired.id));
    await db.insert(financialOperationsTable).values([
      { id: expiredId, orderId: expired.id, resourceId: expiredPayment.id, kind: "checkout", provider: "stripe_test", payload: {}, createdAt: new Date(1) },
      { id: activeId, orderId: active.id, resourceId: activePayment.id, kind: "checkout", provider: "stripe_test", payload: { attempt: activePayment.checkoutAttempt } },
    ]);
    try {
      const executed: string[] = [];
      await processFinancialOperation(async job => {
        executed.push(job.id);
        return { id: "cs_active_reservation_fixture", status: "open" };
      });
      assert.deepEqual(executed, [activeId]);
      const [skipped] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, expiredId));
      assert.equal(skipped.attempts, 0);
      assert.equal(skipped.firstAttemptAt, null);
      assert.equal(await processReservationExpiry(), true);
      const [cleaned] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, expiredId));
      assert.equal(cleaned.state, "cancelled");
      assert.equal((await api(`/orders/${expired.id}`, ids.customer)).data.status, "cancelled");
      await db.insert(financialOperationsTable).values({
        id: uncertainId, orderId: expired.id, resourceId: expiredPayment.id, kind: "checkout", provider: "stripe_test", payload: {},
        attempts: 1, firstAttemptAt: new Date(), nextAttemptAt: new Date(Date.now() + 60000),
      });
      assert.equal(await processFinancialOperation(async () => {
        throw new Error("An uncertain checkout must hold its dependent expiry");
      }), false);
      const [uncertain] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, uncertainId));
      assert.equal(uncertain.state, "reconciliation");
      assert.equal(uncertain.errorCode, "CHECKOUT_RESERVATION_CLOSED_WITH_UNKNOWN_OUTCOME");
      const [expiry] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, `expire:${expired.id}`));
      assert.equal(expiry.attempts, 0);
    } finally {
      await db.delete(financialOperationsTable).where(inArray(financialOperationsTable.id, [expiredId, activeId, uncertainId, `expire:${expired.id}`]));
    }
  });
  await t.test("proxied native auth isolates real clients, ignores forged prefixes and caps anonymous mutations atomically", async () => {
    const names=['RENDER','RENDER_EXTERNAL_URL','PUBLIC_APP_URL','ROCOEATS_PRIVATE_STAGING','PAYMENT_PROVIDER','API_ANONYMOUS_MUTATION_LIMIT_PER_MINUTE'];
    const prior=Object.fromEntries(names.map(n=>[n,process.env[n]]));
    Object.assign(process.env,{RENDER:'true',RENDER_EXTERNAL_URL:'https://localeats-delivery-app.onrender.com',PUBLIC_APP_URL:'https://localeats-delivery-app.onrender.com',ROCOEATS_PRIVATE_STAGING:'true',PAYMENT_PROVIDER:'stripe_test'});
    const start=async(client:string,prefix='192.0.2.66')=>fetch(origin+'/api/mobile/auth/start',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':`${prefix}, ${client}, 172.64.1.2, 10.0.0.1`},body:JSON.stringify({challenge:'X'.repeat(43)})});
    try {
      for(let i=0;i<20;i++) assert.equal((await start('198.51.100.71',`192.0.2.${i+1}`)).status,201);
      assert.equal((await start('198.51.100.71','192.0.2.200')).status,429);
      assert.equal((await start('198.51.100.72')).status,201);
      process.env.API_ANONYMOUS_MUTATION_LIMIT_PER_MINUTE='2';
      const results=await Promise.all(Array.from({length:3},()=>start('198.51.100.73')));
      assert.deepEqual(results.map(r=>r.status).sort(),[201,201,429]);
      const blocked=await start('198.51.100.73','192.0.2.201');assert.equal(blocked.status,429);assert.ok(Number(blocked.headers.get('retry-after'))>0);
      assert.equal((await start('198.51.100.74')).status,201);
    }finally{for(const [name,value] of Object.entries(prior)) if(value===undefined)delete process.env[name];else process.env[name]=value;}
  });
  await t.test("read-only retention status matches its effective gate without running cleanup or exposing configuration",async()=>{
    const prior=process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;
    const inboxBefore=await db.select().from(webhookInboxTable),auditBefore=await db.select().from(auditLogsTable);
    try{
      for(const value of [undefined,'false','true','PRIVATE_BAD_FLAG']){
        if(value===undefined)delete process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;else process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED=value;
        const response=await fetch(origin+'/readyz');const data=await response.json();
        assert.equal(data.database,true);assert.equal(data.webhookRetentionEnabled,value==='true');assert.equal(JSON.stringify(data).includes('PRIVATE_BAD_FLAG'),false);
        const health=await api('/admin/operational-health',ids.admin);assert.equal(health.status,200);assert.equal(health.data.webhookRetentionEnabled,data.webhookRetentionEnabled);
      }
      assert.deepEqual(await db.select().from(webhookInboxTable),inboxBefore);assert.deepEqual(await db.select().from(auditLogsTable),auditBefore);
    }finally{if(prior===undefined)delete process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;else process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED=prior;}
  });
  await t.test("opt-in webhook retention removes only excess PII from settled processed checkout receipts and preserves idempotency",async()=>{
    const order=await create();await pay(order.id);
    const eventId='evt_retention_'+randomUUID(),sessionId='cs_test_'+randomUUID().replaceAll('-',''),old=new Date(Date.now()-31*86400000);
    await db.update(paymentsTable).set({provider:'stripe_test',checkoutSessionId:sessionId,providerPaymentId:'pi_test_retention'}).where(eq(paymentsTable.orderId,order.id));
    const payload={id:eventId,type:'checkout.session.completed',livemode:false,created:1,data:{object:{id:sessionId,payment_intent:'pi_test_retention',metadata:{orderId:order.id,privateNote:'DO_NOT_RETAIN'},currency:'usd',amount_total:order.totalCents,payment_status:'paid',customer_email:'PRIVATE_EMAIL_FIXTURE',customer_details:{address:{line1:'PRIVATE_STREET_FIXTURE'}}}}};
    await db.insert(webhookInboxTable).values({id:eventId,eventType:payload.type,payload,state:'processed',processedAt:old,receivedAt:old});
    const protectedEvents=[['received',payload.type],['processing',payload.type],['dead_letter',payload.type],['reconciliation',payload.type],['processed','refund.updated']] as const;
    const protectedIds:string[]=[];
    for(const [state,eventType] of protectedEvents){const id=randomUUID();protectedIds.push(id);await db.insert(webhookInboxTable).values({id,eventType,payload,state,processedAt:old,receivedAt:old});}
    delete process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;
    assert.equal(await compactProcessedCheckoutWebhooks(),0);
    const holdId=randomUUID();await db.insert(financialHoldsTable).values({id:holdId,orderId:order.id,providerDisputeId:'dp_retention',amountCents:1,currency:'usd',providerStatus:'needs_response',lastEventCreated:1});
    try {
      process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED='true';
      assert.equal(await compactProcessedCheckoutWebhooks(),0);
      await db.update(financialHoldsTable).set({active:false}).where(eq(financialHoldsTable.id,holdId));
      const pendingId='retention:'+randomUUID();await db.transaction(tx=>enqueueFinancialOperation(tx,{id:pendingId,orderId:order.id,kind:'transfer',resourceId:randomUUID(),payload:{}}));
      assert.equal(await compactProcessedCheckoutWebhooks(),0);
      await db.update(financialOperationsTable).set({state:'cancelled'}).where(eq(financialOperationsTable.id,pendingId));
      await db.update(webhookInboxTable).set({processedAt:new Date()}).where(eq(webhookInboxTable.id,eventId));assert.equal(await compactProcessedCheckoutWebhooks(),0);
      await db.update(webhookInboxTable).set({processedAt:old}).where(eq(webhookInboxTable.id,eventId));
      await db.update(webhookInboxTable).set({payload:{...payload,data:{object:{...payload.data.object,amount_total:order.totalCents+1}}}}).where(eq(webhookInboxTable.id,eventId));assert.equal(await compactProcessedCheckoutWebhooks(),0);
      await db.update(webhookInboxTable).set({payload}).where(eq(webhookInboxTable.id,eventId));
      const financialBefore=await db.select().from(paymentsTable).where(eq(paymentsTable.orderId,order.id));
      const counts=await Promise.all([compactProcessedCheckoutWebhooks(),compactProcessedCheckoutWebhooks()]);assert.equal(counts.reduce((a,b)=>a+b,0),1);
      const [saved]=await db.select().from(webhookInboxTable).where(eq(webhookInboxTable.id,eventId));
      assert.equal(saved.state,'processed');assert.equal(saved.processedAt?.getTime(),old.getTime());assert.equal(saved.payload.id,eventId);
      assert.equal(JSON.stringify(saved.payload).includes('PRIVATE_'),false);assert.equal(JSON.stringify(saved.payload).includes('DO_NOT_RETAIN'),false);
      assert.match((saved.payload.rocoeatsRetention as any).payloadSha256,/^[a-f0-9]{64}$/);
      const duplicate=await db.insert(webhookInboxTable).values({id:eventId,eventType:payload.type,payload}).onConflictDoNothing().returning();assert.equal(duplicate.length,0);
      assert.equal(await compactProcessedCheckoutWebhooks(),0);
      assert.deepEqual(await db.select().from(paymentsTable).where(eq(paymentsTable.orderId,order.id)),financialBefore);
      const untouched=await db.select().from(webhookInboxTable).where(sql`${webhookInboxTable.id} <> ${eventId}`);
      assert.ok(untouched.filter(e=>JSON.stringify(e.payload).includes('PRIVATE_EMAIL_FIXTURE')).length>=protectedEvents.length);
    }finally{delete process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;await db.delete(webhookInboxTable).where(inArray(webhookInboxTable.id,protectedIds));}
  });
  await t.test("partial or mismatched provider reversals cannot fabricate full recovery receipts",async()=>{
    await goOnline(ids.driver);
    const order=await create();await ready(order.id);await api(`/driver/orders/${order.id}/claim`,ids.driver,'POST');await api(`/driver/orders/${order.id}/pickup`,ids.driver,'POST');
    const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');assert.equal((await api(`/driver/orders/${order.id}/deliver`,ids.driver,'POST',{code:code.data.code})).status,200);
    const [payout]=await db.select().from(payoutsTable).where(and(eq(payoutsTable.orderId,order.id),eq(payoutsTable.kind,'restaurant')));
    const transferId='tr_reversal_evidence_fixture';
    await db.transaction(async tx=>{await journalTransfer(tx,payout);await tx.update(payoutsTable).set({providerTransferId:transferId,status:'paid'}).where(eq(payoutsTable.id,payout.id));});
    const operationId=`reversal:${payout.id}`;
    await db.transaction(tx=>enqueueFinancialOperation(tx,{id:operationId,orderId:order.id,kind:'reversal',resourceId:payout.id,payload:{transferId}}));
    const [job]=await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,operationId));
    const resource=(Stripe as any).resources.Transfers.prototype,originalCreate=resource.createReversal,originalList=resource.listReversals;
    const [admin]=await db.select().from(profilesTable).where(eq(profilesTable.id,ids.admin));
    const valid={id:'trr_evidence_fixture',transfer:transferId,amount:payout.amountCents,currency:'usd',metadata:{orderId:order.id,operationId}};
    process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';
    let response:unknown={...valid,amount:payout.amountCents-1};let calls=0;
    resource.createReversal=async()=>{calls++;return response;};
    resource.listReversals=()=>({async *[Symbol.asyncIterator](){yield response;}});
    try{
      await assert.rejects(executeStripeOperation(job),/reversal.*match|reversal.*evidence/i);
      await db.update(financialOperationsTable).set({state:'reconciliation'}).where(eq(financialOperationsTable.id,job.id));
      const beforePayout=await db.select().from(payoutsTable).where(eq(payoutsTable.id,payout.id));
      for(const patch of [{amount:payout.amountCents-1},{currency:'eur'},{transfer:'tr_wrong_fixture'},{metadata:{orderId:randomUUID(),operationId}}]) {
        response={...valid,...patch};await assert.rejects(reconcileFinancialOperation(job.id,admin),/reversal.*match|reversal.*evidence/i);
        assert.deepEqual(await db.select().from(payoutsTable).where(eq(payoutsTable.id,payout.id)),beforePayout);
      }
      response=valid;assert.deepEqual(await executeStripeOperation(job),{id:valid.id,status:'succeeded'});
      const result=await reconcileFinancialOperation(job.id,admin);assert.ok(result);
      const [saved]=await db.select().from(payoutsTable).where(eq(payoutsTable.id,payout.id));assert.equal(saved.status,'reversed');assert.equal(saved.providerReversalId,valid.id);assert.equal(calls,2);
    }finally{resource.createReversal=originalCreate;resource.listReversals=originalList;await db.update(financialOperationsTable).set({state:'cancelled'}).where(eq(financialOperationsTable.id,job.id));}
  });
  await t.test('Firebase OAuth diagnostic is owner-only, manual, closed-gate, durable-limited and never sends messages or stores credentials',async()=>{
    const prior={...process.env},originalFetch=globalThis.fetch,path='/admin/firebase-oauth',bucket='firebase-oauth-diagnostic-v1';
    let calls=0,fail=false;
    const accessToken='private_synthetic_oauth_token_do_not_persist';
    const keys=generateKeyPairSync('rsa',{modulusLength:2048});
    const raw=JSON.stringify({type:'service_account',project_id:'rocoeats-3bd55',client_email:'rocoeats-staging-fcm@rocoeats-3bd55.iam.gserviceaccount.com',private_key:keys.privateKey.export({type:'pkcs8',format:'pem'})});
    const financialBefore=await db.select().from(financialOperationsTable),notificationsBefore=await db.select().from(notificationsTable);
    try{
      Object.assign(process.env,{LOCALEATS_ADMIN_CLERK_USER_IDS:ids.admin,ROCOEATS_PRIVATE_STAGING:'true',ROCOEATS_STAGING_TESTER_CLERK_USER_IDS:[ids.customer,ids.driver,ids.restaurant].join(','),ROCOEATS_ORDERING_ENABLED:'false',ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED:'false',ROCOEATS_PUSH_DELIVERY_ENABLED:'false',ROCOEATS_TEST_PAYOUTS_ENABLED:'false',ROCOEATS_WEBHOOK_RETENTION_ENABLED:'false',ROCOEATS_DELIVERY_AREA_MODE:'provisional_postal',PAYMENT_PROVIDER:'stripe_test',STRIPE_SECRET_KEY:'sk_test_fixture',FIREBASE_SERVICE_ACCOUNT_JSON:raw});
      globalThis.fetch=async(input,init)=>{
        const url=String(input);
        if(url.startsWith(origin+'/'))return originalFetch(input,init);
        assert.equal(url,'https://oauth2.googleapis.com/token','Diagnostic must never reach a message endpoint or arbitrary URL');
        assert.equal(init?.redirect,'error');calls++;
        await new Promise(resolve=>setTimeout(resolve,5));
        return fail?Response.json({error:accessToken},{status:401}):Response.json({access_token:accessToken,expires_in:3600});
      };
      assert.equal((await api(path,null)).status,401);
      assert.equal((await api(path,null,'POST',{confirmOAuthOnly:true})).status,401);
      for(const user of [ids.customer,ids.driver,ids.restaurant]){
        assert.equal((await api(path,user)).status,403);assert.equal((await api(path,user,'POST',{confirmOAuthOnly:true})).status,403);
      }
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS='';
      assert.equal((await api(path,ids.admin)).status,403);assert.equal((await api(path,ids.admin,'POST',{confirmOAuthOnly:true})).status,403);
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=ids.admin;
      await db.update(profilesTable).set({isActive:false}).where(eq(profilesTable.id,ids.admin));
      assert.equal((await api(path,ids.admin,'POST',{confirmOAuthOnly:true})).status,403);
      await db.update(profilesTable).set({isActive:true}).where(eq(profilesTable.id,ids.admin));
      for(const [name,value]of Object.entries({ROCOEATS_PRIVATE_STAGING:'false',ROCOEATS_ORDERING_ENABLED:'true',ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED:'true',ROCOEATS_PUSH_DELIVERY_ENABLED:'true',ROCOEATS_TEST_PAYOUTS_ENABLED:'true',ROCOEATS_WEBHOOK_RETENTION_ENABLED:'true',ROCOEATS_DELIVERY_AREA_MODE:'municipal',PAYMENT_PROVIDER:'sandbox',STRIPE_SECRET_KEY:'sk_live_fixture',FIREBASE_SERVICE_ACCOUNT_JSON:'{}'})){
        const before=process.env[name];process.env[name]=value;assert.equal((await api(path,ids.admin,'POST',{confirmOAuthOnly:true})).status,409,name);process.env[name]=before;
      }
      for(const body of [{},{confirmOAuthOnly:false},{confirmOAuthOnly:true,url:'https://untrusted.invalid'},{confirmOAuthOnly:true,credential:'sensitive_fixture'}])assert.equal((await api(path,ids.admin,'POST',body)).status,400);
      assert.equal((await api(path+'?target=other',ids.admin,'POST',{confirmOAuthOnly:true})).status,400);
      const status=await originalFetch(origin+'/api'+path,{headers:{'x-test-user':ids.admin}});
      assert.equal(status.headers.get('cache-control'),'no-store');assert.equal((await status.json()).ready,true);assert.equal(calls,0,'GET and rejected requests never contact Google');
      const responses=await Promise.all([api(path,ids.admin,'POST',{confirmOAuthOnly:true}),api(path,ids.admin,'POST',{confirmOAuthOnly:true})]);
      assert.deepEqual(responses.map(r=>r.status).sort(),[200,429]);assert.equal(calls,1);
      const success=responses.find(r=>r.status===200)!.data;assert.equal(success.authenticated,true);assert.equal(success.notificationSent,false);assert.equal(success.fcmPermissionVerified,false);
      const stored=await api(path,ids.admin);assert.equal(stored.data.ready,false);assert.equal(stored.data.lastRun.authenticated,true);assert.equal(calls,1,'Status refresh never repeats OAuth');
      const audit=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,bucket));
      assert.equal(audit.filter(r=>r.action==='firebase.oauth_started').length,1);assert.equal(audit.filter(r=>r.action==='firebase.oauth_completed').length,1);
      for(const marker of [accessToken,'PRIVATE KEY','client_email','private_key'])assert.equal(JSON.stringify({success,stored,audit}).includes(marker),false);
      await db.update(requestLimitsTable).set({expiresAt:sql`clock_timestamp()-interval '1 second'`}).where(eq(requestLimitsTable.bucketKey,bucket));
      fail=true;const failed=await api(path,ids.admin,'POST',{confirmOAuthOnly:true});assert.equal(failed.status,200);assert.equal(failed.data.authenticated,false);assert.equal(failed.data.code,'GOOGLE_OAUTH_UNAVAILABLE');assert.equal(calls,2);assert.equal(JSON.stringify(failed.data).includes(accessToken),false);
      assert.equal((await api(path,ids.admin,'POST',{confirmOAuthOnly:true})).status,429);assert.equal(calls,2);
      assert.deepEqual(await db.select().from(financialOperationsTable),financialBefore);assert.deepEqual(await db.select().from(notificationsTable),notificationsBefore);
    }finally{globalThis.fetch=originalFetch;process.env=prior;await db.update(profilesTable).set({isActive:true}).where(eq(profilesTable.id,ids.admin));await db.delete(requestLimitsTable).where(eq(requestLimitsTable.bucketKey,bucket));}
  });
  await t.test('FCM permission validation is owner-only, permanently one-shot and validation-only with no notification/financial writes',async()=>{
    const prior={...process.env},originalFetch=globalThis.fetch,path='/admin/fcm-permission-validation',settingKey='fcm_permission_validation_v1';
    const secret='synthetic_permission_token_private',privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
    let auth=0,validations=0,fail=false;
    const financialBefore=await db.select().from(financialOperationsTable),noticesBefore=await db.select().from(notificationsTable);
    try{
      Object.assign(process.env,{LOCALEATS_ADMIN_CLERK_USER_IDS:ids.admin,ROCOEATS_PRIVATE_STAGING:'true',ROCOEATS_STAGING_TESTER_CLERK_USER_IDS:[ids.customer,ids.restaurant,ids.driver].join(','),ROCOEATS_ORDERING_ENABLED:'false',ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED:'false',ROCOEATS_PUSH_DELIVERY_ENABLED:'false',ROCOEATS_TEST_PAYOUTS_ENABLED:'false',ROCOEATS_WEBHOOK_RETENTION_ENABLED:'false',ROCOEATS_DELIVERY_AREA_MODE:'provisional_postal',PAYMENT_PROVIDER:'stripe_test',STRIPE_SECRET_KEY:'sk_test_fixture',FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({type:'service_account',project_id:'rocoeats-3bd55',client_email:'rocoeats-staging-fcm@rocoeats-3bd55.iam.gserviceaccount.com',private_key:privateKey})});
      globalThis.fetch=async(input,init)=>{
        const url=String(input);if(url.startsWith(origin+'/'))return originalFetch(input,init);
        assert.equal(init?.redirect,'error');
        if(url==='https://oauth2.googleapis.com/token'){auth++;return Response.json({access_token:secret,expires_in:3600});}
        assert.equal(url,'https://fcm.googleapis.com/v1/projects/rocoeats-3bd55/messages:send');
        const body=JSON.parse(String(init?.body));assert.equal(body.validate_only,true);assert.deepEqual(body.message,{topic:'rocoeats-staging-permission-probe',data:{rocoeatsProbe:'permission-validation-only'}});validations++;
        await new Promise(resolve=>setTimeout(resolve,5));return fail?Response.json({error:secret},{status:403}):Response.json({name:'projects/rocoeats-3bd55/messages/fake_message_id'});
      };
      assert.equal((await api(path,null)).status,401);assert.equal((await api(path,null,'POST',{confirmValidationOnly:true})).status,401);
      for(const user of [ids.customer,ids.driver,ids.restaurant])assert.equal((await api(path,user,'POST',{confirmValidationOnly:true})).status,403);
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS='';assert.equal((await api(path,ids.admin,'POST',{confirmValidationOnly:true})).status,403);process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=ids.admin;
      for(const [key,value]of Object.entries({ROCOEATS_PUSH_DELIVERY_ENABLED:'true',ROCOEATS_ORDERING_ENABLED:'true',ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED:'true',ROCOEATS_TEST_PAYOUTS_ENABLED:'true',ROCOEATS_WEBHOOK_RETENTION_ENABLED:'true',ROCOEATS_DELIVERY_AREA_MODE:'municipal',PAYMENT_PROVIDER:'sandbox',FIREBASE_SERVICE_ACCOUNT_JSON:'{}'})){
        const old=process.env[key];process.env[key]=value;assert.equal((await api(path,ids.admin,'POST',{confirmValidationOnly:true})).status,409,key);process.env[key]=old;
      }
      for(const body of [{},{confirmValidationOnly:false},{confirmValidationOnly:true,validate_only:false},{confirmValidationOnly:true,token:'private_device_fixture'},{confirmValidationOnly:true,topic:'other'}])assert.equal((await api(path,ids.admin,'POST',body)).status,400);
      assert.equal((await api(path+'?target=other',ids.admin,'POST',{confirmValidationOnly:true})).status,400);
      const ready=await api(path,ids.admin);assert.equal(ready.data.ready,true);assert.equal(ready.data.allowanceUsed,false);assert.equal(auth,0);assert.equal(validations,0);
      const responses=await Promise.all([api(path,ids.admin,'POST',{confirmValidationOnly:true}),api(path,ids.admin,'POST',{confirmValidationOnly:true})]);assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
      const result=responses.find(r=>r.status===200)!.data;assert.equal(result.permissionValidated,true);assert.equal(result.validationOnly,true);assert.equal(result.notificationSent,false);assert.equal(result.deviceDeliveryVerified,false);assert.equal(auth,1);assert.equal(validations,1);
      const status=await api(path,ids.admin);assert.equal(status.data.ready,false);assert.equal(status.data.run.report.permissionValidated,true);assert.equal(status.data.allowanceUsed,true);
      assert.equal((await api(path,ids.admin,'POST',{confirmValidationOnly:true})).status,409);assert.equal(validations,1);
      const audit=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,settingKey));assert.equal(audit.filter(a=>a.action==='fcm.permission_validation_started').length,1);
      const [saved]=await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.settingKey,settingKey));
      for(const marker of [secret,'PRIVATE KEY','client_email','private_key'])assert.equal(JSON.stringify({result,status,audit,saved}).includes(marker),false);
      // New isolated local fixture for a failed first attempt; never a hosted reset.
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.settingKey,settingKey));fail=true;
      const failed=await api(path,ids.admin,'POST',{confirmValidationOnly:true});assert.equal(failed.data.permissionValidated,false);assert.equal(JSON.stringify(failed.data).includes(secret),false);
      assert.equal((await api(path,ids.admin,'POST',{confirmValidationOnly:true})).status,409);assert.equal(auth,2);assert.equal(validations,2);
      assert.deepEqual(await db.select().from(financialOperationsTable),financialBefore);assert.deepEqual(await db.select().from(notificationsTable),noticesBefore);
    }finally{globalThis.fetch=originalFetch;process.env=prior;await db.delete(platformSettingsTable).where(eq(platformSettingsTable.settingKey,settingKey));}
  });
  await t.test("public geocoding is owner-only, explicit, closed-gate and durable single-use across concurrent calls", async () => {
    const names = ["LOCALEATS_ADMIN_CLERK_USER_IDS", "ROCOEATS_PRIVATE_STAGING", "ROCOEATS_STAGING_TESTER_CLERK_USER_IDS", "ROCOEATS_ORDERING_ENABLED", "ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED", "PAYMENT_PROVIDER", "STRIPE_SECRET_KEY", "ROCOEATS_DELIVERY_AREA_MODE", "GEOCODIO_API_KEY", "ROCOEATS_GEOCODIO_PUBLIC_TEST_ENABLED"];
    const prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const originalFetch = globalThis.fetch;
    const secret = "fixture_geocodio_secret_not_real";
    let calls = 0;
    const path = "/admin/geocodio-public-test";
    try {
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = ids.admin;
      process.env.ROCOEATS_PRIVATE_STAGING = "true";
      process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = [ids.customer, ids.restaurant, ids.driver].join(",");
      process.env.ROCOEATS_ORDERING_ENABLED = "false";
      process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED = "false";
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      process.env.ROCOEATS_DELIVERY_AREA_MODE = "provisional_postal";
      delete process.env.ROCOEATS_GEOCODIO_PUBLIC_TEST_ENABLED;
      delete process.env.GEOCODIO_API_KEY;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname !== "api.geocod.io") return originalFetch(input, init);
        calls++;
        assert.equal(url.origin, "https://api.geocod.io");
        assert.equal(url.searchParams.has("api_key"), false);
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${secret}`);
        await new Promise(resolve => setTimeout(resolve, 5));
        return new Response('{"results":[]}', { headers: { "content-type": "application/json" } });
      };
      assert.equal((await api(path, null)).status, 401);
      for (const user of [ids.customer, ids.restaurant, ids.driver]) {
        assert.equal((await api(path, user)).status, 403);
        assert.equal((await api(path, user, "POST", { freeTierConfirmed: true })).status, 403);
      }
      delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      assert.equal((await api(path, ids.admin)).status, 403);
      assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 403);
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = ids.admin;
      const disabled = await api(path, ids.admin);
      assert.equal(disabled.status, 200);
      assert.equal(disabled.data.ready, false);
      assert.equal(disabled.data.run, null);
      assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 409);
      process.env.ROCOEATS_GEOCODIO_PUBLIC_TEST_ENABLED = "true";
      assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 409);
      process.env.GEOCODIO_API_KEY = secret;
      const untrusted = await originalFetch(`${origin}/api${path}`, { method: "POST", headers: { "x-test-user": ids.admin, cookie: "fixture=1", origin: "https://untrusted.example", "content-type": "application/json" }, body: JSON.stringify({ freeTierConfirmed: true }) });
      assert.equal(untrusted.status, 403);
      const privateStatus = await originalFetch(`${origin}/api${path}`, { headers: { "x-test-user": ids.admin } });
      assert.equal(privateStatus.headers.get("cache-control"), "no-store");
      await db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, ids.admin));
      try { assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 403); }
      finally { await db.update(profilesTable).set({ isActive: true }).where(eq(profilesTable.id, ids.admin)); }
      for (const body of [{}, { freeTierConfirmed: false }, { freeTierConfirmed: true, apiKey: secret }, { freeTierConfirmed: true, address: "private" }])
        assert.equal((await api(path, ids.admin, "POST", body)).status, 400);
      assert.equal((await api(path + "?address=private", ids.admin, "POST", { freeTierConfirmed: true })).status, 400);
      for (const [name, bad] of [["ROCOEATS_ORDERING_ENABLED", "true"], ["ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED", "true"], ["ROCOEATS_PRIVATE_STAGING", "false"], ["STRIPE_SECRET_KEY", "sk_live_fixture"], ["PAYMENT_PROVIDER", "sandbox"], ["ROCOEATS_DELIVERY_AREA_MODE", "municipal"]]) {
        const old = process.env[name]; process.env[name] = bad;
        assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 409);
        process.env[name] = old;
      }
      assert.equal(calls, 0);
      const responses = await Promise.all([api(path, ids.admin, "POST", { freeTierConfirmed: true }), api(path, ids.admin, "POST", { freeTierConfirmed: true })]);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
      assert.equal(calls, 5);
      const saved = await api(path, ids.admin);
      assert.equal(saved.data.run.state, "completed");
      assert.equal(saved.data.run.report.requestsMade, 5);
      assert.equal(saved.data.run.report.activationReady, false);
      assert.equal(JSON.stringify(saved.data).includes(secret), false);
      assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 409);
      assert.equal(calls, 5);
      const [row] = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.settingKey, "geocodio_public_api_v1"));
      await db.update(platformSettingsTable).set({ value: { state: "started", report: null } }).where(eq(platformSettingsTable.id, row.id));
      assert.equal((await api(path, ids.admin, "POST", { freeTierConfirmed: true })).status, 409, "Interrupted/unknown outcomes must also remain consumed");
      assert.equal(calls, 5);
    } finally {
      globalThis.fetch = originalFetch;
      for (const name of names) if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name];
    }
  });
  await t.test("native browser sign-in binds approval to state and PKCE, expires and consumes once without trusting client identities",async()=>{
    const oldOrigin=process.env.PUBLIC_APP_URL;
    process.env.PUBLIC_APP_URL="https://localeats-delivery-app.onrender.com";process.env.ROCOEATS_PRIVATE_STAGING="true";process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS=[ids.customer,ids.other].join(",");process.env.PAYMENT_PROVIDER="stripe_test";process.env.STRIPE_SECRET_KEY="sk_test_fixture";
    try{
      const originalPublic=process.env.CLERK_PUBLISHABLE_KEY;
      process.env.CLERK_PUBLISHABLE_KEY="pk_test_fixture";process.env.ROCOEATS_ORDERING_ENABLED="false";
      const readiness=await api("/mobile/readiness",null);assert.equal(readiness.status,200);assert.equal(readiness.data.privateTestStaging,true);assert.equal(readiness.data.orderingEnabled,false);assert.equal("secretKey" in readiness.data,false);
      assert.deepEqual(readiness.data.nativeAppReturnSchemes,{customer:'rocoeats',driver:'rocoeats-driver'});assert.equal(readiness.data.notificationDeviceStatusVersion,1);
      process.env.ROCOEATS_ORDERING_ENABLED="true";if(originalPublic===undefined)delete process.env.CLERK_PUBLISHABLE_KEY;else process.env.CLERK_PUBLISHABLE_KEY=originalPublic;
      const verifier="A".repeat(43),challenge=createHash("sha256").update(verifier).digest("base64url");
      const start=await api("/mobile/auth/start",null,"POST",{challenge});assert.equal(start.status,201,JSON.stringify(start.data));
      const id=start.data.id,url=new URL(start.data.authorizationUrl),state=new URLSearchParams(url.hash.slice(1)).get("state")!;
      assert.equal(url.origin,process.env.PUBLIC_APP_URL);assert.equal(url.search,"");
      assert.equal((await api("/mobile/auth/redeem",null,"POST",{id,verifier})).status,202);
      assert.equal((await api("/mobile/auth/approve",null,"POST",{id,state})).status,401);
      assert.equal((await api("/mobile/auth/approve",ids.customer,"POST",{id,state:"B".repeat(43)})).status,410);
      assert.equal((await api("/mobile/auth/approve",ids.customer,"POST",{id,state,userId:ids.admin})).status,400);
      assert.equal((await api("/mobile/auth/approve",ids.customer,"POST",{id,state})).status,200);
      assert.equal((await api("/mobile/auth/approve",ids.other,"POST",{id,state})).status,409);
      assert.equal((await api("/mobile/auth/redeem",null,"POST",{id,verifier:"C".repeat(43)})).status,403);
      const results=await Promise.all([api("/mobile/auth/redeem",null,"POST",{id,verifier}),api("/mobile/auth/redeem",null,"POST",{id,verifier})]);assert.deepEqual(results.map(r=>r.status).sort(),[200,410]);assert.equal(results.find(r=>r.status===200)!.data.ticket,`ticket_fixture_${ids.customer}`);
      const expired=await api("/mobile/auth/start",null,"POST",{challenge});await db.update(mobileAuthFlowsTable).set({expiresAt:new Date(Date.now()-1000)}).where(eq(mobileAuthFlowsTable.id,expired.data.id));assert.equal((await api("/mobile/auth/redeem",null,"POST",{id:expired.data.id,verifier})).status,410);
    }finally{if(oldOrigin===undefined)delete process.env.PUBLIC_APP_URL;else process.env.PUBLIC_APP_URL=oldOrigin;}
  });
  await t.test("native staging CORS admits only explicit app origins without granting business authorization",async()=>{
    const prior=process.env.NODE_ENV;process.env.NODE_ENV="production";process.env.ROCOEATS_PRIVATE_STAGING="true";process.env.PAYMENT_PROVIDER="stripe_test";process.env.STRIPE_SECRET_KEY="sk_test_fixture";
    try{
      for(const originHeader of ["https://localhost","capacitor://localhost"]){
        const r=await fetch(origin+"/api/profiles/me",{method:"OPTIONS",headers:{origin:originHeader,"access-control-request-method":"GET","access-control-request-headers":"authorization,x-rocoeats-guest-token"}});
        assert.equal(r.status,204);assert.equal(r.headers.get("access-control-allow-origin"),originHeader);
        assert.equal((await fetch(origin+"/api/profiles/me",{headers:{origin:originHeader}})).status,401);
      }
      const r=await fetch(origin+"/api/profiles/me",{method:"OPTIONS",headers:{origin:"https://evil.example.test","access-control-request-method":"GET"}});assert.equal(r.headers.get("access-control-allow-origin"),null);
      process.env.ROCOEATS_PRIVATE_STAGING="false";
      const closed=await fetch(origin+"/api/profiles/me",{method:"OPTIONS",headers:{origin:"https://localhost","access-control-request-method":"GET"}});assert.equal(closed.headers.get("access-control-allow-origin"),null);
    }finally{process.env.NODE_ENV=prior;}
  });
  await t.test("public discovery works with ordering closed while staging and customer mutations remain protected", async () => {
    const keys = ['ROCOEATS_PRIVATE_STAGING', 'ROCOEATS_ORDERING_ENABLED', 'ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED'] as const;
    const previous = keys.map(key => process.env[key]);
    try {
      process.env.ROCOEATS_PRIVATE_STAGING = 'false';
      process.env.ROCOEATS_ORDERING_ENABLED = 'false';
      process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED = 'false';
      const listing = await api('/restaurants', null);
      assert.equal(listing.status, 200);
      assert.ok(listing.data.some((r: {id: string}) => r.id === ids.business));
      for (const restaurant of listing.data) assert.deepEqual(Object.keys(restaurant).sort(), ['city','description','id','name','region']);
      assert.equal((await api(`/restaurants/${ids.business}`, null)).status, 200);
      assert.equal((await api('/orders/me', null)).status, 401);
      assert.equal((await api('/addresses/me', null)).status, 401);
      assert.equal((await api('/orders', ids.customer, 'POST', {...input(), expectedTotalCents: 10000}, randomUUID())).status, 503);
      process.env.ROCOEATS_PRIVATE_STAGING = 'true';
      assert.equal((await api('/restaurants', null)).status, 401);
      assert.equal((await api(`/restaurants/${ids.business}`, null)).status, 401);
    } finally {
      keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
    }
  });
  await t.test("private staging admits only server-listed identities and preserves role checks and signed webhooks", async () => {
    const previousOwners = process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
    try {
      process.env.ROCOEATS_PRIVATE_STAGING = "true";
      delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      assert.equal((await api("/restaurants", null)).status, 401);
      assert.equal((await api("/restaurants", ids.admin)).status, 403);
      const forged = await fetch(`${origin}/api/restaurants`, {headers: {"x-test-user": ids.other, "x-role": "admin", "x-staging-access": "true"}});
      assert.equal(forged.status, 403);
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = ids.admin;
      assert.equal((await api("/restaurants", ids.admin)).status, 200);
      process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = ` ${ids.customer} `;
      assert.equal((await api("/restaurants", ids.customer)).status, 200);
      assert.equal((await api("/admin/profiles", ids.customer)).status, 403);
      const quote = await api("/orders/quote", ids.customer, "POST", input());
      assert.equal(quote.status, 200);
      const orderInput = { ...input(), expectedTotalCents: quote.data.totalCents };
      for (const [actor, status] of [[null, 401], [ids.other, 403]] as const) {
        assert.equal((await api("/orders", actor, "POST", orderInput, randomUUID())).status, status);
        assert.equal((await api(`/orders/${randomUUID()}/checkout`, actor, "POST")).status, status);
      }
      process.env.ROCOEATS_ORDERING_ENABLED = "false";
      try {
        assert.equal((await api("/orders", ids.customer, "POST", orderInput, randomUUID())).status, 503);
      } finally {
        process.env.ROCOEATS_ORDERING_ENABLED = "true";
      }
      const webhook = await fetch(`${origin}/api/webhooks/stripe`, {method: "POST", headers: {"content-type":"application/json"}, body:"{}"});
      assert.equal(webhook.status, 503); // Reached signature configuration check, not staging authentication.
      assert.equal((await fetch(`${origin}/livez`)).status, 200);
    } finally {
      if (previousOwners === undefined) delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = previousOwners;
    }
  });
  await t.test("guest capabilities reuse real quote, reservation, payment, support and cancellation while isolating orders", async()=>{
    const guest=async(path:string,token:string|null,method="GET",data?:unknown,key?:string)=>{
      const r=await fetch(`${origin}/api${path}`,{method,headers:{...(token?{"X-RoCoEats-Guest-Token":token}:{}),...(data?{"Content-Type":"application/json"}:{}),...(key?{"Idempotency-Key":key}:{})},body:data?JSON.stringify(data):undefined});
      assert.equal(r.headers.get("cache-control"),"no-store");
      return {status:r.status,data:await r.json()};
    };
    assert.equal((await api("/restaurants",null)).status,200);
    assert.equal((await api("/guest/sessions",null,"POST",{name:"Guest fixture",email:"invalid",phone:"1234567890"})).status,400);
    assert.equal((await api("/guest/sessions",null,"POST",{name:"Guest fixture",email:"bad-phone@example.test",phone:"+++++++"})).status,400);
    const start=await api("/guest/sessions",null,"POST",{name:"Guest fixture",email:"guest@example.test",phone:"8655550100"});
    assert.equal(start.status,201); const token=start.data.token;
    assert.match(token,/^[A-Za-z0-9_-]{43}$/); assert.equal(JSON.stringify(start.data).includes("phone"),false);
    const [session]=await db.select().from(guestSessionsTable).where(eq(guestSessionsTable.email,"guest@example.test"));
    assert.notEqual(session.tokenHash,token); assert.equal(session.tokenHash.length,64);
    assert.equal((await guest("/guest/session",token)).data.orderId,null);
    assert.equal((await guest("/orders/me",null)).status,401);
    assert.equal((await guest("/guest/session","a".repeat(43))).status,401);
    assert.equal((await api("/admin/payment-setup",null)).status,401);
    const privileged=await fetch(`${origin}/api/admin/payment-setup`,{headers:{"X-RoCoEats-Guest-Token":token}});assert.equal(privileged.status,401);
    process.env.ROCOEATS_PRIVATE_STAGING="true";
    assert.equal((await api("/guest/sessions",null,"POST",{name:"Blocked",email:"blocked@example.test",phone:"8655550101"})).status,401);
    assert.equal((await guest("/guest/session",token)).status,200);
    assert.equal((await fetch(`${origin}/api/restaurants`,{headers:{"X-RoCoEats-Guest-Token":token}})).status,200);
    delete process.env.ROCOEATS_PRIVATE_STAGING;
    const address=await guest("/addresses/me",token,"POST",{street1:"Guest delivery street",city:"Rockwood",region:"TN",postalCode:"37854",isDefault:true});
    assert.equal(address.status,201,JSON.stringify(address.data));
    const outside = await guest('/addresses/me', token, 'POST', { street1: 'Unsupported fixture street', city: 'Rockwood', region: 'TN', postalCode: '37763' });
    assert.equal(outside.status, 201);
    assert.equal((await guest('/orders/quote', token, 'POST', { ...input(), addressId: outside.data.id, coverageApproved: true })).status, 409);
    const value={...input(),addressId:address.data.id};
    const quote=await guest("/orders/quote",token,"POST",value);assert.equal(quote.status,200);
    process.env.ROCOEATS_ORDERING_ENABLED="false";
    assert.equal((await guest("/orders",token,"POST",{...value,expectedTotalCents:quote.data.totalCents},randomUUID())).status,503);
    process.env.ROCOEATS_ORDERING_ENABLED="true";
    const key=randomUUID(), body={...value,expectedTotalCents:quote.data.totalCents};
    const results=await Promise.all([guest("/orders",token,"POST",body,key),guest("/orders",token,"POST",body,key)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);const order=results[0].data;
    assert.equal(results[1].data.id,order.id);
    assert.equal((await guest("/guest/session",token)).data.orderId,order.id);
    assert.equal((await guest("/orders",token,"POST",body,randomUUID())).status,409);
    assert.equal((await guest(`/orders/${randomUUID()}`,token)).status,404);
    assert.equal((await api(`/orders/${order.id}`,ids.other)).status,403);
    const nextInput={name:"Returning guest",email:"returning@example.test",phone:"8655550100",previousLinkSaved:true};
    assert.equal((await guest("/guest/session/next",token,"POST",nextInput)).status,409);
    assert.equal((await guest(`/orders/${order.id}/checkout`,token,"POST")).status,200);
    const checkoutUrl = "https://checkout.stripe.test/fixture";
    const [sandboxPayment] = await db.select().from(paymentsTable).where(eq(paymentsTable.orderId, order.id));
    await db.insert(financialOperationsTable).values({
      id: `guest-checkout-fixture:${order.id}`, orderId: order.id, kind: "checkout",
      resourceId: sandboxPayment.id, provider: "stripe_test", payload: {}, state: "succeeded",
      result: { id: "cs_guest_fixture", paymentId: "pi_guest_fixture", status: "open", url: checkoutUrl },
    });
    const operationsPath = `/orders/${order.id}/financial-operations`;
    assert.equal((await guest(operationsPath, token)).data[0].result.url, null);
    await db.update(paymentsTable).set({ provider: "stripe_test", checkoutSessionId: "cs_guest_fixture" })
      .where(eq(paymentsTable.id, sandboxPayment.id));
    const openCheckout = await guest(operationsPath, token);
    assert.deepEqual(openCheckout.data[0].result, { status: "open", url: checkoutUrl });
    process.env.ROCOEATS_ORDERING_ENABLED="false";
    const closedOrdering = await guest(operationsPath, token);
    assert.equal(closedOrdering.status, 200);
    assert.deepEqual(closedOrdering.data[0].result, { status: "open", url: null });
    assert.equal((await api(operationsPath, ids.admin)).data[0].result.url, null);
    process.env.ROCOEATS_ORDERING_ENABLED="true";
    assert.deepEqual((await guest(operationsPath, token)).data[0].result, openCheckout.data[0].result);
    const [reservation] = await db.select({ expiresAt: ordersTable.reservationExpiresAt }).from(ordersTable).where(eq(ordersTable.id, order.id));
    await db.update(ordersTable).set({ reservationExpiresAt: new Date(0) }).where(eq(ordersTable.id, order.id));
    assert.deepEqual((await guest(operationsPath, token)).data[0].result, { status: "open", url: null });
    await db.update(ordersTable).set({ reservationExpiresAt: reservation.expiresAt }).where(eq(ordersTable.id, order.id));
    await db.update(paymentsTable).set({ status: "failed" }).where(eq(paymentsTable.orderId, order.id));
    assert.deepEqual((await guest(operationsPath, token)).data[0].result, { status: "open", url: null });
    await db.update(paymentsTable).set({
      status: "pending", provider: sandboxPayment.provider, checkoutSessionId: sandboxPayment.checkoutSessionId,
    }).where(eq(paymentsTable.id, sandboxPayment.id));
    assert.equal((await guest(`/admin/orders/${order.id}/payment-verification`, token)).status, 401);
    // Provider and identity adapters are simulated here. Production guests cannot invoke the simulator.
    await db.transaction(tx=>recordPayment(tx,order.id,`sandbox_guest_${order.id}`,order.totalCents,"usd"));
    const guestPayment = await guest(`/orders/${order.id}/payment`, token);
    assert.equal(guestPayment.data.payment.status, "succeeded");
    assert.equal((await api(`/orders/${order.id}`, ids.admin)).data.status, "placed");
    assert.deepEqual((await guest(operationsPath, token)).data[0].result, { status: "open", url: null });
    assert.equal("providerPaymentId" in guestPayment.data.payment, false);
    assert.equal("checkoutSessionId" in guestPayment.data.payment, false);
    const support=await guest("/support/cases",token,"POST",{id:randomUUID(),orderId:order.id,category:"delivery",subject:"Guest question",message:"Please confirm the delivery details."});assert.equal(support.status,201);
    assert.equal((await guest("/support/cases",token)).data.length,1);
    assert.equal((await guest(`/orders/${order.id}/cancel`,token,"POST",{reason:"Guest changed plans before acceptance"})).status,200);
    assert.equal((await guest(`/orders/${order.id}`,token)).data.status,"cancelled");
    const guestRefund = await guest(`/orders/${order.id}/payment`, token);
    assert.equal(guestRefund.data.refund.status, "succeeded");
    assert.equal("providerRefundId" in guestRefund.data.refund, false);
    const transferId = `private-transfer-fixture:${order.id}`;
    await db.insert(financialOperationsTable).values({
      id: transferId, orderId: order.id, kind: "transfer", resourceId: order.id,
      provider: "stripe_test", payload: {}, state: "succeeded",
      result: { id: "tr_private_fixture", destination: "acct_private_fixture", amount: 699 },
    });
    const closedCheckout = await guest(operationsPath, token);
    assert.deepEqual(closedCheckout.data.map((entry: { kind: string }) => entry.kind), ["checkout"]);
    assert.deepEqual(closedCheckout.data.find((entry: { kind: string }) => entry.kind === "checkout").result, { status: "open", url: null });
    const [payment]=await db.select().from(paymentsTable).where(eq(paymentsTable.orderId,order.id));assert.equal(payment.status,"refunded");
    process.env.ROCOEATS_PRIVATE_STAGING="true";
    const next=await guest("/guest/session/next",token,"POST",nextInput);assert.equal(next.status,201);
    assert.notEqual(next.data.token,token);
    assert.equal((await guest("/guest/session",next.data.token)).data.orderId,null);
    assert.equal((await guest(`/orders/${order.id}`,next.data.token)).status,404);
    assert.equal((await guest(`/orders/${order.id}`,token)).data.status,"cancelled");
    delete process.env.ROCOEATS_PRIVATE_STAGING;
    const [profile]=await db.select().from(profilesTable).where(eq(profilesTable.id,session.profileId));
    assert.equal(profile.role,"customer");assert.equal(profile.clerkUserId.startsWith("guest_"),true);
    // Verified capability possession AND a real authenticated customer are necessary for association.
    const claim=await fetch(`${origin}/api/guest/claim`,{method:"POST",headers:{"x-test-user":ids.other,"X-RoCoEats-Guest-Token":token}});assert.equal(claim.status,200);
    assert.equal((await guest("/guest/session",token)).status,401);
    assert.equal((await api(`/orders/${order.id}`,ids.other)).status,200);
    const memberOperations = await api(operationsPath, ids.other);
    assert.deepEqual(memberOperations.data, closedCheckout.data);
    const memberPayment = await api(`/orders/${order.id}/payment`, ids.other);
    assert.deepEqual(memberPayment.data, guestRefund.data);
    assert.equal((await api("/admin/financial-operations", ids.admin)).data.some((entry: { id: string }) => entry.id === transferId), true);
    assert.equal((await api("/admin/financial-operations", ids.other)).status, 403);
    assert.equal((await api("/support/cases",ids.other)).data.some((c:any)=>c.id===support.data.id),true);
    const second=await api("/guest/sessions",null,"POST",{name:"Expiry fixture",email:"expiry@example.test",phone:"8655550102"});
    await db.update(guestSessionsTable).set({createdAt:new Date(Date.now()-2*86400000),expiresAt:new Date(Date.now()-86400000)}).where(eq(guestSessionsTable.email,"expiry@example.test"));
    assert.equal((await guest("/guest/session",second.data.token)).status,401);
    const third=await api("/guest/sessions",null,"POST",{name:"Revoked fixture",email:"revoke@example.test",phone:"8655550103"});
    assert.equal((await guest("/guest/session",third.data.token,"DELETE")).status,200);
    assert.equal((await guest("/guest/session",third.data.token)).status,401);
  });
  await t.test("telephone dispatch confirms exact approved food before checkout, fences conflicts and activates fulfillment only after payment",async()=>{
    await db.update(restaurantsTable).set({phone:"8655550100"}).where(eq(restaurantsTable.id,ids.business));
    assert.equal((await api(`/admin/restaurants/${ids.business}/receipt-mode`,ids.restaurant,"PUT",{mode:"telephone",expectedMode:"electronic"})).status,403);
    assert.equal((await api(`/admin/restaurants/${ids.business}/receipt-mode`,ids.admin,"PUT",{mode:"telephone",expectedMode:"electronic"})).status,200);
    const order=await create();
    const [snapshot]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));assert.equal(snapshot.confirmationMode,"telephone");
    assert.equal((await api(`/orders/${order.id}/confirmation`,ids.other)).status,404);
    assert.equal((await api(`/orders/${order.id}/confirmation`,ids.customer)).data.status,"pending");
    assert.equal((await api(`/orders/${order.id}/checkout`,ids.customer,"POST")).status,409);
    assert.equal((await api(`/orders/${order.id}`,ids.admin,"PATCH",{status:"accepted"})).status,409);
    assert.equal((await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.driver,"POST",{})).status,403);
    const queue=await api("/admin/telephone-orders",ids.admin);assert.equal(queue.status,200);assert.equal(queue.data.some((o:any)=>o.order.id===order.id && o.items.length===1 && o.restaurant.phone==="8655550100"),true);
    const note="Spoke with restaurant; checking all modifiers and availability";
    const contact={requestId:randomUUID(),version:1,action:"contact",note};
    const contactResult=await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",contact);assert.equal(contactResult.status,200);
    assert.equal((await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",contact)).status,200);
    const accept={requestId:randomUUID(),version:2,action:"accept",note:"Restaurant confirms all items at the approved food price; wait for payment",preparationMinutes:20,confirmedSubtotalCents:order.subtotalCents,allItemsAvailable:true};
    assert.equal((await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",{...accept,confirmedSubtotalCents:order.subtotalCents+1})).status,409);
    const race=await Promise.all([api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",accept),api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:2,action:"reject",note:"Conflicting dispatcher response"})]);
    assert.equal(race[0].status===200||race[1].status===200,true);assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
    const confirmation=await api(`/orders/${order.id}/confirmation`,ids.customer);
    if(confirmation.data.status==="accepted"){
      assert.equal((await api(`/orders/${order.id}`,ids.customer)).data.status,"placed");
      await pay(order.id);
      assert.equal((await api(`/orders/${order.id}`,ids.customer)).data.status,"accepted");
      assert.equal((await api(`/orders/${order.id}`,ids.restaurant,"PATCH",{status:"preparing"})).status,200);
      await api(`/orders/${order.id}/cancel`,ids.admin,"POST",{reason:"Telephone fixture cleanup after payment"});
    } else {
      assert.equal((await api(`/orders/${order.id}`,ids.customer)).data.status,"cancelled");
      assert.equal((await api(`/orders/${order.id}/checkout`,ids.customer,"POST")).status,409);
    }
    const confirmed=await create();
    assert.equal((await api(`/admin/orders/${confirmed.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:1,action:"contact",note:"Reached restaurant contact"})).status,200);
    assert.equal((await api(`/admin/orders/${confirmed.id}/telephone-confirmation`,ids.admin,"POST",{...accept,requestId:randomUUID()})).status,200);
    assert.equal((await api(`/orders/${confirmed.id}`,ids.customer)).data.status,"placed");
    await pay(confirmed.id);
    assert.equal((await api(`/orders/${confirmed.id}`,ids.customer)).data.status,"accepted");
    assert.equal((await api(`/orders/${confirmed.id}`,ids.restaurant,"PATCH",{status:"preparing"})).status,200);
    await api(`/orders/${confirmed.id}/cancel`,ids.admin,"POST",{reason:"Confirmed telephone fixture cleanup"});
    const rejected=await create();
    const result=await api(`/admin/orders/${rejected.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:1,action:"reject",note:"Restaurant item unavailable; no price substitution approved"});assert.equal(result.status,200);
    assert.equal((await api(`/orders/${rejected.id}`,ids.customer)).data.status,"cancelled");
    const pending=await create();
    await db.update(ordersTable).set({placedAt:new Date(Date.now()-10*60000),timingReviewAt:new Date(Date.now()-1)}).where(eq(ordersTable.id,pending.id));
    for(let i=0;i<100;i++){const [incident]=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,pending.id));if(incident)break;if(!await processOrderTiming())break;}
    assert.equal((await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,pending.id))).some(i=>i.kind==="restaurant_response"),true);
    await db.update(ordersTable).set({reservationExpiresAt:new Date(Date.now()-1)}).where(eq(ordersTable.id,pending.id));
    const expired=await api(`/admin/orders/${pending.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:1,action:"contact",note:"Restaurant call reached after reservation expiry"});assert.equal(expired.status,410);
    assert.equal((await api(`/orders/${pending.id}`,ids.customer)).data.status,"cancelled");
    await api(`/admin/restaurants/${ids.business}/receipt-mode`,ids.admin,"PUT",{mode:"electronic",expectedMode:"telephone"});
    assert.equal((await db.select().from(notificationsTable).where(eq(notificationsTable.orderId,pending.id))).some(n=>n.title==="Call restaurant to confirm order"),true);
  });
  await t.test("guest telephone delivery reaches real restaurant, driver handoff, earnings and ledger while restricting guest contact",async()=>{
    const start=await api("/guest/sessions",null,"POST",{name:"Delivery guest",email:"delivery-guest@example.test",phone:"8655550199"});assert.equal(start.status,201);
    const token=start.data.token;
    const guest=async(path:string,method="GET",data?:unknown,key?:string)=>{
      const r=await fetch(`${origin}/api${path}`,{method,headers:{"X-RoCoEats-Guest-Token":token,...(data?{"Content-Type":"application/json"}:{}),...(key?{"Idempotency-Key":key}:{})},body:data?JSON.stringify(data):undefined});return {status:r.status,data:await r.json()};
    };
    await api(`/admin/restaurants/${ids.business}/receipt-mode`,ids.admin,"PUT",{mode:"telephone",expectedMode:"electronic"});
    const address=await guest("/addresses/me","POST",{street1:"Private guest destination",city:"Rockwood",region:"TN",postalCode:"37854",isDefault:true,deliveryInstructions:"Call on arrival"});assert.equal(address.status,201);
    const value={...input(),addressId:address.data.id};const quote=await guest("/orders/quote","POST",value);assert.equal(quote.status,200);
    const saved=await guest("/orders","POST",{...value,expectedTotalCents:quote.data.totalCents},randomUUID());assert.equal(saved.status,201);const order=saved.data;
    assert.equal((await guest(`/orders/${order.id}/confirmation`)).data.status,"pending");
    assert.equal((await guest(`/orders/${order.id}/checkout`,"POST")).status,409);
    await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:1,action:"contact",note:"Telephone guest fixture restaurant reached"});
    assert.equal((await api(`/admin/orders/${order.id}/telephone-confirmation`,ids.admin,"POST",{requestId:randomUUID(),version:2,action:"accept",note:"Restaurant confirms every item and modifier at approved price",preparationMinutes:15,confirmedSubtotalCents:order.subtotalCents,allItemsAvailable:true})).status,200);
    assert.equal((await guest(`/orders/${order.id}/checkout`,"POST")).status,200);
    // Only the provider adapter is simulated. Order, dispatch, proof and accounting use actual relational HTTP operations.
    await db.transaction(tx=>recordPayment(tx,order.id,`sandbox_guest_delivery_${order.id}`,order.totalCents,"usd"));
    for(const status of ["preparing","ready_for_pickup"])assert.equal((await api(`/orders/${order.id}`,ids.restaurant,"PATCH",{status})).status,200);
    const driver=randomUUID();await db.insert(profilesTable).values({id:driver,clerkUserId:driver,displayName:"Guest delivery courier",role:"driver",driverApproved:true});
    assert.equal((await goOnline(driver)).status,200);
    assert.equal((await api(`/orders/${order.id}/guest-contact`,driver)).status,403);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,driver,"POST")).status,201);
    const contact=await api(`/orders/${order.id}/guest-contact`,driver);assert.equal(contact.status,200);assert.equal(contact.data.phone,"8655550199");assert.equal("email" in contact.data,false);
    assert.equal((await api(`/orders/${order.id}/guest-contact`,ids.other)).status,403);
    assert.equal((await guest(`/orders/${order.id}/guest-contact`)).status,401);
    assert.equal((await api(`/orders/${order.id}/guest-contact`,ids.admin)).data.email,"delivery-guest@example.test");
    assert.equal((await api(`/driver/orders/${order.id}/arrive`,driver,"POST")).status,200);
    assert.equal((await guest(`/orders/${order.id}/tracking`)).data.assignedDriver.displayName,"Guest delivery courier");
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,driver,"POST")).status,200);
    const code=await guest(`/orders/${order.id}/delivery-code`,"POST");assert.equal(code.status,200);
    const delivered=await api(`/driver/orders/${order.id}/deliver`,driver,"POST",{code:code.data.code});assert.equal(delivered.status,200);
    assert.equal((await api(`/driver/orders/${order.id}/deliver`,driver,"POST",{code:code.data.code})).status,200);
    assert.equal((await guest(`/orders/${order.id}`)).data.status,"delivered");
    assert.equal((await guest(`/orders/${order.id}/delivery-proof`)).data.method,"customer_code");
    assert.equal((await api(`/orders/${order.id}/guest-contact`,driver)).status,403);
    const earnings=await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id));assert.equal(earnings.length,2);assert.equal(earnings.find(e=>e.kind==="driver")?.recipientProfileId,driver);
    const journals=await db.select({line:ledgerLinesTable}).from(ledgerLinesTable).innerJoin(ledgerTransactionsTable,eq(ledgerTransactionsTable.id,ledgerLinesTable.transactionId)).where(eq(ledgerTransactionsTable.orderId,order.id));assert.ok(journals.length>0);assert.equal(journals.reduce((n,e)=>n+e.line.amountCents,0),0);
    const support=await guest("/support/cases","POST",{id:randomUUID(),orderId:order.id,category:"delivery",subject:"Delivered guest order support",message:"Please confirm my test delivery receipt details."});assert.equal(support.status,201);
    await api("/driver/availability",driver,"PUT",{available:false});
    await api(`/admin/restaurants/${ids.business}/receipt-mode`,ids.admin,"PUT",{mode:"electronic",expectedMode:"telephone"});
  });
  await t.test("telephone decisions and receipt-mode changes require current administrator access", async () => {
    const dispatcher = randomUUID();
    await db.insert(profilesTable).values({
      id: dispatcher, clerkUserId: dispatcher, displayName: "Telephone authority fixture", role: "admin",
    });
    const receiptModePath = `/admin/restaurants/${ids.business}/receipt-mode`;
    const telephoneMode = { mode: "telephone", expectedMode: "electronic" };
    try {
      const suspended = await beforeMutationTransaction(
        () => api(receiptModePath, dispatcher, "PUT", telephoneMode),
        () => db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, dispatcher)),
      );
      assert.equal(suspended.status, 403);
      const [restaurant] = await db.select().from(restaurantsTable).where(eq(restaurantsTable.id, ids.business));
      assert.equal(restaurant.receiptMode, "electronic");

      assert.equal((await api(receiptModePath, ids.admin, "PUT", telephoneMode)).status, 200);
      const order = await create();
      await db.update(profilesTable).set({ isActive: true }).where(eq(profilesTable.id, dispatcher));
      const decisionPath = `/admin/orders/${order.id}/telephone-confirmation`;
      const rejected = await beforeMutationTransaction(
        () => api(decisionPath, dispatcher, "POST", {
          requestId: randomUUID(), version: 1, action: "reject", note: "Telephone authority fixture response",
        }),
        () => db.update(profilesTable).set({ role: "customer" }).where(eq(profilesTable.id, dispatcher)),
      );
      assert.equal(rejected.status, 403);
      const [confirmation] = await db.select().from(telephoneConfirmationsTable)
        .where(eq(telephoneConfirmationsTable.orderId, order.id));
      assert.equal(confirmation.status, "pending");
      assert.equal(confirmation.version, 1);
      const [payment] = await db.select().from(paymentsTable).where(eq(paymentsTable.orderId, order.id));
      assert.equal(payment.status, "pending");
      assert.equal((await api(`/orders/${order.id}`, ids.customer)).data.status, "placed");
      assert.equal((await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close telephone authority fixture" })).status, 200);
    } finally {
      await api(receiptModePath, ids.admin, "PUT", { mode: "electronic", expectedMode: "telephone" });
    }
  });
  await t.test("Stripe checkout refuses provider I/O until a test webhook is configured", async () => {
    const { createTestCheckout } = await import("../src/lib/payment-provider");
    const order = await create();
    process.env.PAYMENT_PROVIDER = "stripe_test";
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
    await assert.rejects(createTestCheckout({id: randomUUID(), totalCents: 100}, 1), /webhook before checkout/);
    assert.equal((await api(`/orders/${order.id}/checkout`, ids.customer, "POST")).status, 503);
  });
  await t.test("payment setup is administrator-only, redacted and never enables ordering or accepts keys from clients",async()=>{
    process.env.ROCOEATS_ORDERING_ENABLED='false';
    assert.equal((await api('/admin/payment-setup',null)).status,401);
    assert.equal((await api('/admin/payment-setup',ids.restaurant)).status,403);
    assert.equal((await api('/admin/payment-setup/verify',ids.driver,'POST',{})).status,403);
    const state=await api('/admin/payment-setup',ids.admin);assert.equal(state.status,200);
    assert.equal(state.data.liveChargesEnabled,false);assert.equal(state.data.testProviderConfigured,false);
    assert.ok(state.data.requiredEvents.includes('charge.dispute.created'));
    assert.equal(JSON.stringify(state.data).includes('STRIPE_SECRET_KEY'),false);
    assert.equal((await api('/admin/payment-setup/verify',ids.admin,'POST',{secretKey:'sk_test_do_not_accept'})).status,400);
    assert.equal((await api('/admin/payment-setup/verify',ids.admin,'POST',{})).status,503);
    const id = "evt_setup_metadata_fixture";
    const receivedAt = new Date();
    await db.insert(webhookInboxTable).values({
      id, eventType: "checkout.session.completed", receivedAt,
      payload: { fixture: "payload-must-stay-in-inbox" },
    });
    try {
      const received = (await api("/admin/payment-setup", ids.admin)).data;
      assert.deepEqual(received.latestSignedEvent, {
        id, type: "checkout.session.completed", state: "received",
        receivedAt: receivedAt.toISOString(), processedAt: null,
      });
      assert.equal(received.lastAcceptedSignedEventAt, receivedAt.toISOString());
      assert.equal(JSON.stringify(received).includes("payload-must-stay-in-inbox"), false);
      const processedAt = new Date();
      await db.update(webhookInboxTable).set({ state: "processed", processedAt })
        .where(eq(webhookInboxTable.id, id));
      const processed = (await api("/admin/payment-setup", ids.admin)).data.latestSignedEvent;
      assert.equal(processed.state, "processed");
      assert.equal(processed.processedAt, processedAt.toISOString());
    } finally {
      await db.delete(webhookInboxTable).where(eq(webhookInboxTable.id, id));
    }
    assert.equal(state.data.orderingEnabled,false);
    assert.equal(process.env.ROCOEATS_ORDERING_ENABLED,'false');
  });
  await t.test("ordering defaults closed; receipts and cancellations recover while new orders and checkout are blocked",async()=>{
    const order=await create();const quote=await api('/orders/quote',ids.customer,'POST',input());
    const [saved]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));
    try{for(const value of [undefined,'false','TRUE','1']){if(value===undefined)delete process.env.ROCOEATS_ORDERING_ENABLED;else process.env.ROCOEATS_ORDERING_ENABLED=value;
      assert.equal((await api('/commerce/config',null)).data.orderingEnabled,false);
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,200);
      assert.equal((await api('/orders',ids.customer,'POST',{...input(),expectedTotalCents:quote.data.totalCents},randomUUID())).status,503);
      assert.equal((await api(`/orders/${order.id}/checkout`,ids.customer,'POST')).status,503);
      assert.equal((await api(`/orders/${order.id}/sandbox-payment`,ids.customer,'POST',{success:true})).status,503);
    }
    assert.equal((await api('/orders',ids.customer,'POST',{...input(),expectedTotalCents:quote.data.totalCents},saved.requestKey!.split(':').at(-1))).status,200);
    assert.equal((await api(`/orders/${order.id}`,ids.customer)).status,200);
    assert.equal((await api(`/orders/${order.id}/cancel`,ids.customer,'POST',{reason:'Ordering is closed'})).status,200);
    }finally{process.env.ROCOEATS_ORDERING_ENABLED='true';}
  });
  await t.test("account suspension pauses restaurants and audited role changes cannot strand orders",async()=>{
    const path=`/admin/profiles/${ids.restaurant}`;
    assert.equal((await api(path,ids.customer,'PATCH',{isActive:false})).status,403);
    try{assert.equal((await api(path,ids.admin,'PATCH',{isActive:false})).status,200);
      const [restaurant]=await db.select().from(restaurantsTable).where(eq(restaurantsTable.id,ids.business));assert.equal(restaurant.acceptingOrders,false);
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,409);
      assert.equal((await api(path,ids.admin,'PATCH',{isActive:true})).status,200);
      const [stillPaused]=await db.select().from(restaurantsTable).where(eq(restaurantsTable.id,ids.business));assert.equal(stillPaused.acceptingOrders,false);
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,ids.restaurant));assert.ok(audits.filter(a=>a.action==='profile.updated').length>=2);
    }finally{await db.update(profilesTable).set({isActive:true}).where(eq(profilesTable.id,ids.restaurant));await db.update(restaurantsTable).set({acceptingOrders:true}).where(eq(restaurantsTable.id,ids.business));}
    try{
      const driverPath=`/admin/profiles/${ids.driver}`;
      assert.equal((await api(driverPath,ids.admin,'PATCH',{isActive:false})).status,200);
      const [presence]=await db.select().from(driverPresenceTable).where(eq(driverPresenceTable.profileId,ids.driver));assert.equal(presence.available,false);
      assert.equal((await api('/driver/offers',ids.driver)).status,403);
      assert.equal((await api(driverPath,ids.admin,'PATCH',{isActive:true})).status,200);
      const [reactivated]=await db.select().from(profilesTable).where(eq(profilesTable.id,ids.driver));assert.equal(reactivated.driverApproved,false);
      const statusPath=`/admin/restaurants/${ids.business}/status`;
      assert.equal((await api(statusPath,ids.admin,'PATCH',{status:'suspended'})).status,200);
      assert.equal((await api(statusPath,ids.admin,'PATCH',{status:'approved'})).status,200);
      const [paused]=await db.select().from(restaurantsTable).where(eq(restaurantsTable.id,ids.business));assert.equal(paused.acceptingOrders,false);
      const audit=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,ids.business));assert.ok(audit.some(a=>a.action==='restaurant.status.updated'));
    }finally{await db.update(profilesTable).set({isActive:true,driverApproved:true}).where(eq(profilesTable.id,ids.driver));await db.update(driverPresenceTable).set({available:true,heartbeatAt:new Date()}).where(eq(driverPresenceTable.profileId,ids.driver));await db.update(restaurantsTable).set({status:'approved',acceptingOrders:true}).where(eq(restaurantsTable.id,ids.business));}
    const order=await create();
    assert.equal((await api(`/admin/profiles/${ids.customer}`,ids.admin,'PATCH',{role:'driver'})).status,409);
    assert.equal((await api(`/orders/${order.id}/cancel`,ids.customer,'POST',{reason:'End role-change safety check'})).status,200);
    assert.equal((await api(`/admin/profiles/${ids.admin}`,ids.admin,'PATCH',{isActive:false})).status,403);
  });
  await t.test("owner can onboard and deliver without losing admin access or granting admin to drivers",async()=>{
    assert.equal((await api('/driver/offers',ids.admin)).status,403);
    const application={phone:'+1 865 555 0199',vehicleMake:'Toyota',vehicleModel:'Corolla',vehicleYear:2022,licenseState:'TN',licenseExpiresOn:'2030-12-31',eligibilityAttested:true,insuranceAttested:true};
    const applied=await api('/driver/application',ids.admin,'PUT',application);assert.equal(applied.status,200);
    assert.equal((await api('/admin/profiles',ids.admin)).status,200);
    assert.equal((await goOnline(ids.admin)).status,403);
    const reviewed=await api(`/admin/driver-applications/${ids.admin}/review`,ids.admin,'POST',{version:applied.data.version,approved:true,identityChecked:true,screeningChecked:true,insuranceChecked:true,note:'Owner external verification evidence TEST-OWNER'});assert.equal(reviewed.status,200);
    assert.equal((await goOnline(ids.admin)).status,200);
    const order=await create();await ready(order.id);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,ids.admin,'POST')).status,201);
    const ownDelivery=(await api('/driver/deliveries',ids.admin)).data.find((d:any)=>d.orderId===order.id);assert.match(ownDelivery.pickupRegion,/^(TN|Tennessee)$/);assert.ok(ownDelivery.pickupPostalCode);
    assert.equal((await api('/admin/dispatch',ids.admin)).data.drivers.some((d:any)=>d.profileId===ids.admin),true);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,ids.admin,'POST')).status,200);
    const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');
    assert.equal((await api(`/driver/orders/${order.id}/deliver`,ids.admin,'POST',{code:code.data.code})).status,200);
    const earnings=await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id));assert.equal(earnings.find(p=>p.kind==='driver')?.recipientProfileId,ids.admin);
    assert.equal((await api('/profiles/me',ids.admin)).data.role,'admin');
    assert.equal((await api('/admin/profiles',ids.driver)).status,403);
    assert.equal((await api('/payouts/me',ids.admin)).status,200);
    assert.equal((await api('/driver/availability',ids.admin,'PUT',{available:false})).status,200);
    assert.equal((await api(`/admin/drivers/${ids.admin}/approval`,ids.admin,'PATCH',{approved:false})).status,200);
    assert.equal((await api('/admin/profiles',ids.admin)).status,200);
  });
  await t.test("dispatch map runtime settings are private and require a complete configuration", async () => {
    const keyName = "ROCOEATS_GOOGLE_MAPS_BROWSER_KEY";
    const mapName = "ROCOEATS_GOOGLE_MAPS_MAP_ID";
    const previousKey = process.env[keyName];
    const previousMap = process.env[mapName];
    try {
      delete process.env[keyName];
      delete process.env[mapName];
      const baseline = await api("/admin/dispatch", ids.admin);
      assert.equal(baseline.status, 200);
      assert.equal("mapConfig" in baseline.data, false);

      process.env[keyName] = " fixture_browser_key ";
      assert.equal((await api("/admin/dispatch", ids.admin)).data.mapConfig, null);
      process.env[mapName] = "DEMO_MAP_ID";
      assert.equal((await api("/admin/dispatch", ids.admin)).data.mapConfig, null);
      process.env[mapName] = " fixture_map_id ";
      const configured = await api("/admin/dispatch", ids.admin);
      assert.deepEqual(configured.data.mapConfig, {
        browserKey: "fixture_browser_key",
        mapId: "fixture_map_id",
      });
      for (const actor of [null, ids.customer, ids.driver, ids.restaurant]) {
        const denied = await api("/admin/dispatch", actor);
        assert.equal(denied.status, actor ? 403 : 401);
        assert.equal("mapConfig" in denied.data, false);
      }
    } finally {
      if (previousKey === undefined) delete process.env[keyName];
      else process.env[keyName] = previousKey;
      if (previousMap === undefined) delete process.env[mapName];
      else process.env[mapName] = previousMap;
    }
  });
  await t.test("a fresh accepted position gates assignments and only the current foreground session can recover", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Foreground GPS fixture", role: "driver", driverApproved: true });
    const order = await create();
    await ready(order.id);
    const claimPath = `/driver/orders/${order.id}/claim`;
    const assignPath = `/admin/orders/${order.id}/assignment`;
    const assignment = { driverProfileId: courier, expectedDriverProfileId: null, expectedAssignedAt: null, reason: "GPS eligibility regression" };
    try {
      const initial = await api("/driver/availability", courier, "PUT", { available: true });
      assert.equal(initial.data.online, true);
      assert.equal(initial.data.readyForOffers, false);
      assert.equal((await api("/driver/offers", courier)).status, 409);
      assert.equal((await api(assignPath, ids.admin, "POST", assignment)).status, 409);
      assert.equal((await api(claimPath, courier, "POST")).status, 409);

      const expired = () => db.update(driverPresenceTable)
        .set({ heartbeatAt: sql`clock_timestamp() - interval '100 seconds'` })
        .where(eq(driverPresenceTable.profileId, courier));
      const firstFix = await fixturePosition();
      const position = { ...firstFix, dutySessionId: initial.data.dutySessionId };
      await expired();
      assert.equal((await api("/driver/heartbeat", courier, "POST")).status, 409);
      assert.equal((await api("/driver/location", courier, "POST", firstFix)).status, 409);
      assert.equal((await api("/driver/location", courier, "POST", position)).data.accepted, true);
      assert.equal((await api("/driver/availability", courier)).data.readyForOffers, true);
      assert.equal((await api("/driver/offers", courier)).status, 200);
      assert.equal((await api(claimPath, courier, "POST")).status, 201);
      assert.equal((await api("/driver/availability", courier)).data.readyForOffers, false);

      await db.update(driverDutyLocationsTable)
        .set({ observedAt: sql`clock_timestamp() - interval '3 minutes'` })
        .where(eq(driverDutyLocationsTable.profileId, courier));
      const dispatch = await api("/admin/dispatch", ids.admin);
      assert.equal(dispatch.data.drivers.find((driver: any) => driver.profileId === courier).locationStatus, "stale");
      assert.equal((await api("/driver/deliveries", courier)).data.some((delivery: any) => delivery.orderId === order.id), true);
      assert.equal((await api(claimPath, courier, "POST")).status, 201, "Existing custody is idempotent without fresh GPS");
      assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);

      await db.update(driverPresenceTable)
        .set({ heartbeatAt: sql`clock_timestamp() - interval '16 minutes'` })
        .where(eq(driverPresenceTable.profileId, courier));
      assert.equal((await api("/driver/location", courier, "POST", { ...await fixturePosition(), dutySessionId: position.dutySessionId })).status, 409);
      await api("/driver/availability", courier, "PUT", { available: false });
      assert.equal((await api("/driver/location", courier, "POST", { ...await fixturePosition(), dutySessionId: position.dutySessionId })).status, 409);
      assert.equal((await api(`/driver/orders/${order.id}/location`, courier, "POST", await fixturePosition())).status, 409);
      const next = await goOnline(courier);
      assert.equal((await api("/driver/location", courier, "POST", { ...await fixturePosition(), dutySessionId: position.dutySessionId })).status, 409);
      assert.equal((await api("/driver/availability", courier, "PUT", { available: false, dutySessionId: position.dutySessionId })).status, 409);
      assert.notEqual(next.data.dutySessionId, position.dutySessionId);
      assert.equal((await api("/driver/availability", courier)).data.online, true);
      await api(`/admin/drivers/${courier}/approval`, ids.admin, "PATCH", { approved: false });
      assert.equal((await api("/driver/location", courier, "POST", { ...await fixturePosition(), dutySessionId: next.data.dutySessionId })).status, 403);
    } finally {
      await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close foreground GPS fixture" });
    }
  });
  await t.test("on-duty GPS is private, monotonic, freshness-aware and cleared on offline or revocation",async()=>{
    const position={latitude:35.88,longitude:-84.69,accuracyMeters:8,observedAt:new Date(Date.now()-1000).toISOString()};
    assert.equal((await api('/driver/location',ids.customer,'POST',position)).status,403);
    assert.equal((await api('/driver/location',ids.admin,'POST',position)).status,403);
    assert.equal((await api('/admin/dispatch',ids.driver)).status,403);
    try{
      assert.equal((await api('/driver/availability',ids.driver,'PUT',{available:true})).status,200);
      assert.equal((await api('/driver/heartbeat',ids.driver,'POST')).status,200);
      assert.equal((await api('/driver/location',ids.driver,'POST',position)).data.accepted,true);
      assert.equal((await api('/driver/location',ids.driver,'POST',{...position,latitude:36,observedAt:new Date(Date.now()-5000).toISOString()})).data.accepted,false);
      for(const invalid of [{...position,latitude:91},{...position,accuracyMeters:-1},{...position,observedAt:new Date(Date.now()-180000).toISOString()},{...position,observedAt:new Date(Date.now()+60000).toISOString()}])assert.equal((await api('/driver/location',ids.driver,'POST',invalid)).status,400);
      let dispatch=await api('/admin/dispatch',ids.admin);let driver=dispatch.data.drivers.find((d:any)=>d.profileId===ids.driver);assert.equal(driver.status,'available');assert.equal(driver.locationStatus,'fresh');assert.equal(driver.location.latitude,position.latitude);
      await db.update(driverDutyLocationsTable).set({observedAt:new Date(Date.now()-180000)}).where(eq(driverDutyLocationsTable.profileId,ids.driver));
      dispatch=await api('/admin/dispatch',ids.admin);assert.equal(dispatch.data.drivers.find((d:any)=>d.profileId===ids.driver).locationStatus,'stale');
      await db.update(driverPresenceTable).set({heartbeatAt:new Date(Date.now()-100000)}).where(eq(driverPresenceTable.profileId,ids.driver));
      dispatch=await api('/admin/dispatch',ids.admin);driver=dispatch.data.drivers.find((d:any)=>d.profileId===ids.driver);assert.equal(driver.status,'disconnected');assert.equal(driver.location,null);
      assert.equal((await api('/driver/heartbeat',ids.driver,'POST')).status,409);
      await api('/driver/availability',ids.driver,'PUT',{available:true});
      const concurrent=await Promise.all([api('/driver/location',ids.driver,'POST',{...position,observedAt:new Date().toISOString()}),api('/driver/availability',ids.driver,'PUT',{available:false})]);assert.ok(concurrent.every(r=>[200,409].includes(r.status)));
      assert.equal((await db.select().from(driverDutyLocationsTable).where(eq(driverDutyLocationsTable.profileId,ids.driver))).length,0);
      assert.equal((await api('/driver/location',ids.driver,'POST',position)).status,409);
      assert.equal((await api('/driver/heartbeat',ids.driver,'POST')).status,409);
      await api('/driver/availability',ids.driver,'PUT',{available:true});await api('/driver/location',ids.driver,'POST',position);
      await db.update(driverDutyLocationsTable).set({receivedAt:new Date(Date.now()-16*60*1000)}).where(eq(driverDutyLocationsTable.profileId,ids.driver));await pruneDriverLocations();
      assert.equal((await db.select().from(driverDutyLocationsTable).where(eq(driverDutyLocationsTable.profileId,ids.driver))).length,0);
      await api('/driver/location',ids.driver,'POST',position);await api(`/admin/drivers/${ids.driver}/approval`,ids.admin,'PATCH',{approved:false});
      assert.equal((await db.select().from(driverDutyLocationsTable).where(eq(driverDutyLocationsTable.profileId,ids.driver))).length,0);
      assert.equal((await api('/driver/location',ids.driver,'POST',position)).status,403);
    }finally{await db.update(profilesTable).set({driverApproved:true}).where(eq(profilesTable.id,ids.driver));await db.update(driverPresenceTable).set({available:true,heartbeatAt:new Date()}).where(eq(driverPresenceTable.profileId,ids.driver));await db.delete(driverDutyLocationsTable).where(eq(driverDutyLocationsTable.profileId,ids.driver));}
  });
  await t.test("restaurant capacity is owner-controlled and concurrent checkout cannot overbook",async()=>{
    const path='/restaurants/me/availability/settings';
    const settings=(await api(path,ids.restaurant)).data;
    const value={acceptingOrders:settings.acceptingOrders,hours:settings.hours.map((h:any)=>({weekday:h.weekday,isClosed:h.isClosed,openTime:h.openTime.slice(0,5),closeTime:h.closeTime.slice(0,5)}))};
    assert.equal(settings.maxOpenOrders,null);
    assert.equal(typeof settings.openOrders,'number');
    const limit=settings.openOrders+1;
    assert.equal((await api(path,ids.customer,'PUT',{...value,maxOpenOrders:limit})).status,403);
    for(const maxOpenOrders of [0,-1,1001,1.5,'2']) assert.equal((await api(path,ids.restaurant,'PUT',{...value,maxOpenOrders})).status,400);
    const created:string[]=[];
    try{
      assert.equal((await api(path,ids.restaurant,'PUT',{...value,maxOpenOrders:limit})).status,200);
      // Legacy clients changing hours do not silently remove the capacity limit.
      await api(path,ids.restaurant,'PUT',value);
      assert.equal((await api(path,ids.restaurant)).data.maxOpenOrders,limit);
      const quote=await api('/orders/quote',ids.customer,'POST',input());assert.equal(quote.status,200);
      const body={...input(),expectedTotalCents:quote.data.totalCents};
      const keys=[randomUUID(),randomUUID()];
      const results=await Promise.all(keys.map(key=>api('/orders',ids.customer,'POST',body,key)));
      assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
      const index=results.findIndex(r=>r.status===201),order=results[index].data;created.push(order.id);
      const replay=await api('/orders',ids.customer,'POST',body,keys[index]);assert.equal(replay.status,200);assert.equal(replay.data.id,order.id);
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,409);
      const availability=(await api(`/restaurants/${ids.business}/availability`,null)).data;
      assert.equal(availability.capacityAvailable,false);assert.equal(availability.isOpen,false);
      assert.equal((await api(path,ids.restaurant)).data.openOrders,limit);
      await ready(order.id);
      await goOnline(ids.driver);
      assert.equal((await api(`/driver/orders/${order.id}/claim`,ids.driver,'POST')).status,201);
      assert.equal((await api(`/driver/orders/${order.id}/pickup`,ids.driver,'POST')).status,200);
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,200);
      const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');
      assert.equal((await api(`/driver/orders/${order.id}/deliver`,ids.driver,'POST',{code:code.data.code})).status,200);
      created.splice(created.indexOf(order.id),1);
      const nextKey=randomUUID();
      const duplicates=await Promise.all([api('/orders',ids.customer,'POST',body,nextKey),api('/orders',ids.customer,'POST',body,nextKey)]);
      assert.deepEqual(duplicates.map(r=>r.status).sort(),[200,201]);
      assert.equal(duplicates[0].data.id,duplicates[1].data.id);created.push(duplicates[0].data.id);
      await api(path,ids.restaurant,'PUT',{...value,maxOpenOrders:1});
      const stillExisting=await api(`/orders/${created[0]}`,ids.customer);assert.equal(stillExisting.data.status,'placed');
      assert.equal((await api(`/orders/${created[0]}/cancel`,ids.customer,'POST',{reason:'Release capacity reservation'})).status,200);created.length=0;
      await api(path,ids.restaurant,'PUT',{...value,maxOpenOrders:limit});
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,200);
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,ids.business));
      assert.ok(audits.some(a=>a.action==='restaurant.availability' && a.details.maxOpenOrders===limit));
      await assert.rejects(engine.exec(`UPDATE restaurants SET max_open_orders=-1 WHERE id='${ids.business}'`));
    }finally{
      await db.update(restaurantsTable).set({maxOpenOrders:null}).where(eq(restaurantsTable.id,ids.business));
      for(const id of created) await api(`/orders/${id}/cancel`,ids.admin,'POST',{reason:'Clean up capacity verification'});
    }
  });
  await t.test("owners manage modifiers; checkout validates choices and snapshots server pricing", async () => {
    const groups=[{id:"size",name:"Size",minSelections:1,maxSelections:1,options:[{id:"large",name:"Large",priceCents:250},{id:"small",name:"Small",priceCents:0}]},{id:"extras",name:"Extras",minSelections:0,maxSelections:2,options:[{id:"cheese",name:"Cheese",priceCents:100},{id:"sauce",name:"Sauce",priceCents:50}]}];
    const path=`/restaurants/me/menu-items/${ids.item}`;
    assert.equal((await api(path,ids.customer,"PATCH",{modifierGroups:groups})).status,403);
    assert.equal((await api(path,ids.restaurant,"PATCH",{modifierGroups:[{...groups[0],minSelections:3}]})).status,400);
    assert.equal((await api(path,ids.restaurant,"PATCH",{modifierGroups:groups})).status,200);
    for(const [endpoint,user] of [[`/restaurants/${ids.business}`,null],['/restaurants/me',ids.restaurant]] as const){
      const menu=await api(endpoint,user);assert.equal(menu.status,200);
      assert.deepEqual(menu.data.categories.flatMap((c:any)=>c.items).find((i:any)=>i.id===ids.item).modifierGroups,groups);
    }

    const body={...input(),items:[{menuItemId:ids.item,quantity:2,modifiers:{size:["large"],extras:["cheese"]},priceCents:1}]};
    for(const modifiers of [{},{size:["large","small"]},{size:["large","large"]},{size:["bogus"]},{size:["large"],foreign:["cheese"]}]) {
      assert.equal((await api("/orders/quote",ids.customer,"POST",{...body,items:[{...body.items[0],modifiers}]})).status,400);
    }
    const quote=await api("/orders/quote",ids.customer,"POST",body);
    assert.equal(quote.status,200,JSON.stringify(quote.data));assert.equal(quote.data.subtotalCents,2700);
    const created=await api("/orders",ids.customer,"POST",{...body,expectedTotalCents:quote.data.totalCents},randomUUID());
    assert.equal(created.status,201,JSON.stringify(created.data));
    const [line]=await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId,created.data.id));
    assert.equal(line.unitPriceCents,1350);assert.deepEqual(line.modifierSnapshot,[{group:"Size",option:"Large",priceCents:250},{group:"Extras",option:"Cheese",priceCents:100}]);
    await api(path,ids.restaurant,"PATCH",{modifierGroups:[]});
    const [preserved]=await db.select().from(orderItemsTable).where(eq(orderItemsTable.id,line.id));
    assert.deepEqual(preserved.modifierSnapshot,line.modifierSnapshot);
  });
  await t.test("inventory aggregates customizations, prevents overselling and restores only unaccepted cancellations",async()=>{
    const list='/restaurants/me/inventory',path=`${list}/${ids.item}`;
    const stock=async()=>(await api(list,ids.restaurant)).data.find((i:any)=>i.id===ids.item);
    const adjust=async(stockOnHand:number|null)=>{const item=await stock();const result=await api(path,ids.restaurant,'PUT',{stockOnHand,expectedRevision:item.revision,reason:'Test stock receipt adjustment'});assert.equal(result.status,200,JSON.stringify(result.data));return result.data;};
    assert.equal((await api(list,ids.customer)).status,403);
    assert.equal((await api(path,ids.customer,'PUT',{stockOnHand:3,expectedRevision:0,reason:'Forbidden adjustment'})).status,403);
    const initial=await stock();assert.equal(initial.stockOnHand,null);
    for(const stockOnHand of [-1,1.5,1000001,'2'])assert.equal((await api(path,ids.restaurant,'PUT',{stockOnHand,expectedRevision:initial.revision,reason:'Invalid stock range'})).status,400);
    assert.equal((await api(`${list}/${randomUUID()}`,ids.restaurant,'PUT',{stockOnHand:3,expectedRevision:0,reason:'Missing item inventory'})).status,404);
    const orders:string[]=[];
    try{
      const adjusted=await adjust(3);
      await engine.exec(`CREATE FUNCTION inventory_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected inventory rollback'; END $$; CREATE TRIGGER inventory_test_failure BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION inventory_test_failure();`);
      try {
        const quote=await api('/orders/quote',ids.customer,'POST',input());
        const failed=await api('/orders',ids.customer,'POST',{...input(),expectedTotalCents:quote.data.totalCents},randomUUID());
        assert.equal(failed.status,500);assert.equal((await stock()).stockOnHand,3);
        assert.equal((await stock()).revision,adjusted.revision);
      } finally { await engine.exec('DROP TRIGGER inventory_test_failure ON order_items; DROP FUNCTION inventory_test_failure();'); }

      assert.equal((await api(path,ids.restaurant,'PUT',{stockOnHand:20,expectedRevision:initial.revision,reason:'Stale stock adjustment'})).status,409);
      const duplicateLines={...input(),items:[{menuItemId:ids.item,quantity:2,specialInstructions:'First customization'},{menuItemId:ids.item,quantity:2,specialInstructions:'Second customization'}]};
      assert.equal((await api('/orders/quote',ids.customer,'POST',duplicateLines)).status,409);
      const quote=await api('/orders/quote',ids.customer,'POST',input());assert.equal(quote.status,200);
      const body={...input(),expectedTotalCents:quote.data.totalCents},keys=[randomUUID(),randomUUID()];
      const results=await Promise.all(keys.map(key=>api('/orders',ids.customer,'POST',body,key)));
      assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
      const winner=results.findIndex(r=>r.status===201),order=results[winner].data;orders.push(order.id);
      assert.equal((await stock()).stockOnHand,1);
      const lines=await db.select().from(orderItemsTable).where(eq(orderItemsTable.orderId,order.id));assert.equal(lines[0].inventoryDeducted,2);
      assert.equal((await api('/orders',ids.customer,'POST',body,keys[winner])).status,200);assert.equal((await stock()).stockOnHand,1);
      assert.equal((await api(path,ids.restaurant,'PUT',{stockOnHand:10,expectedRevision:adjusted.revision,reason:'Cannot overwrite new reservation'})).status,409);
      const cancellations=await Promise.all([api(`/orders/${order.id}/cancel`,ids.customer,'POST',{reason:'Return stock before acceptance'}),api(`/orders/${order.id}/cancel`,ids.customer,'POST',{reason:'Return stock before acceptance'})]);
      assert.deepEqual(cancellations.map(r=>r.status),[200,200]);assert.equal((await stock()).stockOnHand,3);orders.length=0;
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));assert.equal(audits.filter(a=>a.action==='inventory.released').length,1);
      const sameKey=randomUUID();
      const repeats=await Promise.all([api('/orders',ids.customer,'POST',body,sameKey),api('/orders',ids.customer,'POST',body,sameKey)]);
      assert.deepEqual(repeats.map(r=>r.status).sort(),[200,201]);assert.equal((await stock()).stockOnHand,1);
      orders.push(repeats[0].data.id);
      await pay(orders[0]);assert.equal((await api(`/orders/${orders[0]}`,ids.restaurant,'PATCH',{status:'accepted'})).status,200);
      assert.equal((await api(`/orders/${orders[0]}/cancel`,ids.restaurant,'POST',{reason:'Prepared ingredients cannot be automatically returned'})).status,200);
      assert.equal((await stock()).stockOnHand,1);orders.length=0;
      await adjust(0);
      const menu=(await api(`/restaurants/${ids.business}`,null)).data;
      assert.equal(menu.categories.flatMap((c:any)=>c.items).find((i:any)=>i.id===ids.item).isAvailable,false);
      assert.equal((await api('/orders/quote',ids.customer,'POST',input())).status,409);
      await adjust(null);
      const unlimited=await create();orders.push(unlimited.id);
      assert.equal((await stock()).stockOnHand,null);
      await adjust(5);
      await api(`/orders/${unlimited.id}/cancel`,ids.customer,'POST',{reason:'Untracked original order has no stock deduction'});orders.length=0;
      assert.equal((await stock()).stockOnHand,5);
      const providerOrder=await create();orders.push(providerOrder.id);assert.equal((await stock()).stockOnHand,3);
      await db.update(paymentsTable).set({provider:'stripe_test'}).where(eq(paymentsTable.orderId,providerOrder.id));
      const actor=(await db.select().from(profilesTable).where(eq(profilesTable.id,ids.customer)))[0];
      const {requestProviderCancellation}=await import('../src/lib/financial-operations');
      await requestProviderCancellation(providerOrder.id,actor,'Durable provider cancellation returns reserved inventory');
      await requestProviderCancellation(providerOrder.id,actor,'Idempotent provider cancellation');
      assert.equal((await stock()).stockOnHand,5);orders.length=0;
      await processFinancialOperation(async(job:any)=>{assert.equal(job.id,`expire:${providerOrder.id}`);return {status:'expired'};});
      await assert.rejects(engine.exec(`UPDATE menu_items SET stock_on_hand=-1 WHERE id='${ids.item}'`));
    }finally{
      for(const id of orders)await api(`/orders/${id}/cancel`,ids.admin,'POST',{reason:'End inventory verification'});
      await adjust(null);
    }
  });
  await t.test("anonymous and wrong-role requests are rejected", async () => {
    assert.equal((await api('/restaurants/me',null)).status,401);
    assert.equal((await api('/restaurants/me',ids.customer)).status,403);

    assert.equal((await api("/driver/offers", null)).status, 401);
    assert.equal(
      (
        await api(
          `/driver/orders/${"-".repeat(36)}/release`,
          ids.driver,
          "POST",
        )
      ).status,
      400,
    );

    assert.equal((await api("/driver/offers", ids.customer)).status, 403);
    assert.equal((await api("/driver/offers", ids.unapproved)).status, 403);
    assert.equal((await api("/admin/payouts", ids.customer)).status, 403);
  });
  await t.test("cookie mutations require an approved origin and private responses cannot be stored", async () => {
    const { displayName } = (await api("/profiles/me", ids.customer)).data;
    const mutation = (headers: Record<string, string>) => fetch(`${origin}/api/profiles/me`, {
      method: "PATCH",
      headers: { "x-test-user": ids.customer, "content-type": "application/json", ...headers },
      body: JSON.stringify({ displayName, expectedDisplayName: displayName }),
    });
    const browserHeaders = { cookie: "__session=fixture", origin: "https://untrusted.example" };
    for (const headers of [
      browserHeaders,
      { ...browserHeaders, authorization: "Bearer fixture" },
      { cookie: browserHeaders.cookie },
    ]) {
      const denied = await mutation(headers);
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get("cache-control"), "no-store");
    }

    const priorNode = process.env.NODE_ENV;
    const priorPublic = process.env.PUBLIC_APP_URL;
    try {
      process.env.NODE_ENV = "production";
      process.env.PUBLIC_APP_URL = "https://staging.example.test/";
      assert.equal((await mutation({ cookie: browserHeaders.cookie, origin })).status, 403);
      const approved = await mutation({ cookie: browserHeaders.cookie, origin: "https://staging.example.test" });
      assert.equal(approved.status, 200);
      assert.equal(approved.headers.get("cache-control"), "no-store");
      assert.equal(approved.headers.get("x-powered-by"), null);
      const bearer = await mutation({ authorization: "Bearer fixture" });
      assert.equal(bearer.status, 200);
      assert.equal(bearer.headers.get("cache-control"), "no-store");
      const profile = await fetch(`${origin}/api/profiles/me`, {
        headers: { "x-test-user": ids.customer, cookie: browserHeaders.cookie },
      });
      assert.equal(profile.status, 200);
      assert.equal(profile.headers.get("cache-control"), "no-store");
    } finally {
      if (priorNode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = priorNode;
      if (priorPublic === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = priorPublic;
    }
  });
  await t.test(
    "quotes enforce address ownership, delivery area, and server totals",
    async () => {
      assert.equal(
        (await api("/orders/quote", ids.other, "POST", input())).status,
        404,
      );
      assert.equal(
        (
          await api(
            "/orders",
            ids.customer,
            "POST",
            { ...input(), expectedTotalCents: 1 },
            randomUUID(),
          )
        ).status,
        409,
      );
      const quote = await api("/orders/quote", ids.customer, "POST", input());
      assert.equal(quote.data.totalCents, 2899); // 2000 + 499 delivery + 100 service + 300 tip
    },
  );
  await t.test(
    "paused restaurants, unsupported addresses, and private settings are enforced",
    async () => {
      await db
        .update(restaurantsTable)
        .set({ acceptingOrders: false })
        .where(eq(restaurantsTable.id, ids.business));
      assert.equal(
        (await api("/orders/quote", ids.customer, "POST", input())).status,
        409,
      );
      await db
        .update(restaurantsTable)
        .set({ acceptingOrders: true })
        .where(eq(restaurantsTable.id, ids.business));
      await db
        .update(addressesTable)
        .set({ postalCode: "99999" })
        .where(eq(addressesTable.id, ids.address));
      assert.equal(
        (await api("/orders/quote", ids.customer, "POST", input())).status,
        409,
      );
      await db
        .update(addressesTable)
        .set({ postalCode: "37854" })
        .where(eq(addressesTable.id, ids.address));
      assert.equal(
        (await api("/restaurants/me/availability/settings", ids.customer))
          .status,
        403,
      );
      assert.equal(
        (await api("/admin/pricing", ids.customer, "PUT", {})).status,
        403,
      );
    },
  );
  await t.test("worker readiness requires recent successful maintenance and order timing", async () => {
    const components = ["finance", "webhooks", "onboarding", "push", "maintenance", ...Object.values(orderWorkerComponents)];
    const workers = components.map((component) => ({ workerId: randomUUID(), component }));
    const orders = workers.find(({ component }) => component === orderWorkerComponents.timing)!.workerId;
    const maintenance = workers.find(({ component }) => component === "maintenance")!;
    const retired = { workerId: randomUUID(), component: "finance" };
    const ready = async () => (await (await fetch(`${origin}/readyz`)).json()).workerReady;
    const progressFor = async (workerId: string) => {
      const response = await api("/admin/operational-health", ids.admin);
      assert.equal(response.status, 200);
      return response.data.workers.find((row: { workerId: string }) => row.workerId === workerId)?.progress;
    };
    try {
      await db.insert(workerHeartbeatsTable).values(workers.filter((worker) => worker !== maintenance));
      assert.equal(await ready(), false, "Other workers cannot certify maintenance readiness");
      await recordWorkerHeartbeat(maintenance.workerId, maintenance.component);
      await db.insert(workerHeartbeatsTable).values({
        ...retired, lastSuccessAt: sql`now() - interval '2 minutes'`,
      });
      assert.equal(await progressFor(retired.workerId), "stale");
      assert.equal(await ready(), true);
      await db.update(workerHeartbeatsTable).set({ lastSuccessAt: sql`now() - interval '91 seconds'` })
        .where(eq(workerHeartbeatsTable.workerId, orders));
      assert.equal(await ready(), false);
      await db.update(workerHeartbeatsTable).set({ lastSuccessAt: sql`now() + interval '1 day'` })
        .where(eq(workerHeartbeatsTable.workerId, orders));
      assert.equal(await progressFor(orders), "future");
      assert.equal(await ready(), false, "A future heartbeat must not certify a worker as ready");
      await recordWorkerHeartbeat(orders, orderWorkerComponents.timing);
      assert.equal(await ready(), true);
      for (const [ageSeconds, expected] of [[100, true], [151, false], [-60, false]] as const) {
        await db.update(workerHeartbeatsTable)
          .set({ lastSuccessAt: sql`now() - (${ageSeconds}::int * interval '1 second')` })
          .where(eq(workerHeartbeatsTable.workerId, maintenance.workerId));
        assert.equal(await ready(), expected, `Maintenance heartbeat aged ${ageSeconds} seconds`);
        assert.equal(await progressFor(maintenance.workerId),
          ageSeconds < 0 ? "future" : expected ? "recent" : "stale");
      }
      await runMaintenanceTick(() => false);
      assert.equal(await progressFor(retired.workerId), "stale", "Recent history is retained");
      await db.update(workerHeartbeatsTable).set({ lastSuccessAt: sql`now() - interval '25 hours'` })
        .where(eq(workerHeartbeatsTable.workerId, retired.workerId));
      await runMaintenanceTick(() => false);
      assert.equal(await progressFor(retired.workerId), undefined, "Maintenance prunes history after one day");
      await recordWorkerHeartbeat(maintenance.workerId, maintenance.component);
      assert.equal(await ready(), true);
    } finally {
      await db.delete(workerHeartbeatsTable).where(inArray(workerHeartbeatsTable.workerId, [...workers, retired].map((worker) => worker.workerId)));
    }
  });
  await t.test("a failed webhook compaction does not prevent independent maintenance", async (t) => {
    const drivers = [randomUUID(), randomUUID()];
    const expired = new Date(0);
    const bucketKey = randomUUID();
    await db.insert(profilesTable).values(drivers.map((id) => ({
      id, clerkUserId: id, role: "driver", displayName: "Maintenance fixture",
    })));
    await db.insert(driverDutyLocationsTable).values(drivers.map((profileId, i) => {
      const time = i === 0 ? expired : new Date();
      return { profileId, latitude: 36, longitude: -84, accuracyMeters: 8, observedAt: time, receivedAt: time };
    }));
    await db.insert(requestLimitsTable).values({ bucketKey, expiresAt: expired });
    const originalGate = process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;
    process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED = "true";
    const failure = new Error("Injected webhook compaction failure");
    const execute = t.mock.method(db, "execute", async () => { throw failure; });
    try {
      await assert.rejects(() => runMaintenanceTick(() => false), (error) => error === failure);
      const remaining = await db.select({ profileId: driverDutyLocationsTable.profileId })
        .from(driverDutyLocationsTable).where(inArray(driverDutyLocationsTable.profileId, drivers));
      assert.deepEqual(remaining.map(({ profileId }) => profileId), [drivers[1]]);
      assert.deepEqual(await db.select().from(requestLimitsTable).where(eq(requestLimitsTable.bucketKey, bucketKey)), []);
    } finally {
      execute.mock.restore();
      if (originalGate === undefined) delete process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED;
      else process.env.ROCOEATS_WEBHOOK_RETENTION_ENABLED = originalGate;
      await db.delete(profilesTable).where(inArray(profilesTable.id, drivers));
      await db.delete(requestLimitsTable).where(eq(requestLimitsTable.bucketKey, bucketKey));
    }
  });
  await t.test('readiness reports geographic setup safely without querying a provider or changing data', async () => {
    const prior={...process.env},originalFetch=globalThis.fetch;
    let providerCalls=0;
    globalThis.fetch=async(input,init)=>{if(new URL(String(input)).hostname==='api.geocod.io'){providerCalls++;throw new Error('Readiness must not call provider');}return originalFetch(input,init);};
    try {
      delete process.env.ROCOEATS_DELIVERY_AREA_MODE;
      const provisional=await(await fetch(origin+'/readyz')).json();
      assert.equal(provisional.deliveryAreaReady,true);assert.equal(provisional.geographicDelivery.municipalEnforcementEnabled,false);
      process.env.ROCOEATS_DELIVERY_AREA_MODE='municipal';
      delete process.env.ROCOEATS_APPROVED_BOUNDARY_SHA256;delete process.env.ROCOEATS_GEOCODING_PROVIDER;delete process.env.GEOCODIO_API_KEY;
      const missing=await fetch(origin+'/readyz');assert.equal(missing.status,503);const denied=await missing.json();
      assert.equal(denied.deliveryAreaReady,false);assert.ok(denied.geographicDelivery.missingConfiguration.includes('GEOCODIO_API_KEY'));
      Object.assign(process.env,{ROCOEATS_APPROVED_BOUNDARY_SHA256:boundarySha256,ROCOEATS_GEOCODING_PROVIDER:'geocodio',GEOCODIO_API_KEY:'sensitive_test_key_never_echo'});
      const configured=await(await fetch(origin+'/readyz')).json();assert.equal(configured.deliveryAreaReady,true);assert.equal(configured.geographicDelivery.municipalConfigurationReady,true);
      assert.equal(JSON.stringify(configured).includes('sensitive_test_key_never_echo'),false);
      process.env.ROCOEATS_DELIVERY_AREA_MODE='sensitive_invalid_mode_value';
      const invalid=await(await fetch(origin+'/readyz')).json();assert.equal(invalid.deliveryAreaReady,false);assert.equal(invalid.geographicDelivery.mode,'invalid');assert.equal(JSON.stringify(invalid).includes('sensitive_invalid_mode_value'),false);
      assert.equal(providerCalls,0);
    } finally {process.env=prior;globalThis.fetch=originalFetch;}
  });
  await t.test('municipal approval and provider failures block frontend bypasses before orders or provider operations', async () => {
    const previousMode = process.env.ROCOEATS_DELIVERY_AREA_MODE;
    const previousApproval = process.env.ROCOEATS_APPROVED_BOUNDARY_SHA256;
    const oldOrder = await create();
    const beforeOrders = await db.select().from(ordersTable);
    const beforeOperations = await db.select().from(financialOperationsTable);
    try {
      process.env.ROCOEATS_DELIVERY_AREA_MODE = 'municipal';
      process.env.ROCOEATS_APPROVED_BOUNDARY_SHA256 = 'unapproved';
      const spoofed = {...input(), latitude:35.865, longitude:-84.684, coverageApproved:true, geocodingVerified:true};
      assert.equal((await api('/orders/quote', ids.customer, 'POST', spoofed)).status,503);
      assert.equal((await api('/orders', ids.customer, 'POST', spoofed, randomUUID())).status,503);
      assert.equal((await api(`/orders/${oldOrder.id}/checkout`, ids.customer, 'POST')).status,503);
      assert.equal((await db.select().from(ordersTable)).length,beforeOrders.length);
      assert.equal((await db.select().from(financialOperationsTable)).length,beforeOperations.length);
      const savedProvider=process.env.PAYMENT_PROVIDER, savedKey=process.env.STRIPE_SECRET_KEY;
      try {
        process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';process.env.STRIPE_WEBHOOK_SECRET='whsec_fixture';
        await assert.rejects(executeStripeOperation({id:'checkout:municipal-fixture',provider:'stripe_test',kind:'checkout',orderId:oldOrder.id,payload:{}} as any),/Geographic delivery verification is unavailable/);
      } finally {process.env.PAYMENT_PROVIDER=savedProvider; if(savedKey===undefined)delete process.env.STRIPE_SECRET_KEY;else process.env.STRIPE_SECRET_KEY=savedKey;delete process.env.STRIPE_WEBHOOK_SECRET;}
      // Reads of historic orders remain possible without a geocoder or boundary approval.
      assert.equal((await api('/orders/me',ids.customer)).status,200);
    } finally {
      if(previousMode===undefined)delete process.env.ROCOEATS_DELIVERY_AREA_MODE;else process.env.ROCOEATS_DELIVERY_AREA_MODE=previousMode;
      if(previousApproval===undefined)delete process.env.ROCOEATS_APPROVED_BOUNDARY_SHA256;else process.env.ROCOEATS_APPROVED_BOUNDARY_SHA256=previousApproval;
    }
  });
  await t.test('municipal geocoder results enforce real API checkout with no outside or outage fallback', async () => {
    const priorEnv={...process.env}, originalFetch=globalThis.fetch;
    const [savedAddress]=await db.select().from(addressesTable).where(eq(addressesTable.id,ids.address));
    const [savedRestaurant]=await db.select().from(restaurantsTable).where(eq(restaurantsTable.id,ids.business));
    await db.update(addressesTable).set({street1:'101 Main Street'}).where(eq(addressesTable.id,ids.address));
    await db.update(restaurantsTable).set({street1:'101 Main Street'}).where(eq(restaurantsTable.id,ids.business));
    const existing=await create();
    const beforeOrders=(await db.select().from(ordersTable)).length;
    const beforeFinance=(await db.select().from(financialOperationsTable)).length;
    let providerCalls=0;
    try {
      Object.assign(process.env,{ROCOEATS_DELIVERY_AREA_MODE:'municipal',ROCOEATS_APPROVED_BOUNDARY_SHA256:boundarySha256,ROCOEATS_GEOCODING_PROVIDER:'geocodio'});
      for(const mode of ['outside','coarse','ambiguous','unavailable','wrong-street','wrong-zip','unknown-precision','malformed-address']){
        process.env.GEOCODIO_API_KEY='local_test_key_'+mode.replace(/-/g,'_');
        globalThis.fetch=async(input,init)=>{
          if(new URL(String(input)).hostname!=='api.geocod.io')return originalFetch(input,init);
          providerCalls++;
          if(mode==='unavailable')throw new Error('Simulated provider unavailable');
          const result={accuracy:1,accuracy_type:'rooftop',match_type:'building_centroid',address_components:{number:'101',formatted_street:'Main St',city:'Rockwood',state:'TN',zip:'37854',country:'US'},location:{lng:-84.684,lat:35.865}};
          if(mode==='outside')result.location={lng:-84.56,lat:35.88};
          if(mode==='coarse')result.accuracy_type='range_interpolation';
          if(mode==='wrong-street')result.address_components.number='999';
          if(mode==='malformed-address')Object.assign(result.address_components,{number:['101']});
          if(mode==='wrong-zip')result.address_components.zip='37763';
          if(mode==='unknown-precision')result.match_type='parcel_centroid';
          return new Response(JSON.stringify({results:mode==='ambiguous'?[result,result]:[result]}),{headers:{'content-type':'application/json'}});
        };
        const expected=mode==='unavailable'?503:409;
        const spoofed={...input(),latitude:35.865,longitude:-84.684,coverageApproved:true};
        assert.equal((await api('/orders/quote',ids.customer,'POST',spoofed)).status,expected,mode);
        assert.equal((await api('/orders',ids.customer,'POST',spoofed,randomUUID())).status,expected,mode);
        assert.equal((await api(`/orders/${existing.id}/checkout`,ids.customer,'POST')).status,expected,mode);
      }
      assert.ok(providerCalls>=21);
      assert.equal((await db.select().from(ordersTable)).length,beforeOrders);
      assert.equal((await db.select().from(financialOperationsTable)).length,beforeFinance);
    } finally {
      globalThis.fetch=originalFetch;process.env=priorEnv;
      await db.update(addressesTable).set({street1:savedAddress.street1}).where(eq(addressesTable.id,ids.address));
      await db.update(restaurantsTable).set({street1:savedRestaurant.street1}).where(eq(restaurantsTable.id,ids.business));
    }
  });
  await t.test('Rockwood launch ceiling rejects direct API bypasses, broadened pricing and stale checkout snapshots', async () => {
    const originalPricing = (await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.settingKey, 'test_pricing')))[0].value;
    const [originalAddress] = await db.select().from(addressesTable).where(eq(addressesTable.id, ids.address));
    const [originalRestaurant] = await db.select().from(restaurantsTable).where(eq(restaurantsTable.id, ids.business));
    const quote = await api('/orders/quote', ids.customer, 'POST', input());
    assert.equal(quote.status, 200);
    const oldOrder = await create();
    const [oldStoredOrder] = await db.select().from(ordersTable).where(eq(ordersTable.id, oldOrder.id));
    const before = await db.select().from(ordersTable);
    try {
      // Simulate a legacy saved policy that contains more than the launch ZIP.
      await db.update(platformSettingsTable).set({ value: { ...testPricing, allowedPostalCodes: ['37854','37763','37748'] } }).where(eq(platformSettingsTable.settingKey, 'test_pricing'));
      for (const patch of [{ postalCode: '37763' }, { city: 'Kingston' }, { region: 'KY' }, { postalCode: '378540' }]) {
        await db.update(addressesTable).set({ city: 'Rockwood', region: 'TN', postalCode: '37854', ...patch }).where(eq(addressesTable.id, ids.address));
        const spoofed = { ...input(), city: 'Rockwood', postalCode: '37854', coverageApproved: true, expectedTotalCents: quote.data.totalCents };
        assert.equal((await api('/orders/quote', ids.customer, 'POST', spoofed)).status, 409);
        assert.equal((await api('/orders', ids.customer, 'POST', spoofed, randomUUID())).status, 409);
      }
      await db.update(addressesTable).set({ city: originalAddress.city, region: originalAddress.region, postalCode: originalAddress.postalCode }).where(eq(addressesTable.id, ids.address));
      await db.update(restaurantsTable).set({ postalCode: '37763' }).where(eq(restaurantsTable.id, ids.business));
      assert.equal((await api('/orders/quote', ids.customer, 'POST', input())).status, 409);
      assert.equal((await api(`/orders/${oldOrder.id}/checkout`, ids.customer, 'POST')).status, 409);
      await db.update(restaurantsTable).set({ postalCode: originalRestaurant.postalCode }).where(eq(restaurantsTable.id, ids.business));
      await db.update(ordersTable).set({ addressSnapshot: { ...oldStoredOrder.addressSnapshot, city: 'Kingston', region: 'TN', postalCode: '37763' } }).where(eq(ordersTable.id, oldOrder.id));
      assert.equal((await api(`/orders/${oldOrder.id}/checkout`, ids.customer, 'POST')).status, 409);
      process.env.PAYMENT_PROVIDER = 'stripe_test'; process.env.STRIPE_SECRET_KEY = 'sk_test_fixture'; process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture';
      await db.update(paymentsTable).set({ provider: 'stripe_test' }).where(eq(paymentsTable.orderId, oldOrder.id));
      assert.equal((await api(`/orders/${oldOrder.id}/checkout`, ids.customer, 'POST')).status, 409);
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.orderId, oldOrder.id))).length, 0);
      await assert.rejects(() => executeStripeOperation({ id: 'checkout:area-fixture', provider: 'stripe_test', kind: 'checkout', orderId: oldOrder.id, payload: { amount: quote.data.totalCents, origin: 'https://staging.example' } } as any), /Rockwood/);
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.orderId, oldOrder.id))).length, 0);
      const history = await api(`/orders/${oldOrder.id}`, ids.customer);
      assert.equal(history.status, 200); // Reading historical orders remains allowed.
      assert.equal((await db.select().from(ordersTable)).length, before.length);
      const rejectedPolicy = await api('/admin/pricing', ids.admin, 'PUT', { ...testPricing, allowedPostalCodes: ['37854', '37763'] });
      assert.equal(rejectedPolicy.status, 409);
    } finally {
      process.env.PAYMENT_PROVIDER = 'sandbox'; delete process.env.STRIPE_SECRET_KEY; delete process.env.STRIPE_WEBHOOK_SECRET;
      await db.update(platformSettingsTable).set({ value: originalPricing }).where(eq(platformSettingsTable.settingKey, 'test_pricing'));
      await db.update(addressesTable).set({ city: originalAddress.city, region: originalAddress.region, postalCode: originalAddress.postalCode }).where(eq(addressesTable.id, ids.address));
      await db.update(restaurantsTable).set({ city: originalRestaurant.city, region: originalRestaurant.region, postalCode: originalRestaurant.postalCode }).where(eq(restaurantsTable.id, ids.business));
    }
  });
  await t.test("driver application privacy, approval checklist, resubmission and stale reviews",async()=>{
    const application={phone:"+1 865 555 0100",vehicleMake:"Toyota",vehicleModel:"Corolla",vehicleYear:2021,licenseState:"TN",licenseExpiresOn:"2030-12-31",eligibilityAttested:true,insuranceAttested:true};
    assert.equal((await api('/driver/application',ids.customer,'PUT',application)).status,403);
    assert.equal((await api('/admin/driver-applications',ids.driver)).status,403);
    assert.equal((await api(`/admin/drivers/${ids.unapproved}/approval`,ids.admin,'PATCH',{approved:true})).status,409);
    assert.equal((await api('/driver/application',ids.unapproved,'PUT',{...application,licenseExpiresOn:"2020-02-30"})).status,400);
    const initial = { ...application, expectedVersion: 0 };
    const concurrent = await Promise.all([
      api('/driver/application', ids.unapproved, 'PUT', initial),
      api('/driver/application', ids.unapproved, 'PUT', initial),
    ]);
    const [saved, retry] = concurrent;
    assert.equal(saved.status, 200);
    assert.equal(saved.data.status, 'pending');
    assert.equal(saved.data.version, 1);
    assert.deepEqual(retry, saved);
    assert.equal((await api('/driver/application', ids.unapproved, 'PUT', {
      ...initial, vehicleModel: 'Different stale draft',
    })).status, 409);
    assert.equal((await api('/driver/application',ids.driver)).data,null);
    assert.equal((await api('/driver/offers',ids.unapproved)).status,403);
    const review={version:saved.data.version,approved:true,identityChecked:true,screeningChecked:true,insuranceChecked:true,note:"External verification evidence reference TEST-123"};
    const path=`/admin/driver-applications/${ids.unapproved}/review`;
    assert.equal((await api(path,ids.unapproved,'POST',review)).status,403);
    assert.equal((await api(path,ids.admin,'POST',{...review,screeningChecked:false})).status,400);
    assert.equal((await api(path,ids.admin,'POST',review)).status,200);
    const approvedReplay = await api('/driver/application', ids.unapproved, 'PUT', initial);
    assert.equal(approvedReplay.data.status, 'approved');
    assert.equal(approvedReplay.data.version, 1);
    assert.equal((await api(path,ids.admin,'POST',review)).status,409);
    const next=await api('/driver/application',ids.unapproved,'PUT',{...application,vehicleModel:"Prius"});assert.equal(next.data.status,'pending');
    assert.equal((await api('/driver/offers',ids.unapproved)).status,403);
    assert.equal((await api(path,ids.admin,'POST',review)).status,409);
    assert.equal((await api(path,ids.admin,'POST',{...review,version:next.data.version})).status,200);
    assert.equal((await api("/driver/offers",ids.unapproved)).status,409);
    assert.equal((await goOnline(ids.unapproved)).status,200);
    const listing=await api('/admin/driver-applications',ids.admin);assert.equal(listing.status,200);assert.ok(listing.data.some((r:any)=>r.application.profileId===ids.unapproved));
  });
  await t.test("in-flight driver review and dispatch changes recheck current administrator authority", async () => {
    const reviewer = randomUUID();
    const applicant = randomUUID();
    await db.insert(profilesTable).values([
      { id: reviewer, clerkUserId: reviewer, displayName: "Review authority fixture", role: "admin" },
      { id: applicant, clerkUserId: applicant, displayName: "Application review fixture", role: "driver" },
    ]);
    const saved = await api('/driver/application', applicant, 'PUT', {
      phone: '+1 865 555 0110', vehicleMake: 'Toyota', vehicleModel: 'Corolla',
      vehicleYear: 2022, licenseState: 'TN', licenseExpiresOn: '2035-12-31',
      eligibilityAttested: true, insuranceAttested: true, expectedVersion: 0,
    });
    assert.equal(saved.status, 200);
    const reviewPath = `/admin/driver-applications/${applicant}/review`;
    const review = {
      version: saved.data.version, approved: true, identityChecked: true, screeningChecked: true,
      insuranceChecked: true, note: 'Synthetic approval with all checks complete.',
    };
    async function denyAfterAdministratorRevocation(send: () => ReturnType<typeof api>) {
      await db.update(profilesTable).set({ role: "admin" }).where(eq(profilesTable.id, reviewer));
      const result = await beforeMutationTransaction(send, () =>
        db.update(profilesTable).set({ role: "customer" }).where(eq(profilesTable.id, reviewer)));
      assert.equal(result.status, 403);
    }
    await denyAfterAdministratorRevocation(() => api(reviewPath, reviewer, "POST", review));
    assert.equal((await api("/driver/application", applicant)).data.status, "pending");
    assert.equal((await api("/driver/availability", applicant)).data.approved, false);
    assert.equal((await api(reviewPath, ids.admin, "POST", review)).status, 200);
    await denyAfterAdministratorRevocation(() =>
      api(`/admin/drivers/${applicant}/approval`, reviewer, "PATCH", { approved: false }));
    assert.equal((await api("/driver/availability", applicant)).data.approved, true);
  });
  await t.test(
    "customer cannot grant driver approval and admin revocation takes effect",
    async () => {
      assert.equal(
        (
          await api(
            `/admin/drivers/${ids.unapproved}/approval`,
            ids.customer,
            "PATCH",
            { approved: true },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await api(
            `/admin/drivers/${ids.unapproved}/approval`,
            ids.admin,
            "PATCH",
            { approved: true },
          )
        ).status,
        200,
      );
      assert.equal((await api("/driver/offers", ids.unapproved)).status, 200);
      assert.equal(
        (
          await api(
            `/admin/drivers/${ids.unapproved}/approval`,
            ids.admin,
            "PATCH",
            { approved: false },
          )
        ).status,
        200,
      );
      assert.equal((await api("/driver/offers", ids.unapproved)).status, 403);
      const path = `/admin/drivers/${ids.unapproved}/approval`;
      const summary = () => api("/admin/drivers", ids.admin).then(result =>
        result.data.find((driver: { id: string }) => driver.id === ids.unapproved));
      const revoked = await summary();
      assert.equal(revoked.applicationStatus, "approved");
      assert.equal(revoked.dispatchAccess, false);
      assert.equal("clerkUserId" in revoked, false);
      const [application] = await db.select().from(driverApplicationsTable)
        .where(eq(driverApplicationsTable.profileId, ids.unapproved));
      try {
        await db.update(driverApplicationsTable).set({ licenseExpiresOn: "2020-01-01" })
          .where(eq(driverApplicationsTable.profileId, ids.unapproved));
        assert.equal((await summary()).licenseExpired, true);
        const expired = await api(path, ids.admin, "PATCH", { approved: true });
        assert.deepEqual(expired, { status: 409, data: { error: "The driver license has expired. Review an updated application." } });
        assert.equal((await summary()).dispatchAccess, false);
      } finally {
        await db.update(driverApplicationsTable).set({ licenseExpiresOn: application.licenseExpiresOn })
          .where(eq(driverApplicationsTable.profileId, ids.unapproved));
      }
      try {
        await db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, ids.unapproved));
        assert.equal((await api(path, ids.admin, "PATCH", { approved: true })).status, 409);
        assert.equal((await summary()).dispatchAccess, false);
      } finally {
        await db.update(profilesTable).set({ isActive: true }).where(eq(profilesTable.id, ids.unapproved));
      }
    },
  );
  await t.test("checkout rejects inputs changed between price calculation and transaction commit",async()=>{
    const [originalItem]=await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item));
    const [originalAddress]=await db.select().from(addressesTable).where(eq(addressesTable.id,ids.address));
    const [originalSetting]=await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.settingKey,'test_pricing'));
    const scenarios=[
      {change:()=>db.update(profilesTable).set({isActive:false}).where(eq(profilesTable.id,ids.restaurant)),reset:()=>db.update(profilesTable).set({isActive:true}).where(eq(profilesTable.id,ids.restaurant))},
      {change:()=>db.update(platformSettingsTable).set({value:{...originalSetting.value,deliveryFeeCents:799}}).where(eq(platformSettingsTable.settingKey,'test_pricing')),reset:()=>db.update(platformSettingsTable).set({value:originalSetting.value}).where(eq(platformSettingsTable.settingKey,'test_pricing'))},
      {change:()=>db.update(menuItemsTable).set({priceCents:originalItem.priceCents+100}).where(eq(menuItemsTable.id,ids.item)),reset:()=>db.update(menuItemsTable).set({priceCents:originalItem.priceCents}).where(eq(menuItemsTable.id,ids.item))},
      {change:()=>db.update(menuItemsTable).set({isAvailable:false}).where(eq(menuItemsTable.id,ids.item)),reset:()=>db.update(menuItemsTable).set({isAvailable:true}).where(eq(menuItemsTable.id,ids.item))},
      {change:()=>db.update(addressesTable).set({deliveryInstructions:'Changed after price calculation'}).where(eq(addressesTable.id,ids.address)),reset:()=>db.update(addressesTable).set({deliveryInstructions:originalAddress.deliveryInstructions}).where(eq(addressesTable.id,ids.address))},
      {change:()=>db.update(restaurantsTable).set({acceptingOrders:false}).where(eq(restaurantsTable.id,ids.business)),reset:()=>db.update(restaurantsTable).set({acceptingOrders:true}).where(eq(restaurantsTable.id,ids.business))},
    ];
    for(const scenario of scenarios){
      const quote=await api('/orders/quote',ids.customer,'POST',input());assert.equal(quote.status,200);
      const original=db.transaction.bind(db);let release!:()=>void,arrived!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>arrived=r);let caught=false;
      (db as any).transaction=async(...args:any[])=>{if(!caught){caught=true;arrived();await gate;}return (original as any)(...args);};
      const key=randomUUID();const pending=api('/orders',ids.customer,'POST',{...input(),expectedTotalCents:quote.data.totalCents},key);
      try{await entered;await scenario.change();(db as any).transaction=original;release();const result=await pending;assert.equal(result.status,409,JSON.stringify(result.data));
        const rows=await db.select().from(ordersTable).where(eq(ordersTable.requestKey,`${ids.customer}:${key}`));assert.equal(rows.length,0);
      }finally{(db as any).transaction=original;release();await pending;await scenario.reset();}
    }
  });
  await t.test("preparation instructions persist as separate order lines and delivery instructions stay immutable",async()=>{
    const body={...input(),items:[{menuItemId:ids.item,quantity:1,specialInstructions:'No onions'},{menuItemId:ids.item,quantity:1,specialInstructions:'Extra onions'}]};
    const [address]=await db.select().from(addressesTable).where(eq(addressesTable.id,ids.address));
    await db.update(addressesTable).set({deliveryInstructions:'Use side entrance'}).where(eq(addressesTable.id,ids.address));
    try{const quote=await api('/orders/quote',ids.customer,'POST',body);const order=await api('/orders',ids.customer,'POST',{...body,expectedTotalCents:quote.data.totalCents},randomUUID());assert.equal(order.status,201);
      assert.deepEqual(order.data.items.map((i:any)=>i.specialInstructions).sort(),['Extra onions','No onions']);
      await db.update(addressesTable).set({deliveryInstructions:'New instructions for a future order'}).where(eq(addressesTable.id,ids.address));
      const loaded=await api(`/orders/${order.data.id}`,ids.customer);assert.equal(loaded.data.deliveryAddress.deliveryInstructions,'Use side entrance');
    }finally{await db.update(addressesTable).set({deliveryInstructions:address.deliveryInstructions}).where(eq(addressesTable.id,ids.address));}
  });
  await t.test(
    "checkout creation is idempotent and body conflicts are rejected",
    async () => {
      const quote = await api("/orders/quote", ids.customer, "POST", input());
      const key = randomUUID();
      const data = { ...input(), expectedTotalCents: quote.data.totalCents };
      const first = await api("/orders", ids.customer, "POST", data, key);
      const replay = await api("/orders", ids.customer, "POST", data, key);
      assert.equal(first.status, 201, JSON.stringify(first.data));
      assert.equal(replay.status, 200);
      assert.equal(first.data.id, replay.data.id);
      assert.equal(
        (
          await api(
            "/orders",
            ids.customer,
            "POST",
            { ...data, tipCents: 100 },
            key,
          )
        ).status,
        409,
      );
      assert.equal(
        (
          await api(`/orders/${first.data.id}`, ids.restaurant, "PATCH", {
            status: "accepted",
          })
        ).status,
        409,
      );
    },
  );
  await t.test(
    "concurrent checkout retries create exactly one order",
    async () => {
      const quote = await api("/orders/quote", ids.customer, "POST", input());
      const key = randomUUID();
      const body = { ...input(), expectedTotalCents: quote.data.totalCents };
      const results = await Promise.all([
        api("/orders", ids.customer, "POST", body, key),
        api("/orders", ids.customer, "POST", body, key),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 201]);
      assert.equal(results[0].data.id, results[1].data.id);
    },
  );
  await t.test(
    "a driver can release an unpicked delivery for reassignment",
    async () => {
      const order = await create();
      await ready(order.id);
      assert.equal(
        (await api(`/driver/orders/${order.id}/claim`, ids.driver, "POST"))
          .status,
        201,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/release`, ids.driver2, "POST"))
          .status,
        409,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/release`, ids.driver, "POST"))
          .status,
        200,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/claim`, ids.driver2, "POST"))
          .status,
        201,
      );
      assert.equal(
        (
          await api(`/orders/${order.id}/cancel`, ids.admin, "POST", {
            reason: "End reassignment test",
          })
        ).status,
        200,
      );
    },
  );
  await t.test("support cases protect order privacy and deduplicate requests with auditable versioned resolution",async()=>{
    const order=await create();const body={id:randomUUID(),orderId:order.id,category:'delivery',subject:'Help with delivery',message:'Please check this order and contact me in the app.'};
    assert.equal((await api('/support/cases',null,'POST',body)).status,401);
    assert.equal((await api('/support/cases',ids.other,'POST',body)).status,404);
    const created=await Promise.all([api('/support/cases',ids.customer,'POST',body),api('/support/cases',ids.customer,'POST',body)]);assert.deepEqual(created.map(r=>r.status).sort(),[200,201]);
    assert.equal((await api('/support/cases',ids.customer,'POST',{...body,subject:'Changed subject'})).status,409);
    const own=await api('/support/cases',ids.customer);assert.equal(own.data.filter((c:any)=>c.id===body.id).length,1);
    assert.equal((await api('/support/cases',ids.other)).data.some((c:any)=>c.id===body.id),false);
    assert.equal((await api('/admin/support/cases',ids.customer)).status,403);
    const path=`/admin/support/cases/${body.id}`;const change={version:1,status:'resolved',resolution:'Customer contacted; delivery instructions clarified.'};
    assert.equal((await api(path,ids.customer,'PATCH',change)).status,403);
    const reviewed=await Promise.all([api(path,ids.admin,'PATCH',change),api(path,ids.admin,'PATCH',change)]);assert.deepEqual(reviewed.map(r=>r.status).sort(),[200,409]);
    const after=await api('/support/cases',ids.customer);assert.equal(after.data.find((c:any)=>c.id===body.id).status,'resolved');
    const notices=await db.select().from(notificationsTable).where(eq(notificationsTable.eventKey,`support:${body.id}:2`));assert.equal(notices.length,1);assert.equal(notices[0].profileId,ids.customer);
    const [unchanged]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));assert.equal(unchanged.status,order.status);
  });
  await t.test("handoff proof is private, rate limited, atomic and safe under concurrent retries",async()=>{
    const order=await create();await ready(order.id);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,ids.driver,'POST')).status,201);
    assert.equal((await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST')).status,409);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,ids.driver,'POST')).status,200);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,ids.driver,'POST')).status,200);
    const codePath=`/orders/${order.id}/delivery-code`,deliverPath=`/driver/orders/${order.id}/deliver`;
    assert.equal((await api(codePath,ids.driver,'POST')).status,403);
    assert.equal((await api(codePath,ids.other,'POST')).status,404);
    assert.equal((await api(`/orders/${order.id}/delivery-proof`,ids.other)).status,404);
    const first=await api(codePath,ids.customer,'POST');assert.equal(first.status,200);
    const getDelivery = async () => (await db.select().from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, order.id)))[0];
    const originalProof = await getDelivery();
    const originalTransaction = db.transaction;
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    db.transaction = async (...args) => {
      entered();
      await resume;
      return originalTransaction.call(db, ...args);
    };
    const reissue = api(codePath, ids.customer, "POST");
    try {
      await started;
      await db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, ids.customer));
      release();
      const refused = await reissue;
      assert.equal(refused.status, 403);
      assert.equal(refused.data.code, undefined);
      assert.deepEqual(await getDelivery(), originalProof, "Suspension must leave the prior proof untouched");
    } finally {
      db.transaction = originalTransaction;
      release();
      await reissue;
      await db.update(profilesTable).set({ isActive: true }).where(eq(profilesTable.id, ids.customer));
    }
    const wrong=first.data.code==='000000'?'000001':'000000';
    for(let i=0;i<5;i++)assert.equal((await api(deliverPath,ids.driver,'POST',{code:wrong})).status,400);
    assert.equal((await api(deliverPath,ids.driver,'POST',{code:first.data.code})).status,400);
    const expired=await api(codePath,ids.customer,'POST');
    await db.update(deliveriesTable).set({handoffExpiresAt:new Date(Date.now()-1000)}).where(eq(deliveriesTable.orderId,order.id));
    assert.equal((await api(deliverPath,ids.driver,'POST',{code:expired.data.code})).status,400);
    const fresh=await api(codePath,ids.customer,'POST');assert.equal(fresh.status,200);
    await engine.exec("CREATE FUNCTION test_fail_delivery_earnings() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected settlement failure'; END $$; CREATE TRIGGER test_delivery_failure BEFORE INSERT ON payouts FOR EACH ROW EXECUTE FUNCTION test_fail_delivery_earnings();");
    try {assert.equal((await api(deliverPath,ids.driver,'POST',{code:fresh.data.code})).status,500);}finally{await engine.exec('DROP TRIGGER test_delivery_failure ON payouts; DROP FUNCTION test_fail_delivery_earnings();');}
    const [pending]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));assert.equal(pending.status,'picked_up');assert.equal(pending.proofConfirmedAt,null);assert.ok(pending.handoffHash);
    assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id))).length,0);
    const results=await Promise.all([api(deliverPath,ids.driver,'POST',{code:fresh.data.code}),api(deliverPath,ids.driver,'POST',{code:fresh.data.code})]);assert.deepEqual(results.map(x=>x.status),[200,200]);
    const [delivered]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));assert.equal(delivered.status,'delivered');assert.ok(delivered.proofConfirmedAt);assert.equal(delivered.handoffHash,null);
    const proof=await api(`/orders/${order.id}/delivery-proof`,ids.customer);assert.equal(proof.data.method,'customer_code');assert.equal(JSON.stringify(proof.data).includes(fresh.data.code),false);
    assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id))).length,2);
    const [saved]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));assert.equal(saved.status,'delivered');
    const events=await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId,order.id));assert.equal(events.filter(e=>e.toStatus==='delivered').length,1);
    const notices=await db.select().from(notificationsTable).where(eq(notificationsTable.orderId,order.id));assert.equal(notices.filter(n=>n.eventKey===`${order.id}:delivered`).length,3);
    const journals=await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId,order.id));assert.equal(journals.filter(j=>j.kind==='allocation').length,1);
    const lines=await db.select().from(ledgerLinesTable).where(eq(ledgerLinesTable.transactionId,`allocation:${order.id}`));assert.equal(lines.reduce((n,l)=>n+l.amountCents,0),0);
  });
  await t.test("admin assignments enforce eligibility, optimistic concurrency, notifications and GPS privacy", async () => {
    for (const driver of [ids.driver, ids.driver2])
      assert.equal((await goOnline(driver)).status, 200);
    const order = await create(); await ready(order.id);
    const path = `/admin/orders/${order.id}/assignment`;
    const initial = {driverProfileId:ids.driver, expectedDriverProfileId:null, expectedAssignedAt:null, reason:"Assign verified online driver"};
    assert.equal((await api(path, null, "POST", initial)).status, 401);
    assert.equal((await api(path, ids.driver, "POST", initial)).status, 403);
    assert.equal((await api(path, ids.admin, "POST", {...initial, reason:""})).status, 400);
    for (const driver of [ids.unapproved, ids.customer, randomUUID()])
      assert.equal((await api(path, ids.admin, "POST", {...initial, driverProfileId:driver})).status, 409);
    await api("/driver/availability", ids.driver, "PUT", {available:false});
    assert.equal((await api(path, ids.admin, "POST", initial)).status, 409);
    await goOnline(ids.driver);
    await db.update(driverPresenceTable).set({heartbeatAt:new Date(Date.now()-100000)}).where(eq(driverPresenceTable.profileId,ids.driver));
    assert.equal((await api(path, ids.admin, "POST", initial)).status, 409);
    await goOnline(ids.driver);
    const assigned = await api(path, ids.admin, "POST", initial);
    assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
    assert.equal((await api(path, ids.admin, "POST", initial)).status, 409);
    const arrivalPath = `/driver/orders/${order.id}/arrive`;
    assert.equal((await api(arrivalPath,ids.customer,'POST')).status,403);
    assert.equal((await api(arrivalPath,ids.driver2,'POST')).status,409);
    assert.equal((await api('/driver/orders/not-a-uuid/arrive',ids.driver,'POST')).status,400);
    assert.equal((await api(arrivalPath,ids.driver,'POST',{latitude:35.8,longitude:-84.6,gpsVerified:true})).status,400);
    const [notArrived]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));assert.equal(notArrived.arrivedAt,null);
    const arrivals=await Promise.all([api(arrivalPath,ids.driver,'POST'),api(arrivalPath,ids.driver,'POST')]);
    assert.deepEqual(arrivals.map(r=>r.status),[200,200]);
    assert.equal(arrivals[0].data.arrivedAt,arrivals[1].data.arrivedAt);
    assert.equal(arrivals[0].data.verification,"driver_reported");
    assert.equal((await api(`/orders/${order.id}/tracking`,ids.customer)).data.arrivalVerification,"driver_reported");
    const arrivalNotices=await db.select().from(notificationsTable).where(eq(notificationsTable.orderId,order.id));
    assert.equal(arrivalNotices.filter(n=>n.eventKey.includes(':arrival:')).length,3);
    assert.ok(arrivalNotices.some(n=>n.profileId===ids.restaurant && n.eventKey.includes(':arrival:')));
    const arrivalAudits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));
    assert.equal(arrivalAudits.filter(a=>a.action==='delivery.arrived').length,1);
    assert.ok((await api('/driver/deliveries',ids.driver)).data.find((d:any)=>d.orderId===order.id).arrivedAt);
    const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));
    const previousAssignmentFix = {latitude:35,longitude:-84,accuracyMeters:8,observedAt:new Date()};
    await db.insert(deliveryLocationsTable).values({deliveryId:delivery.id,driverProfileId:ids.driver,...previousAssignmentFix});
    assert.ok((await api(`/orders/${order.id}/tracking`,ids.customer)).data.location);
    const reassigned = await api(path,ids.admin,"POST",{...initial,driverProfileId:ids.driver2,expectedDriverProfileId:ids.driver,expectedAssignedAt:assigned.data.assignedAt,reason:"Reassign before pickup due to driver issue"});
    assert.equal(reassigned.status,200,JSON.stringify(reassigned.data));
    assert.equal((await api(arrivalPath,ids.driver,'POST')).status,409);
    assert.equal((await api('/driver/deliveries',ids.driver2)).data.find((d:any)=>d.orderId===order.id).arrivedAt,null);
    assert.equal((await api(arrivalPath,ids.driver2,'POST')).status,200);

    assert.equal((await api(`/orders/${order.id}/tracking`,ids.customer)).data.location,null);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,ids.driver,"POST")).status,409);
    assert.equal((await api(`/driver/orders/${order.id}/location`,ids.driver,"POST",{latitude:35,longitude:-84,accuracyMeters:8,observedAt:new Date()})).status,403);
    const notices=await db.select().from(notificationsTable).where(eq(notificationsTable.orderId,order.id));
    const assignmentNotices=notices.filter(n=>n.eventKey.includes(":assignment:"));
    assert.equal(assignmentNotices.length,7); // three initial recipients, four on reassignment
    assert.ok(assignmentNotices.some(n=>n.profileId===ids.driver && n.title.includes("removed")));
    const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));
    assert.equal(audits.filter(a=>a.action==='delivery.assignment.updated').length,2);
    const released=await api(path,ids.admin,"POST",{...initial,driverProfileId:null,expectedDriverProfileId:ids.driver2,expectedAssignedAt:reassigned.data.assignedAt,reason:"Return delivery to dispatch queue"});
    assert.equal(released.status,200);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,ids.driver,"POST")).status,201);
    const [claimed]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));
    assert.ok(claimed.assignedAt && previousAssignmentFix.observedAt < claimed.assignedAt);
    const locationPath = `/driver/orders/${order.id}/location`;
    const delayedFix = await api(locationPath,ids.driver,'POST',previousAssignmentFix);
    assert.equal(delayedFix.status,202);
    assert.equal(delayedFix.data.accepted,false,'A fresh-enough fix from a prior assignment must not be shared');
    const tracking = await api(`/orders/${order.id}/tracking`,ids.customer);
    assert.equal(tracking.data.locationStatus,'not_shared');
    assert.equal(tracking.data.location,null);
    const currentFix = await api(locationPath,ids.driver,'POST',{...previousAssignmentFix,latitude:36,observedAt:claimed.assignedAt});
    assert.equal(currentFix.status,202);
    assert.equal(currentFix.data.accepted,true);
    assert.equal((await api(`/orders/${order.id}/tracking`,ids.customer)).data.location.latitude,36);
    assert.equal((await api(`/driver/orders/${order.id}/release`,ids.driver,"POST")).status,200);
    assert.equal((await api(`/orders/${order.id}/tracking`,ids.customer)).data.location,null);
    assert.equal((await db.select().from(deliveryLocationsTable).where(eq(deliveryLocationsTable.deliveryId,claimed.id))).length,0);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,ids.driver2,"POST")).status,201);
    const [current]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));
    await api(`/driver/orders/${order.id}/pickup`,ids.driver2,"POST");
    assert.equal((await api(arrivalPath,ids.driver2,'POST')).status,409);
    assert.equal((await api(path,ids.admin,"POST",{...initial,expectedDriverProfileId:ids.driver2,expectedAssignedAt:current.assignedAt?.toISOString()})).status,409);
    const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,"POST");
    assert.equal((await api(`/driver/orders/${order.id}/deliver`,ids.driver2,"POST",{code:code.data.code})).status,200);
  });
  await t.test("driver custody actions recheck authorization after a concurrent approval revocation", async () => {
    for (const action of ["release", "arrive", "pickup", "deliver"]) {
      const courier = randomUUID();
      await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: `Revocation ${action} fixture`, role: "driver", driverApproved: true });
      const order = await create(); await ready(order.id);
      await goOnline(courier);
      assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 201);
      let body: { code: string } | undefined;
      if (action === "deliver") {
        assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);
        const proof = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
        body = { code: proof.data.code };
      }
      const [before] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
      const original = db.transaction.bind(db);
      let release!: () => void, entered!: () => void, paused = false;
      const gate = new Promise<void>(resolve => release = resolve), started = new Promise<void>(resolve => entered = resolve);
      (db as any).transaction = async (...args: any[]) => { if (!paused) { paused = true; entered(); await gate; } return (original as any)(...args); };
      const pending = api(`/driver/orders/${order.id}/${action}`, courier, "POST", body);
      try {
        await started;
        assert.equal((await api(`/admin/drivers/${courier}/approval`, ids.admin, "PATCH", { approved: false })).status, 200);
        (db as any).transaction = original; release();
        const response = await pending;
        assert.equal(response.status, 403, `${action}: ${JSON.stringify(response.data)}`);
        const [after] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
        assert.deepEqual(after, before, "Revoked in-flight actions must not change custody, proof or delivery timestamps");
        assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id))).length, 0);
      } finally {
        (db as any).transaction = original; release(); await pending;
        await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close isolated approval-race fixture" });
      }
    }
  });
  await t.test("driver permission lock permits concurrent notification FK checks", { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Permission lock fixture", role: "driver", driverApproved: true });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => release = resolve), started = new Promise<void>(resolve => entered = resolve);
    const held = db.transaction(async tx => { await requireLockedDriverAccess(tx, courier); entered(); await gate; });
    await started;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const writer = db.insert(notificationsTable).values({ profileId: courier, eventKey: randomUUID(), title: "Concurrent FK fixture", body: "Local notification fixture" }).then(() => true);
    try {
      const completed = await Promise.race([writer, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 5000); })]);
      assert.equal(completed, true, "Permission checks must not block notification foreign-key checks while waiting for order locks");
    } finally {
      if (timer) clearTimeout(timer);
      release(); await held; await writer;
    }
  });
  await t.test("dispatch waits safely for the order and rechecks GPS before assigning", { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({
      id: courier, clerkUserId: courier, displayName: "Dispatch contention fixture", role: "driver", driverApproved: true,
    });
    for (const action of ["assign", "claim"] as const) {
      const order = await create();
      await ready(order.id);
      assert.equal((await goOnline(courier)).status, 200);
      let pending: ReturnType<typeof api> | undefined;
      try {
        await db.transaction(async tx => {
          await tx.select({ id: ordersTable.id }).from(ordersTable)
            .where(eq(ordersTable.id, order.id)).for("update");
          pending = action === "assign"
            ? api(`/admin/orders/${order.id}/assignment`, ids.admin, "POST", {
                driverProfileId: courier, expectedDriverProfileId: null, expectedAssignedAt: null,
                reason: "Check dispatch order contention",
              })
            : api(`/driver/orders/${order.id}/claim`, courier, "POST");
          // Observe the real PostgreSQL lock wait without relying on request timing.
          const deadline = Date.now() + 5000;
          let waiting = false;
          while (!waiting && Date.now() < deadline) {
            const result = await tx.execute<{ waiting: boolean }>(sql`
              select exists (
                select 1 from pg_locks
                where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
              ) as waiting
            `);
            waiting = result.rows[0].waiting;
            if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.equal(waiting, true, "The request must wait for the held order");
          if (action === "assign") {
            // Simulate the fix expiring while waiting without a wall-clock sleep.
            await tx.update(driverDutyLocationsTable)
              .set({ observedAt: sql`clock_timestamp() - interval '3 minutes'` })
              .where(eq(driverDutyLocationsTable.profileId, courier));
          } else {
            // The held order transaction must still be able to reference the courier.
            await tx.insert(notificationsTable).values({
              profileId: courier, eventKey: randomUUID(), title: "Dispatch contention", body: "Fixture only",
            });
          }
        });
        assert.ok(pending);
        const response = await pending;
        if (action === "assign") {
          assert.equal(response.status, 409);
          assert.match(response.data.error, /fresh.*GPS/i);
          const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
          assert.equal(delivery?.driverProfileId ?? null, null);
        } else {
          assert.equal(response.status, 201);
        }
      } finally {
        if (pending) await pending;
        await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close dispatch contention fixture" });
      }
    }
    await api("/driver/availability", courier, "PUT", { available: false });
  });
  await t.test("pickup and reassignment cannot both change custody, and the final driver earns the delivery", async () => {
    for (const driver of [ids.driver, ids.driver2]) {
      assert.equal((await goOnline(driver)).status, 200);
    }
    const order = await create();
    const assignmentPath = `/admin/orders/${order.id}/assignment`;
    const pickupPath = `/driver/orders/${order.id}/pickup`;
    const firstAssignment = {
      driverProfileId: ids.driver,
      expectedDriverProfileId: null,
      expectedAssignedAt: null,
      reason: "Assign driver for custody verification",
    };
    assert.equal((await api(assignmentPath, ids.admin, "POST", firstAssignment)).status, 409);
    await ready(order.id);
    const alreadyUnassigned = await api(assignmentPath, ids.admin, "POST", { ...firstAssignment, driverProfileId: null });
    assert.deepEqual(alreadyUnassigned, {
      status: 200, data: { orderId: order.id, status: "unassigned", driverProfileId: null, assignedAt: null },
    });
    const assigned = await api(assignmentPath, ids.admin, "POST", firstAssignment);
    assert.equal(assigned.status, 200);
    const sameAssignment = await api(assignmentPath, ids.admin, "POST", {
      ...firstAssignment, expectedDriverProfileId: ids.driver, expectedAssignedAt: assigned.data.assignedAt,
    });
    assert.deepEqual(sameAssignment, assigned, "A no-op must preserve the dispatch concurrency values");

    const [reassigned, pickedUp] = await Promise.all([
      api(assignmentPath, ids.admin, "POST", {
        driverProfileId: ids.driver2,
        expectedDriverProfileId: ids.driver,
        expectedAssignedAt: assigned.data.assignedAt,
        reason: "Reassign concurrently with pickup",
      }),
      api(pickupPath, ids.driver, "POST"),
    ]);
    assert.deepEqual([reassigned.status, pickedUp.status].sort(), [200, 409]);

    const finalDriver = reassigned.status === 200 ? ids.driver2 : ids.driver;
    if (finalDriver === ids.driver2) {
      assert.equal((await api(pickupPath, finalDriver, "POST")).status, 200);
    }
    const code = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
    assert.equal(code.status, 200);
    const completed = await api(`/driver/orders/${order.id}/deliver`, finalDriver, "POST", { code: code.data.code });
    assert.equal(completed.status, 200);

    const earnings = await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id));
    assert.deepEqual(earnings.filter((entry) => entry.kind === "driver").map((entry) => entry.recipientProfileId), [finalDriver]);
  });
  await t.test("admin assignments race safely with driver claims and reject busy or expired drivers", async () => {
    for (const driver of [ids.driver,ids.driver2]) await goOnline(driver);
    const first=await create(), second=await create(); await ready(first.id);await ready(second.id);
    const assign=(orderId:string,driverProfileId:string)=>api(`/admin/orders/${orderId}/assignment`,ids.admin,'POST',{driverProfileId,expectedDriverProfileId:null,expectedAssignedAt:null,reason:'Concurrency safety verification'});
    const race=await Promise.all([assign(first.id,ids.driver),api(`/driver/orders/${first.id}/claim`,ids.driver2,'POST')]);
    assert.equal(race.filter(r=>[200,201].includes(r.status)).length,1);
    assert.equal(race.filter(r=>r.status===409).length,1);
    const [delivery]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,first.id));
    assert.equal((await assign(second.id,delivery.driverProfileId!)).status,409);
    const free=delivery.driverProfileId===ids.driver?ids.driver2:ids.driver;
    const concurrent=await Promise.all([assign(second.id,free),assign(second.id,free)]);
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
    for(const order of [first,second]) assert.equal((await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'End assignment concurrency verification'})).status,200);
    const unpaid=await create();
    assert.equal((await assign(unpaid.id,ids.driver)).status,409);
    await api(`/orders/${unpaid.id}/cancel`,ids.customer,'POST',{reason:'End unpaid assignment test'});
    const expired=await create();await ready(expired.id);
    const [previousApplication]=await db.select().from(driverApplicationsTable).where(eq(driverApplicationsTable.profileId,ids.driver));
    const application=await api('/driver/application',ids.driver,'PUT',{phone:'+1 865 555 0199',vehicleMake:'Toyota',vehicleModel:'Corolla',vehicleYear:2022,licenseState:'TN',licenseExpiresOn:'2030-12-31',eligibilityAttested:true,insuranceAttested:true});
    assert.equal(application.status,200);
    await db.update(driverApplicationsTable).set({status:'approved',licenseExpiresOn:'2020-01-01'}).where(eq(driverApplicationsTable.profileId,ids.driver));
    await db.update(profilesTable).set({driverApproved:true}).where(eq(profilesTable.id,ids.driver));
    await db.update(driverPresenceTable).set({available:true,heartbeatAt:new Date()}).where(eq(driverPresenceTable.profileId,ids.driver));
    assert.equal((await assign(expired.id,ids.driver)).status,409);
    assert.equal((await api(`/driver/orders/${expired.id}/claim`,ids.driver,'POST')).status,403);
    await db.delete(driverApplicationsTable).where(eq(driverApplicationsTable.profileId,ids.driver));
    if(previousApplication) await db.insert(driverApplicationsTable).values(previousApplication);
    await api(`/orders/${expired.id}/cancel`,ids.admin,'POST',{reason:'End expired application verification'});
  });
  await t.test(
    "paid offers protect customer addresses and concurrent claim has one winner",
    async () => {
      const order = await create();
      await ready(order.id);
      for (const driver of [ids.driver, ids.driver2]) assert.equal((await goOnline(driver)).status, 200);
      const offers = await api("/driver/offers", ids.driver);
      assert.equal(offers.status, 200);
      assert.ok(offers.data.some((x: any) => x.orderId === order.id));
      assert.equal(
        JSON.stringify(offers.data).includes("PRIVATE CUSTOMER STREET"),
        false,
      );
      const results = await Promise.all([
        api(`/driver/orders/${order.id}/claim`, ids.driver, "POST"),
        api(`/driver/orders/${order.id}/claim`, ids.driver2, "POST"),
      ]);
      assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
      const winner = results[0].status === 201 ? ids.driver : ids.driver2;
      const loser = winner === ids.driver ? ids.driver2 : ids.driver;
      assert.equal(
        (await api(`/driver/orders/${order.id}/pickup`, loser, "POST")).status,
        409,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/deliver`, winner, "POST"))
          .status,
        409,
      );
      assert.equal(
        (
          await api(`/orders/${order.id}`, ids.restaurant, "PATCH", {
            status: "delivered",
          })
        ).status,
        403,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/pickup`, winner, "POST")).status,
        200,
      );
      const handoff=await api(`/orders/${order.id}/delivery-code`,ids.customer,"POST");assert.equal(handoff.status,200);

      assert.equal(
        (await api(`/driver/orders/${order.id}/deliver`, winner, "POST", {code:handoff.data.code}))
          .status,
        200,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/deliver`, winner, "POST", {code:handoff.data.code}))
          .status,
        200,
      );
      const earnings = await db
        .select()
        .from(payoutsTable)
        .where(eq(payoutsTable.orderId, order.id));
      assert.equal(earnings.length, 2);
      assert.equal(
        earnings.find((x) => x.kind === "restaurant")?.amountCents,
        1800,
      );
      assert.equal(earnings.find((x) => x.kind === "driver")?.amountCents, 699);
      for (const recipient of [ids.restaurant, winner])
        assert.equal(
          (await api("/payout-account/onboard", recipient, "POST")).status,
          200,
        );
      for (const payout of earnings) {
        assert.equal(
          (await api(`/admin/payouts/${payout.id}/transfer`, ids.admin, "POST"))
            .status,
          200,
        );
        assert.equal(
          (await api(`/admin/payouts/${payout.id}/transfer`, ids.admin, "POST"))
            .status,
          200,
        );
      }
      assert.equal(
        (
          await api(`/orders/${order.id}/cancel`, ids.admin, "POST", {
            reason: "Full test refund after delivery",
          })
        ).status,
        200,
      );
      const [fulfilled] = await db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, order.id));
      assert.equal(
        fulfilled.status,
        "delivered",
        "A post-delivery refund must preserve fulfillment history",
      );
      const reversed = await db
        .select()
        .from(payoutsTable)
        .where(eq(payoutsTable.orderId, order.id));
      assert.ok(
        reversed.every((x) => x.providerReversalId && x.status === "reversed"),
      );
      assert.equal(
        (
          await api(
            `/admin/payouts/${earnings[0].id}/transfer`,
            ids.admin,
            "POST",
          )
        ).status,
        409,
      );
    },
  );
  await t.test(
    "full refunds are idempotent and cancellation blocks dispatch",
    async () => {
      const order = await create();
      await pay(order.id);
      assert.equal(
        (await api(`/orders/${order.id}/payment`, ids.other)).status,
        403,
      );
      const cancellations = await Promise.all([
        api(`/orders/${order.id}/cancel`, ids.customer, "POST", {
          reason: "Test customer cancellation",
        }),
        api(`/orders/${order.id}/cancel`, ids.customer, "POST", {
          reason: "Test customer cancellation",
        }),
      ]);
      assert.ok(cancellations.every((r) => r.status === 200));
      const details = await api(`/orders/${order.id}/payment`, ids.customer);
      assert.equal(details.data.payment.status, "refunded");
      assert.equal(details.data.refund.status, "succeeded");
      assert.equal(
        (await api(`/orders/${order.id}/checkout`, ids.customer, "POST"))
          .status,
        409,
      );
      assert.equal(
        (await api(`/driver/orders/${order.id}/claim`, ids.driver, "POST"))
          .status,
        409,
      );
      assert.equal(
        (
          await db
            .select()
            .from(refundsTable)
            .where(eq(refundsTable.orderId, order.id))
        ).length,
        1,
      );
    },
  );
  await t.test(
    "unpaid cancellation never issues a refund or permits a later charge",
    async () => {
      const order = await create();
      assert.equal(
        (
          await api(`/orders/${order.id}/cancel`, ids.customer, "POST", {
            reason: "Cancel before payment",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await api(
            `/orders/${order.id}/sandbox-payment`,
            ids.customer,
            "POST",
            { outcome: "succeeded" },
          )
        ).status,
        409,
      );
      assert.equal(
        (
          await db
            .select()
            .from(refundsTable)
            .where(eq(refundsTable.orderId, order.id))
        ).length,
        0,
      );
    },
  );
  await t.test(
    "account deletion requests and device records are scoped to the signed-in user",
    async () => {
      assert.equal(
        (await api("/account/deletion-request", ids.other, "POST")).status,
        202,
      );
      assert.equal(
        (await api("/admin/deletion-requests", ids.customer)).status,
        403,
      );
      assert.equal(
        (await api("/admin/deletion-requests", ids.admin)).status,
        200,
      );
      assert.equal(
        (
          await api("/notification-devices", ids.customer, "POST", {
            platform: "ios",
            token: "invalid-but-long-enough",
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await api("/notification-devices", ids.customer, "POST", {
            platform: "android",
            token: "test_device_token_1234567890",
          })
        ).status,
        201,
      );
    },
  );
  await t.test('device enrollment status and revocation are account-scoped without returning push tokens', async () => {
    const input = { platform: 'android', token: 'device_status_fixture_token_123456' };
    const saved = await api('/notification-devices', ids.customer, 'POST', input);
    assert.equal(saved.status, 201);
    const id = saved.data.deviceId;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const status = await api(`/notification-devices/${id}`, ids.customer);
    assert.equal(status.status, 200); assert.deepEqual(status.data, { registered: true, platform: 'android', appId: 'com.rocoeats.app' });
    assert.equal((await api(`/notification-devices/${id}`, null)).status, 401);
    assert.equal((await api(`/notification-devices/${id}`, ids.other)).status, 404);
    assert.equal((await api('/notification-devices', ids.other, 'DELETE', { deviceId: id })).status, 204);
    assert.equal((await api(`/notification-devices/${id}`, ids.customer)).status, 200);
    assert.equal((await api('/notification-devices', ids.other, 'POST', input)).data.deviceId, id);
    assert.equal((await api(`/notification-devices/${id}`, ids.customer)).status, 404);
    assert.equal((await api(`/notification-devices/${id}`, ids.other)).status, 200);
    assert.equal((await api('/notification-devices', ids.customer, 'DELETE', { token: input.token })).status, 204);
    assert.equal((await api(`/notification-devices/${id}`, ids.other)).status, 200);
    assert.equal((await api('/notification-devices', ids.other, 'DELETE', { deviceId: id })).status, 204);
    assert.equal((await api(`/notification-devices/${id}`, ids.other)).status, 404);
    assert.equal((await api('/notification-devices', ids.other, 'DELETE', { deviceId: id, token: input.token })).status, 400);
  });
  await t.test(
    "notification reads cannot alter another account inbox",
    async () => {
      const inbox = await api("/notifications", ids.customer);
      assert.equal(inbox.status, 200);
      assert.ok(inbox.data.length > 0);
      assert.equal(
        (
          await api(
            `/notifications/${inbox.data[0].id}/read`,
            ids.other,
            "POST",
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await api(
            `/notifications/${inbox.data[0].id}/read`,
            ids.customer,
            "POST",
          )
        ).status,
        200,
      );
    },
  );
  await t.test(
    "signed Stripe test webhooks enforce session, totals, replay and live rejection",
    async () => {
      const order = await create();
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test", checkoutSessionId: "cs_test_fixture" })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      const stripe = new Stripe("sk_test_fixture");
      const send = async (event: any) => {
        const payload = JSON.stringify(event);
        const response = await fetch(`${origin}/api/webhooks/stripe`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": stripe.webhooks.generateTestHeaderString({
              payload,
              secret: "whsec_fixture",
            }),
          },
          body: payload,
        });
        if (response.status === 202) await processWebhookInbox();
        return response;
      };
      const event = {
        id: "evt_fixture",
        type: "checkout.session.completed",
        livemode: false,
        data: {
          object: {
            id: "cs_test_fixture",
            payment_status: "paid",
            payment_intent: "pi_fixture",
            metadata: { orderId: order.id },
            client_reference_id: order.id,
            amount_total: order.totalCents,
            currency: "usd",
          },
        },
      };
      assert.equal(
        (
          await api(
            `/orders/${order.id}/sandbox-payment`,
            ids.customer,
            "POST",
            { outcome: "succeeded" },
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await send({
            ...event,
            id: "evt_unpaid",
            data: {
              object: { ...event.data.object, payment_status: "unpaid" },
            },
          })
        ).status,
        202,
      );
      const [beforePaid] = await db
        .select()
        .from(paymentsTable)
        .where(eq(paymentsTable.orderId, order.id));
      assert.equal(beforePaid.status, "pending");
      assert.equal(
        (
          await send({
            ...event,
            id: "evt_async_failed",
            type: "checkout.session.async_payment_failed",
            data: {
              object: { ...event.data.object, payment_status: "unpaid" },
            },
          })
        ).status,
        202,
      );
      const [failedPayment] = await db
        .select()
        .from(paymentsTable)
        .where(eq(paymentsTable.orderId, order.id));
      assert.equal(failedPayment.status, "failed");

      assert.equal(
        (
          await send({
            ...event,
            id: "evt_mismatch",
            data: { object: { ...event.data.object, amount_total: 1 } },
          })
        ).status,
        202,
      );
      const [mismatch] = await db
        .select()
        .from(webhookInboxTable)
        .where(eq(webhookInboxTable.id, "evt_mismatch"));
      assert.equal(mismatch.state, "reconciliation");
      assert.equal(
        (await send({ ...event, id: "evt_live", livemode: true })).status,
        400,
      );
      assert.equal((await send(event)).status, 202);
      assert.equal((await send(event)).status, 202);
      const [payment] = await db
        .select()
        .from(paymentsTable)
        .where(eq(paymentsTable.orderId, order.id));
      assert.equal(payment.status, "succeeded");
      const unsigned = await fetch(`${origin}/api/webhooks/stripe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      });
      assert.equal(unsigned.status, 400);
      const [receipt] = await db.select().from(webhookInboxTable)
        .where(eq(webhookInboxTable.id, event.id));
      assert.equal(receipt.state, "processed");
      assert.ok(receipt.processedAt);
      assert.equal(payment.providerPaymentId, event.data.object.payment_intent);

      const orderPath = `/orders/${order.id}`;
      const driverPath = `/driver${orderPath}`;
      for (const status of ["accepted", "preparing", "ready_for_pickup"]) {
        assert.equal((await api(orderPath, ids.restaurant, "PATCH", { status })).status, 200);
      }
      assert.equal((await goOnline(ids.driver)).status, 200);
      const assignment = await api(`/admin${orderPath}/assignment`, ids.admin, "POST", {
        driverProfileId: ids.driver,
        expectedDriverProfileId: null,
        expectedAssignedAt: null,
        reason: "Assign driver for signed checkout fixture",
      });
      assert.equal(assignment.status, 200);
      assert.equal((await api(`${driverPath}/arrive`, ids.driver, "POST")).status, 200);
      assert.equal((await api(`${driverPath}/pickup`, ids.driver, "POST")).status, 200);
      const handoff = await api(`${orderPath}/delivery-code`, ids.customer, "POST");
      assert.equal(handoff.status, 200);
      assert.equal((await api(`${driverPath}/deliver`, ids.driver, "POST", { code: handoff.data.code })).status, 200);

      const payouts = await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id));
      assert.equal(payouts.length, 2);
      const restaurant = payouts.find((row) => row.kind === "restaurant");
      const driver = payouts.find((row) => row.kind === "driver");
      assert.equal(restaurant?.recipientProfileId, ids.restaurant);
      assert.equal(restaurant?.amountCents, 1800);
      assert.equal(driver?.recipientProfileId, ids.driver);
      assert.equal(driver?.amountCents, 699);

      const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
      const proof = {
        id: event.data.object.payment_intent,
        amountReceived: order.totalCents,
        currency: "usd",
        livemode: false,
        status: "succeeded",
        chargeId: "ch_signed_delivery_fixture",
        chargePaymentId: event.data.object.payment_intent,
        chargeAmount: order.totalCents,
        chargePaid: true,
        balance: {
          id: "txn_signed_delivery_fixture", sourceId: "ch_signed_delivery_fixture",
          kind: "charge", amountCents: order.totalCents, feeCents: 100,
          netCents: order.totalCents - 100, currency: "usd", status: "available",
        },
      } as const;
      const reconciled = await reconcilePayment(order.id, actor, "Verify signed delivery fixture charge", async () => proof);
      assert.equal(reconciled.feeCents, 100);
      assert.equal(reconciled.netCents, order.totalCents - 100);
      const journal = await db.select({ kind: ledgerTransactionsTable.kind, cents: ledgerLinesTable.amountCents })
        .from(ledgerLinesTable)
        .innerJoin(ledgerTransactionsTable, eq(ledgerTransactionsTable.id, ledgerLinesTable.transactionId))
        .where(eq(ledgerTransactionsTable.orderId, order.id));
      for (const kind of ["payment", "allocation", "provider_fee"]) {
        const lines = journal.filter((line) => line.kind === kind);
        assert.ok(lines.length > 0, `Missing ${kind} journal`);
        assert.equal(lines.reduce((sum, line) => sum + line.cents, 0), 0);
      }
      process.env.PAYMENT_PROVIDER = "sandbox";
      delete process.env.STRIPE_SECRET_KEY;
    },
  );
  await t.test(
    "missing pricing fails closed instead of using example fees",
    async () => {
      await db
        .delete(platformSettingsTable)
        .where(eq(platformSettingsTable.settingKey, "test_pricing"));
      try {
        const config = await api("/commerce/config", null);
        assert.equal(config.data.configurationRequired, true);
        assert.equal(config.data.pricing, null);
        assert.equal(
          (await api("/orders/quote", ids.customer, "POST", input())).status,
          503,
        );
      } finally {
        await db
          .insert(platformSettingsTable)
          .values({ settingKey: "test_pricing", value: testPricing });
      }
    },
  );
  await t.test(
    "one driver cannot claim simultaneous orders and stale GPS is rejected",
    async () => {
      const first = await create();
      const second = await create();
      await ready(first.id);
      await ready(second.id);
      const claims = await Promise.all([
        api(`/driver/orders/${first.id}/claim`, ids.driver, "POST"),
        api(`/driver/orders/${second.id}/claim`, ids.driver, "POST"),
      ]);
      assert.deepEqual(claims.map((r) => r.status).sort(), [201, 409]);
      const active = claims[0].status === 201 ? first : second;
      assert.equal(
        (
          await api(
            `/driver/orders/${active.id}/location`,
            ids.driver2,
            "POST",
            {
              latitude: 35,
              longitude: -84,
              accuracyMeters: 10,
              observedAt: new Date().toISOString(),
            },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await api(
            `/driver/orders/${active.id}/location`,
            ids.driver,
            "POST",
            {
              latitude: 35,
              longitude: -84,
              accuracyMeters: 10,
              observedAt: new Date(Date.now() - 300000).toISOString(),
            },
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await api(
            `/driver/orders/${active.id}/location`,
            ids.driver,
            "POST",
            {
              latitude: 35,
              longitude: -84,
              accuracyMeters: 10,
              observedAt: new Date().toISOString(),
            },
          )
        ).status,
        202,
      );
      assert.equal(
        (await api(`/orders/${active.id}/tracking`, ids.other)).status,
        403,
      );
      assert.equal(
        (await api(`/orders/${active.id}/tracking`, ids.customer)).data
          .locationStatus,
        "current",
      );
      await api(`/orders/${first.id}/cancel`, ids.admin, "POST", {
        reason: "End dispatch concurrency check",
      });
      await api(`/orders/${second.id}/cancel`, ids.admin, "POST", {
        reason: "End dispatch concurrency check",
      });
    },
  );
  await t.test(
    "a provider timeout retains its operation and retries the same request",
    async () => {
      const order = await create();
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test" })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      try {
        const queued = await api(
          `/orders/${order.id}/checkout`,
          ids.customer,
          "POST",
        );
        assert.equal(queued.status, 202);
        const id = queued.data.operationId;
        const receipts = new Map();
        let calls = 0;
        const provider = async (job: any) => {
          assert.equal(job.id, id);
          calls++;
          if (!receipts.has(job.id))
            receipts.set(job.id, {
              id: "cs_recovered_fixture",
              status: "open",
              url: "https://checkout.stripe.com/test-fixture",
            });
          if (calls === 1)
            throw new Error("Timeout after provider created session");
          return receipts.get(job.id);
        };
        await processFinancialOperation(provider);
        const [lost] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, id));
        assert.equal(lost.state, "queued");
        assert.ok(lost.firstAttemptAt);
        assert.equal(lost.attempts, 1);
        await db
          .update(financialOperationsTable)
          .set({ nextAttemptAt: new Date(0) })
          .where(eq(financialOperationsTable.id, id));
        await processFinancialOperation(provider);
        const [recovered] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, id));
        assert.equal(recovered.state, "succeeded");
        assert.equal(recovered.attempts, 2);
        assert.equal(receipts.size, 1);
        const [payment] = await db
          .select()
          .from(paymentsTable)
          .where(eq(paymentsTable.orderId, order.id));
        assert.equal(payment.checkoutSessionId, "cs_recovered_fixture");
        assert.equal(
          payment.status,
          "pending",
          "Preparing checkout must not invent payment success",
        );
        assert.equal(
          (await api(`/orders/${order.id}/financial-operations`, ids.other))
            .status,
          403,
        );
        await db
          .update(financialOperationsTable)
          .set({
            state: "queued",
            firstAttemptAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
            nextAttemptAt: new Date(0),
          })
          .where(eq(financialOperationsTable.id, id));
        let unsafeCalls = 0;
        await processFinancialOperation(async () => {
          unsafeCalls++;
          throw new Error("Must not call provider");
        });
        assert.equal(unsafeCalls, 0);
        const [held] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, id));
        assert.equal(held.state, "reconciliation");
        assert.equal(
          (
            await api(
              `/admin/financial-operations/${encodeURIComponent(id)}/reconcile`,
              ids.customer,
              "POST",
            )
          ).status,
          403,
        );
      } finally {
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "cancellation persists while transfer I/O is blocked; refund and recovery remain separate",
    async () => {
      const order = await create();
      await ready(order.id);
      await api(`/driver/orders/${order.id}/claim`, ids.driver, "POST");
      await api(`/driver/orders/${order.id}/pickup`, ids.driver, "POST");
      const handoff=await api(`/orders/${order.id}/delivery-code`,ids.customer,"POST");
      await api(`/driver/orders/${order.id}/deliver`, ids.driver, "POST",{code:handoff.data.code});
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test", providerPaymentId: `pi_${order.id}` })
        .where(eq(paymentsTable.orderId, order.id));
      await db
        .insert(connectedAccountsTable)
        .values({
          profileId: ids.restaurant,
          provider: "stripe_test",
          providerAccountId: "acct_test_recovery",
          ready: true,
        })
        .onConflictDoUpdate({
          target: connectedAccountsTable.profileId,
          set: {
            provider: "stripe_test",
            providerAccountId: "acct_test_recovery",
            ready: true,
          },
        });
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      let release!: () => void;
      let began!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (began = r));
      try {
        const payouts = await db
          .select()
          .from(payoutsTable)
          .where(eq(payoutsTable.orderId, order.id));
        const restaurant = payouts.find((p) => p.kind === "restaurant")!;
        const queued = await api(
          `/admin/payouts/${restaurant.id}/transfer`,
          ids.admin,
          "POST",
        );
        assert.equal(queued.status, 202);
        const worker = processFinancialOperation(async (job) => {
          assert.equal(job.id, `transfer:${restaurant.id}`);
          began();
          await gate;
          return { id: "tr_inflight_fixture", status: "succeeded" };
        });
        await started;
        process.env.ROCOEATS_TEST_PAYOUTS_ENABLED = "false";
        const cancel = await api(
          `/orders/${order.id}/cancel`,
          ids.admin,
          "POST",
          { reason: "Restaurant support cancellation during transfer" },
        );
        assert.equal(cancel.status, 200);
        const [savedRefund] = await db
          .select()
          .from(refundsTable)
          .where(eq(refundsTable.orderId, order.id));
        assert.equal(savedRefund.status, "pending");
        release();
        await worker;
        await processFinancialOperation(async (job) => {
          assert.equal(job.kind, "refund");
          return { id: "re_inflight_fixture", status: "succeeded" };
        });
        const [refunded] = await db
          .select()
          .from(paymentsTable)
          .where(eq(paymentsTable.orderId, order.id));
        assert.equal(refunded.status, "refunded");
        await processFinancialOperation(async (job) => {
          assert.equal(job.kind, "reversal");
          throw new Error("Recipient recovery temporarily unavailable");
        });
        const [stillRefunded] = await db
          .select()
          .from(paymentsTable)
          .where(eq(paymentsTable.orderId, order.id));
        assert.equal(stillRefunded.status, "refunded");
        const [recovery] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, `reversal:${restaurant.id}`));
        assert.equal(recovery.state, "queued");
        await db
          .update(financialOperationsTable)
          .set({ nextAttemptAt: new Date(0) })
          .where(eq(financialOperationsTable.id, recovery.id));
        await processFinancialOperation(async () => ({
          id: "trr_recovered_fixture",
          status: "succeeded",
        }));
        const [paid] = await db
          .select()
          .from(payoutsTable)
          .where(eq(payoutsTable.id, restaurant.id));
        assert.equal(paid.status, "reversed");
        await db.transaction((tx) =>
          journalRefund(tx, order.id, order.totalCents),
        );
        const report = await api(
          `/admin/ledger?orderId=${order.id}`,
          ids.admin,
        );
        assert.equal(report.status, 200, JSON.stringify(report.data));
        assert.equal(report.data.balanced, true);
        assert.ok(
          report.data.balances.every(
            (row: { balanceCents: string }) => row.balanceCents === "0",
          ),
          JSON.stringify(report.data.balances),
        );
      } finally {
        release?.();
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "a refund webhook arriving before the worker response is monotonic and replay-safe",
    async () => {
      const order = await create();
      await pay(order.id);
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test", providerPaymentId: `pi_${order.id}` })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      let release!: () => void;
      let began!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (began = r));
      try {
        await api(`/orders/${order.id}/cancel`, ids.customer, "POST", {
          reason: "Refund webhook race check",
        });
        const worker = processFinancialOperation(async (job) => {
          assert.equal(job.kind, "refund");
          began();
          await gate;
          return { id: "re_webhook_race", status: "pending" };
        });
        await started;
        const stripe = new Stripe("sk_test_fixture");
        const send = async (status: string, id: string) => {
          const payload = JSON.stringify({
            id,
            type: "refund.updated",
            livemode: false,
            data: {
              object: {
                id: "re_webhook_race",
                payment_intent: `pi_${order.id}`,
                amount: order.totalCents,
                currency: "usd",
                status,
                metadata: { operationId: `refund:${order.id}` },
              },
            },
          });
          const response = await fetch(`${origin}/api/webhooks/stripe`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "stripe-signature": stripe.webhooks.generateTestHeaderString({
                payload,
                secret: "whsec_fixture",
              }),
            },
            body: payload,
          });
          assert.equal(response.status, 202);
          await processWebhookInbox();
        };
        await send("succeeded", "evt_refund_before_response");
        release();
        await worker;
        await send("pending", "evt_refund_old_pending");
        await send("succeeded", "evt_refund_before_response");
        const [payment] = await db
          .select()
          .from(paymentsTable)
          .where(eq(paymentsTable.orderId, order.id));
        const [refund] = await db
          .select()
          .from(refundsTable)
          .where(eq(refundsTable.orderId, order.id));
        const [op] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, `refund:${order.id}`));
        assert.equal(payment.status, "refunded");
        assert.equal(refund.status, "succeeded");
        assert.equal(op.state, "succeeded");
      } finally {
        release?.();
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "Connect provisioning survives a timeout without holding a database transaction",
    async () => {
      const profileId = randomUUID();
      await db.insert(profilesTable).values({
        id: profileId,
        clerkUserId: profileId,
        role: "restaurant",
        displayName: "Provisioning test fixture",
      });
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      try {
        assert.equal(
          (await api("/payout-account/onboard", profileId, "POST")).status,
          202,
        );
        assert.equal(
          (await api("/payout-account/onboard", profileId, "POST")).status,
          202,
        );
        const receipts = new Map();
        let calls = 0;
        const provider = async (id: string) => {
          assert.equal(id, profileId);
          await db.select().from(profilesTable).where(eq(profilesTable.id, id));
          calls++;
          if (!receipts.has(id)) receipts.set(id, "acct_provisioned_fixture");
          if (calls === 1)
            throw new Error("Provider created account but response was lost");
          return receipts.get(id);
        };
        await processPayoutProvisioning(provider);
        const [first] = await db
          .select()
          .from(payoutProvisioningTable)
          .where(eq(payoutProvisioningTable.profileId, profileId));
        assert.equal(first.state, "queued");
        assert.ok(first.firstAttemptAt);
        await db
          .update(payoutProvisioningTable)
          .set({ nextAttemptAt: new Date(0) })
          .where(eq(payoutProvisioningTable.profileId, profileId));
        await processPayoutProvisioning(provider);
        const [account] = await db
          .select()
          .from(connectedAccountsTable)
          .where(eq(connectedAccountsTable.profileId, profileId));
        assert.equal(account.providerAccountId, "acct_provisioned_fixture");
        assert.equal(account.ready, false);
        assert.equal(receipts.size, 1);
      } finally {
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "provisioning releases its lease after a provider rejects without an error object",
    async () => {
      for (const rejection of [null, undefined]) {
        const profileId = randomUUID();
        await db.insert(profilesTable).values({
          id: profileId, clerkUserId: profileId, role: "restaurant", displayName: "Provisioning retry fixture",
        });
        await db.insert(payoutProvisioningTable).values({ profileId });
        const savedJob = async () => (await db.select().from(payoutProvisioningTable)
          .where(eq(payoutProvisioningTable.profileId, profileId)))[0];
        try {
          assert.equal(await processPayoutProvisioning(async (id) => {
            assert.equal(id, profileId);
            throw rejection;
          }), true);
          const saved = await savedJob();
          assert.equal(saved.state, "queued");
          assert.equal(saved.attempts, 1);
          assert.equal(saved.leaseToken, null);
          assert.equal(saved.leaseExpiresAt, null);
          assert.equal(saved.errorCode, "PROVISIONING_UNCONFIRMED");
          assert.ok(saved.nextAttemptAt > await databaseNow());
          const accounts = () => db.select().from(connectedAccountsTable)
            .where(eq(connectedAccountsTable.profileId, profileId));
          assert.deepEqual(await accounts(), []);
          await db.update(payoutProvisioningTable).set({ nextAttemptAt: new Date(0) })
            .where(eq(payoutProvisioningTable.profileId, profileId));
          assert.equal(await processPayoutProvisioning(async (id) => {
            assert.equal(id, profileId);
            return `acct_retry_${profileId}`;
          }), true);
          assert.equal((await savedJob()).state, "succeeded");
          assert.equal((await savedJob()).attempts, 2);
          assert.equal((await accounts()).length, 1);
        } finally {
          await db.delete(payoutProvisioningTable).where(eq(payoutProvisioningTable.profileId, profileId));
          await db.delete(connectedAccountsTable).where(eq(connectedAccountsTable.profileId, profileId));
        }
      }
    },
  );
  await t.test(
    "aged provisioning jobs do not stop the batch before fresh partner work",
    async () => {
      const profiles = Array.from({ length: 5 }, () => randomUUID());
      const aged = profiles.slice(0, 4);
      const fresh = profiles[4];
      const past = new Date(0);
      await db.insert(profilesTable).values(profiles.map((id) => ({
        id, clerkUserId: id, role: "restaurant", displayName: "Provisioning batch fixture",
      })));
      await db.insert(payoutProvisioningTable).values([
        ...aged.map((profileId) => ({ profileId, attempts: 1, firstAttemptAt: past, createdAt: past, nextAttemptAt: past })),
        { profileId: fresh },
      ]);
      const attempted: string[] = [];
      try {
        for (let i = 0; i < 5; i++) {
          if (!(await processPayoutProvisioning(async (profileId) => {
            attempted.push(profileId);
            return `acct_${profileId}`;
          }))) break;
        }
        assert.deepEqual(attempted, [fresh]);
        const jobs = await db.select().from(payoutProvisioningTable).where(inArray(payoutProvisioningTable.profileId, profiles));
        const held = jobs.filter((job) => job.profileId !== fresh);
        assert.equal(held.length, 4);
        assert.ok(held.every((job) => job.state === "reconciliation" && job.attempts === 1 && job.errorCode === "IDEMPOTENCY_WINDOW_EXPIRED"));
        assert.equal(jobs.find((job) => job.profileId === fresh)?.state, "succeeded");
      } finally {
        await db.delete(payoutProvisioningTable).where(inArray(payoutProvisioningTable.profileId, profiles));
        await db.delete(connectedAccountsTable).where(inArray(connectedAccountsTable.profileId, profiles));
      }
    },
  );
  await t.test(
    "webhook recovery is restricted, audited and does not expose signed payloads",
    async () => {
      assert.equal(
        (await api("/admin/webhook-inbox", ids.customer)).status,
        403,
      );
      const events = await api("/admin/webhook-inbox", ids.admin);
      assert.equal(events.status, 200);
      assert.equal(JSON.stringify(events.data).includes("payload"), false);
      const held = events.data.find((e: any) => e.id === "evt_mismatch");
      assert.equal(held.state, "reconciliation");
      assert.equal(
        (
          await api(
            "/admin/webhook-inbox/evt_mismatch/retry",
            ids.customer,
            "POST",
            { reason: "Investigating provider amount mismatch" },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await api(
            "/admin/webhook-inbox/evt_mismatch/retry",
            ids.admin,
            "POST",
            { reason: "Investigating provider amount mismatch" },
          )
        ).status,
        202,
      );
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      await processWebhookInbox();
      process.env.PAYMENT_PROVIDER = "sandbox";
      delete process.env.STRIPE_SECRET_KEY;
      const [again] = await db
        .select()
        .from(webhookInboxTable)
        .where(eq(webhookInboxTable.id, "evt_mismatch"));
      assert.equal(again.state, "reconciliation");
      assert.equal(
        (await api("/admin/operational-health", ids.admin)).status,
        200,
      );
    },
  );
  await t.test(
    "distributed mutation limits apply atomically across concurrent requests",
    async () => {
      const actor = randomUUID();
      await db.insert(profilesTable).values({
        id: actor,
        clerkUserId: actor,
        role: "customer",
        displayName: "Rate-limit test fixture",
      });
      process.env.API_MUTATION_LIMIT_PER_MINUTE = "2";
      try {
        const responses = await Promise.all(
          Array.from({ length: 3 }, () =>
            api("/account/deletion-request", actor, "POST"),
          ),
        );
        assert.deepEqual(
          responses.map((r) => r.status).sort(),
          [202, 202, 429],
        );
      } finally {
        process.env.API_MUTATION_LIMIT_PER_MINUTE = "10000";
      }
    },
  );
  await t.test(
    "financial idempotency binds provider and resource identity without modifying the original request",
    async () => {
      const order = await create();
      const input = { id: `identity_${randomUUID()}`, orderId: order.id, kind: "checkout" as const, resourceId: randomUUID(), payload: { attempt: 1, amount: order.totalCents } };
      try {
        const first = await db.transaction(tx => enqueueFinancialOperation(tx, input));
        assert.equal((await db.transaction(tx => enqueueFinancialOperation(tx, { ...input, payload: { amount: order.totalCents, attempt: 1 } }))).id, first.id);
        await assert.rejects(() => db.transaction(tx => enqueueFinancialOperation(tx, { ...input, resourceId: randomUUID() })), /conflict/);
        const [original] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, input.id));
        assert.equal(original.resourceId, input.resourceId);
        assert.deepEqual(original.payload, input.payload);
        const foreign = { ...input, id: `foreign_${randomUUID()}` };
        await db.insert(financialOperationsTable).values({ ...foreign, provider: "sandbox" });
        await assert.rejects(() => db.transaction(tx => enqueueFinancialOperation(tx, foreign)), /conflict/);
        const [unchanged] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, foreign.id));
        assert.equal(unchanged.provider, "sandbox");
        assert.equal(unchanged.resourceId, foreign.resourceId);
      } finally {
        await db.update(financialOperationsTable).set({ state: "cancelled" }).where(eq(financialOperationsTable.orderId, order.id));
        await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated immutable queue identity fixture" });
      }
    },
  );
  await t.test(
    "unknown financial providers are held before execution and cannot be reconciled through Stripe",
    async () => {
      const order = await create();
      const id = `foreign_worker_${randomUUID()}`;
      await db.insert(financialOperationsTable).values({ id, orderId: order.id, kind: "checkout", resourceId: randomUUID(), provider: "sandbox", payload: { attempt: 1 }, createdAt: new Date(-86400000), nextAttemptAt: new Date(0) });
      try {
        let executions = 0, reads = 0;
        await processFinancialOperation(async () => { executions++; throw Error("Wrong provider must not execute"); });
        assert.equal(executions, 0);
        const [held] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id));
        assert.equal(held.state, "reconciliation");
        assert.equal(held.errorCode, "OPERATION_PROVIDER_MISMATCH");
        assert.equal(held.attempts, 0);
        assert.equal(held.firstAttemptAt, null);
        const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
        await assert.rejects(() => reconcileFinancialOperation(id, actor, async () => { reads++; return undefined; }), /provider/i);
        assert.equal(reads, 0);
        await assert.rejects(() => executeStripeOperation(held), /provider/i);
        assert.equal(held.provider, "sandbox");
      } finally {
        await db.update(financialOperationsTable).set({ state: "cancelled" }).where(eq(financialOperationsTable.id, id));
        await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated provider mismatch fixture" });
      }
    },
  );
  await t.test(
    "competing workers respect leases and stale owners cannot overwrite takeover results",
    async () => {
      const order = await create();
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test" })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      let release!: () => void;
      let began!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (began = r));
      try {
        const queued = await api(
          `/orders/${order.id}/checkout`,
          ids.customer,
          "POST",
        );
        const id = queued.data.operationId;
        let firstToken: string | null = null;
        const first = processFinancialOperation(async (job) => {
          firstToken = job.leaseToken;
          began();
          await gate;
          return { id: "cs_original_worker", status: "open" };
        });
        await started;
        let duplicateCalls = 0;
        assert.equal(
          await processFinancialOperation(async () => {
            duplicateCalls++;
            throw new Error("A current lease must not be taken");
          }),
          false,
        );
        assert.equal(duplicateCalls, 0);
        await db
          .update(financialOperationsTable)
          .set({ leaseExpiresAt: new Date(0), nextAttemptAt: new Date(0) })
          .where(eq(financialOperationsTable.id, id));
        await processFinancialOperation(async (job) => {
          assert.notEqual(job.leaseToken, firstToken);
          assert.equal(job.id, id);
          return { id: "cs_takeover_receipt", status: "open" };
        });
        release();
        await first;
        const [saved] = await db
          .select()
          .from(paymentsTable)
          .where(eq(paymentsTable.orderId, order.id));
        const [op] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.id, id));
        assert.equal(saved.checkoutSessionId, "cs_takeover_receipt");
        assert.equal(op.state, "succeeded");
        assert.equal(op.attempts, 2);
      } finally {
        release?.();
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "held orders cannot starve executable financial work",
    async () => {
      const order = await create();
      const [template] = await db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, order.id));
      const heldIds = Array.from({ length: 40 }, () => randomUUID());
      await db.insert(ordersTable).values(
        heldIds.map((id) => ({
          ...template,
          id,
          requestKey: null,
          requestHash: null,
          createdAt: new Date(0),
        })),
      );
      await db.insert(financialOperationsTable).values(
        heldIds.flatMap((id) => [
          {
            id: `held:${id}`,
            orderId: id,
            kind: "refund",
            resourceId: id,
            provider: "stripe_test",
            payload: {},
            state: "reconciliation",
            createdAt: new Date(0),
          },
          {
            id: `queued:${id}`,
            orderId: id,
            kind: "checkout",
            resourceId: id,
            provider: "stripe_test",
            payload: {},
            state: "queued",
            createdAt: new Date(0),
          },
        ]),
      );
      await db
        .update(paymentsTable)
        .set({ provider: "stripe_test" })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      try {
        const queued = await api(
          `/orders/${order.id}/checkout`,
          ids.customer,
          "POST",
        );
        let called = 0;
        await processFinancialOperation(async (job) => {
          called++;
          assert.equal(job.id, queued.data.operationId);
          return { id: "cs_fair_queue", status: "open" };
        });
        assert.equal(called, 1);
      } finally {
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test(
    "blocked financial orders cannot fill the candidate batch ahead of executable checkout",
    async (t) => {
      for (const blocker of ["active lease", "disabled attempted transfer"] as const) {
        await t.test(blocker, async () => {
          const order = await create();
          const [template] = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id));
          const blockedIds = Array.from({ length: 100 }, () => randomUUID());
          const oldest = new Date(1);
          const leaseExpiry = new Date(Date.now() + 60_000);
          const activeLease = blocker === "active lease";
          await db.insert(ordersTable).values(blockedIds.map((id) => ({
            ...template, id, requestKey: null, requestHash: null, createdAt: oldest,
          })));
          await db.insert(financialOperationsTable).values(blockedIds.flatMap((id) => [
            {
              id: `blocker:${id}`, orderId: id, resourceId: id,
              kind: activeLease ? "expire_checkout" : "transfer",
              state: activeLease ? "processing" : "queued",
              provider: "stripe_test", payload: {}, attempts: 1, firstAttemptAt: oldest, createdAt: oldest,
              leaseToken: activeLease ? randomUUID() : null,
              leaseExpiresAt: activeLease ? leaseExpiry : null,
              nextAttemptAt: activeLease ? leaseExpiry : oldest,
            },
            {
              id: `sibling:${id}`, orderId: id, resourceId: id,
              kind: "checkout", state: "queued", provider: "stripe_test", payload: {},
              createdAt: oldest, nextAttemptAt: oldest,
            },
          ]));
          await db.update(paymentsTable).set({ provider: "stripe_test" })
            .where(eq(paymentsTable.orderId, order.id));
          const payoutGate = process.env.ROCOEATS_TEST_PAYOUTS_ENABLED;
          process.env.ROCOEATS_TEST_PAYOUTS_ENABLED = "false";
          process.env.PAYMENT_PROVIDER = "stripe_test";
          process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
          process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
          try {
            const queued = await api(`/orders/${order.id}/checkout`, ids.customer, "POST");
            assert.equal(queued.status, 202);
            const executed: string[] = [];
            assert.equal(await processFinancialOperation(async (job) => {
              executed.push(job.id);
              return { id: `cs_unblocked_${order.id}`, status: "open" };
            }), true);
            assert.deepEqual(executed, [queued.data.operationId]);
            const [saved] = await db.select().from(financialOperationsTable)
              .where(eq(financialOperationsTable.id, queued.data.operationId));
            assert.equal(saved.state, "succeeded");
            const blocked = await db.select().from(financialOperationsTable)
              .where(inArray(financialOperationsTable.orderId, blockedIds));
            assert.equal(blocked.length, 200);
            assert.ok(blocked.every((job) => job.id.startsWith("blocker:")
              ? job.attempts === 1 && job.state === (activeLease ? "processing" : "queued")
              : job.attempts === 0 && job.state === "queued"));
          } finally {
            if (payoutGate === undefined) delete process.env.ROCOEATS_TEST_PAYOUTS_ENABLED;
            else process.env.ROCOEATS_TEST_PAYOUTS_ENABLED = payoutGate;
            process.env.PAYMENT_PROVIDER = "sandbox";
            delete process.env.STRIPE_SECRET_KEY;
            await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated candidate batch fixture" });
            await db.delete(financialOperationsTable).where(inArray(financialOperationsTable.orderId, [...blockedIds, order.id]));
            await db.delete(ordersTable).where(inArray(ordersTable.id, blockedIds));
          }
        });
      }
    },
  );
  await t.test(
    "transient webhook failures back off and dead-letter rather than spinning",
    async () => {
      const id = `evt_backoff_${randomUUID()}`;
      await db.insert(webhookInboxTable).values({
        id,
        eventType: "test.fixture",
        payload: {
          id,
          type: "test.fixture",
          livemode: false,
          data: { object: {} },
        },
      });
      let calls = 0;
      const failing = async () => {
        calls++;
        throw new Error("Transient processing failure");
      };
      await processWebhookInbox(failing);
      assert.equal(calls, 1);
      assert.equal(await processWebhookInbox(failing), false);
      await db
        .update(webhookInboxTable)
        .set({ attempts: 9, nextAttemptAt: new Date(0) })
        .where(eq(webhookInboxTable.id, id));
      await processWebhookInbox(failing);
      const [held] = await db
        .select()
        .from(webhookInboxTable)
        .where(eq(webhookInboxTable.id, id));
      assert.equal(held.state, "dead_letter");
      assert.equal(held.attempts, 10);
      await api(`/admin/webhook-inbox/${id}/retry`, ids.admin, "POST", {
        reason: "Processing dependency repaired; safe event replay",
      });
      await processWebhookInbox();
      const [recovered] = await db
        .select()
        .from(webhookInboxTable)
        .where(eq(webhookInboxTable.id, id));
      assert.equal(recovered.state, "processed");
    },
  );
  await t.test(
    "ledger writes are balanced, idempotent and protected by database constraints",
    async () => {
      const order = await create();
      const event = {
        id: `ledger_test:${order.id}`,
        orderId: order.id,
        kind: "test_fixture",
        lines: [
          { account: "platform_cash" as const, amountCents: 25 },
          { account: "customer_funds" as const, amountCents: -25 },
        ],
      };
      await db.transaction((tx) => postJournal(tx, event));
      await db.transaction((tx) => postJournal(tx, event));
      assert.equal(
        (
          await db
            .select()
            .from(ledgerTransactionsTable)
            .where(eq(ledgerTransactionsTable.id, event.id))
        ).length,
        1,
      );
      await assert.rejects(
        db.transaction((tx) =>
          postJournal(tx, {
            ...event,
            lines: [
              { account: "platform_cash", amountCents: 26 },
              { account: "customer_funds", amountCents: -26 },
            ],
          }),
        ),
      );
      await assert.rejects(
        db
          .update(ledgerTransactionsTable)
          .set({ kind: "tampered" })
          .where(eq(ledgerTransactionsTable.id, event.id)),
      );
      await assert.rejects(
        db
          .delete(ledgerLinesTable)
          .where(eq(ledgerLinesTable.transactionId, event.id)),
      );
      await assert.rejects(
        db.transaction((tx) =>
          tx
            .insert(ledgerLinesTable)
            .values(
              event.lines.map((line) => ({ ...line, transactionId: event.id })),
            ),
        ),
      );
      await assert.rejects(
        db.transaction(async (tx) => {
          const id = `unbalanced:${order.id}`;
          await tx.insert(ledgerTransactionsTable).values({
            id,
            orderId: order.id,
            kind: "invalid_fixture",
            fingerprint: "invalid_fixture",
          });
          await tx.insert(ledgerLinesTable).values([
            { transactionId: id, account: "platform_cash", amountCents: 10 },
            { transactionId: id, account: "customer_funds", amountCents: -9 },
          ]);
        }),
      );
      const bad = await db
        .select({
          id: ledgerLinesTable.transactionId,
          balance: sql<string>`sum(${ledgerLinesTable.amountCents})`,
        })
        .from(ledgerLinesTable)
        .groupBy(ledgerLinesTable.transactionId)
        .having(sql`sum(${ledgerLinesTable.amountCents})<>0`);
      assert.equal(bad.length, 0);
    },
  );

  await t.test(
    "ledger reports enforce roles, exact totals, scoped dates and stable journal pagination",
    async () => {
      assert.equal((await api("/admin/ledger", null)).status, 401);
      for (const role of [ids.customer, ids.restaurant, ids.driver])
        assert.equal((await api("/admin/ledger", role)).status, 403);
      assert.equal(
        (await api("/admin/ledger?cursor=invalid", ids.admin)).status,
        400,
      );
      assert.equal(
        (
          await api(
            "/admin/ledger?from=2030-01-01T00:00:00Z&to=2020-01-01T00:00:00Z",
            ids.admin,
          )
        ).status,
        400,
      );
      const order = await create();
      await db.transaction(async (tx) => {
        for (let i = 0; i < 3; i++)
          await postJournal(tx, {
            id: `report:${order.id}:${i}`,
            orderId: order.id,
            kind: "test_fixture",
            lines: [
              { account: "platform_cash", amountCents: 100 + i },
              { account: "customer_funds", amountCents: -100 - i },
            ],
          });
      });
      const first = await api(
        `/admin/ledger?orderId=${order.id}&limit=1`,
        ids.admin,
      );
      assert.equal(first.status, 200, JSON.stringify(first.data));
      assert.equal(first.data.balanced, true);
      assert.equal(
        first.data.balances.find(
          (b: { account: string }) => b.account === "platform_cash",
        ).balanceCents,
        "303",
      );
      const seen = [first.data.journals[0].id];
      let cursor = first.data.nextCursor;
      while (cursor) {
        const page = await api(
          `/admin/ledger?orderId=${order.id}&limit=1&cursor=${encodeURIComponent(cursor)}`,
          ids.admin,
        );
        assert.equal(page.status, 200, JSON.stringify(page.data));
        seen.push(...page.data.journals.map((j: { id: string }) => j.id));
        cursor = page.data.nextCursor;
      }
      assert.equal(seen.length, 3);
      assert.equal(new Set(seen).size, 3);
      const none = await api(
        `/admin/ledger?orderId=${order.id}&to=2000-01-01T00:00:00Z`,
        ids.admin,
      );
      assert.equal(none.data.journals.length, 0);
      assert.equal(none.data.balances.length, 0);
    },
  );
  await t.test(
    "historical paid orders without a verified baseline cannot execute financial writes",
    async () => {
      const order = await create();
      await db
        .update(paymentsTable)
        .set({
          provider: "stripe_test",
          status: "succeeded",
          providerPaymentId: `pi_legacy_${order.id}`,
        })
        .where(eq(paymentsTable.orderId, order.id));
      process.env.PAYMENT_PROVIDER = "stripe_test";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
      process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
      try {
        const canceled = await api(
          `/orders/${order.id}/cancel`,
          ids.customer,
          "POST",
          { reason: "Legacy verified baseline is required" },
        );
        assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
        let calls = 0;
        await processFinancialOperation(async () => {
          calls++;
          throw new Error("Unverified baseline must block financial execution");
        });
        assert.equal(calls, 0);
        const [op] = await db
          .select()
          .from(financialOperationsTable)
          .where(eq(financialOperationsTable.orderId, order.id));
        assert.equal(op.state, "reconciliation");
        assert.equal(op.errorCode, "LEDGER_BASELINE_MISSING");
        const report = await api(
          `/admin/ledger?orderId=${order.id}`,
          ids.admin,
        );
        assert.equal(report.data.missingPaymentBaselines, "1");
      } finally {
        process.env.PAYMENT_PROVIDER = "sandbox";
        delete process.env.STRIPE_SECRET_KEY;
      }
    },
  );
  await t.test('token refresh preserves enrollment identity and cannot create, transfer or resurrect another registration',async()=>{
    const created=await api('/notification-devices',ids.customer,'POST',{platform:'android',appId:'com.rocoeats.app.staging',token:'old_refresh_token_fixture'});
    const id=created.data.deviceId,path='/notification-devices/'+id;
    const body={platform:'android',appId:'com.rocoeats.app.staging',token:'new_refresh_token_fixture'};
    assert.equal((await api(path,ids.other,'PUT',body)).status,404);
    assert.equal((await api(path,ids.customer,'PUT',{...body,appId:'com.rocoeats.driver.staging'})).status,409);
    assert.equal((await api(path,ids.customer,'PUT',{...body,token:'bad'})).status,400);
    const updated=await api(path,ids.customer,'PUT',body);assert.equal(updated.status,200);assert.equal(updated.data.deviceId,id);
    assert.equal((await api('/notification-devices',ids.customer,'POST',body)).data.deviceId,id,'Refresh must reuse the canonical device');
    const conflict=await api('/notification-devices',ids.other,'POST',{...body,token:'conflicting_refresh_fixture'});
    assert.equal((await api(path,ids.customer,'PUT',{...body,token:'conflicting_refresh_fixture'})).status,409);
    await api('/notification-devices',ids.customer,'DELETE',{deviceId:id});
    assert.equal((await api(path,ids.customer,'PUT',body)).status,404,'Late token refresh cannot undo opt-out');
    await api('/notification-devices',ids.other,'DELETE',{deviceId:conflict.data.deviceId});
  });
  await t.test('old invalid-token acknowledgement cannot delete a rotated registration and retries only within attempt policy',async()=>{
    for(const attempts of [0,4]){
    const owner=randomUUID();await db.insert(profilesTable).values({id:owner,clerkUserId:owner,role:'customer',displayName:'Synthetic token rotation'});
    const [device]=await db.insert(notificationDevicesTable).values({profileId:owner,platform:'android',appId:'com.rocoeats.app.staging',token:'old_inflight_rotation_fixture_'+attempts}).returning();
    const [notice]=await db.insert(notificationsTable).values({profileId:owner,eventKey:randomUUID(),title:'Token rotation fixture',body:'Synthetic local fixture'}).returning();
    const [task]=await db.insert(pushDeliveriesTable).values({notificationId:notice.id,deviceId:device.id,attempts}).returning();
    let began!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>began=resolve),pending=new Promise<void>(resolve=>release=resolve);
    const send=processPushDelivery(async()=>{began();await pending;throw Object.assign(new Error('Synthetic old token rejected'),{code:'messaging/registration-token-not-registered'});},{android:true,ios:false,deliveryEnabled:true,testMode:true});
    await started;
    try{assert.equal((await api('/notification-devices/'+device.id,owner,'PUT',{platform:'android',appId:'com.rocoeats.app.staging',token:'new_inflight_rotation_fixture_'+attempts})).status,200);}finally{release();}
    await send;
    const [saved]=await db.select().from(notificationDevicesTable).where(eq(notificationDevicesTable.id,device.id));assert.equal(saved.token,'new_inflight_rotation_fixture_'+attempts);
    const [receipt]=await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id,task.id));assert.equal(receipt.state,attempts===4?'failed':'pending');assert.equal(receipt.errorCode,'DEVICE_TOKEN_REFRESHED');assert.equal(receipt.attempts,attempts+1);
    await db.delete(notificationDevicesTable).where(eq(notificationDevicesTable.id,device.id));
    }
  });
  await t.test("pending push is suppressed for inactive accounts while keeping the inbox and enrollment", async () => {
    const account = randomUUID();
    await db.insert(profilesTable).values({
      id: account, clerkUserId: account, role: "customer", displayName: "Suspended push fixture",
    });
    const [device] = await db.insert(notificationDevicesTable).values({
      profileId: account, platform: "android", token: "suspended_account_push_fixture",
    }).returning();
    const [notice] = await db.insert(notificationsTable).values({
      profileId: account, eventKey: randomUUID(), title: "Existing inbox item", body: "Local fixture",
    }).returning();
    const [delivery] = await db.insert(pushDeliveriesTable).values({
      notificationId: notice.id, deviceId: device.id, nextAttemptAt: new Date(0),
    }).returning();
    await db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, account));

    let sends = 0;
    assert.equal(await processPushDelivery(async () => { sends++; }, {
      android: true, ios: false, deliveryEnabled: true, testMode: true,
    }), true);
    assert.equal(sends, 0);
    const [outcome] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, delivery.id));
    assert.equal(outcome.state, "unregistered");
    assert.equal(outcome.acceptedAt, null);
    const [saved] = await db.select().from(notificationsTable).where(eq(notificationsTable.id, notice.id));
    assert.equal(saved.title, notice.title);
    assert.equal(saved.readAt, null);
    const [enrollment] = await db.select().from(notificationDevicesTable).where(eq(notificationDevicesTable.id, device.id));
    assert.equal(enrollment.profileId, account);
    await db.delete(notificationDevicesTable).where(eq(notificationDevicesTable.id, device.id));
  });
  await t.test('push credentials do not authorize sends; disabled delivery preserves attempts and late acknowledged outcomes', async()=>{
    const previousKey=process.env.FIREBASE_SERVICE_ACCOUNT_JSON,previousGate=process.env.ROCOEATS_PUSH_DELIVERY_ENABLED;
    const previousStaging = process.env.ROCOEATS_PRIVATE_STAGING;
    const previousTarget = process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID;
    const previousTesters = process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS;
    const [device]=await db.insert(notificationDevicesTable).values({profileId:ids.customer,platform:'android',appId:'com.rocoeats.app.staging',token:'synthetic_push_gate_fixture'}).returning();
    const [notice]=await db.insert(notificationsTable).values({profileId:ids.customer,eventKey:randomUUID(),title:'Push gate fixture',body:'Synthetic local evidence only'}).returning();
    const [delivery]=await db.insert(pushDeliveriesTable).values({notificationId:notice.id,deviceId:device.id}).returning();
    let sends=0;
    try {
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON='{"synthetic":true}';delete process.env.ROCOEATS_PUSH_DELIVERY_ENABLED;
      assert.equal(pushConfiguration().android,false);assert.equal(pushConfiguration().androidCredentialStatus,'invalid');
      const invalidHealth=await api('/notification-devices/config',ids.customer);
      assert.equal(invalidHealth.data.android,false);assert.equal(invalidHealth.data.androidCredentialStatus,'invalid');
      assert.equal(JSON.stringify(invalidHealth.data).includes('synthetic'),false,'No credential fragments in diagnostics');
      process.env.ROCOEATS_PUSH_DELIVERY_ENABLED='true';
      assert.equal(await processPushDelivery(async()=>{sends++;}),false,'Invalid local credentials cannot claim a delivery even with the send gate enabled');
      delete process.env.ROCOEATS_PUSH_DELIVERY_ENABLED;
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON=JSON.stringify({type:'service_account',project_id:'rocoeats-test',client_email:'sender@rocoeats-test.iam.gserviceaccount.com',private_key:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'})});
      assert.equal(pushConfiguration().android,true);assert.equal(pushConfiguration().deliveryEnabled,false);
      for(const flag of [undefined,'false','TRUE','1',' true ']){
        if(flag===undefined)delete process.env.ROCOEATS_PUSH_DELIVERY_ENABLED;else process.env.ROCOEATS_PUSH_DELIVERY_ENABLED=flag;
        assert.equal(await processPushDelivery(async()=>{sends++;}),false);
      }
      const paused=await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id,delivery.id));
      assert.equal(sends,0);assert.equal(paused[0].state,'pending');assert.equal(paused[0].attempts,0);assert.equal(paused[0].leaseToken,null);
      const [otherNotice] = await db.insert(notificationsTable).values({
        profileId: ids.customer, eventKey: randomUUID(), title: "Unrelated queued notice", body: "Synthetic local fixture",
      }).returning();
      const [otherDelivery] = await db.insert(pushDeliveriesTable).values({
        notificationId: otherNotice.id, deviceId: device.id, nextAttemptAt: new Date(0),
      }).returning();
      process.env.ROCOEATS_PRIVATE_STAGING = "true";
      process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = ids.admin;
      process.env.ROCOEATS_PUSH_DELIVERY_ENABLED='true';
      for (const target of [undefined, "all", randomUUID()]) {
        if (target === undefined) delete process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID;
        else process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID = target;
        assert.equal(await processPushDelivery(async () => { sends++; }), false);
      }
      process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID = delivery.id;
      assert.equal(await processPushDelivery(async (_platform, _token, notificationId) => {
        assert.equal(notificationId, notice.id);
        sends++;
        process.env.ROCOEATS_PUSH_DELIVERY_ENABLED = "false";
      }), true);
      const completed=await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id,delivery.id));
      assert.equal(sends,1);assert.equal(completed[0].state,'provider_accepted','Disabling must retain an in-flight simulated provider acknowledgement');
      const [unrelated] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, otherDelivery.id));
      assert.equal(unrelated.attempts, 0);
      assert.equal(unrelated.state, "pending");
      assert.equal(await processPushDelivery(async()=>{sends++;}),false);assert.equal(sends,1);

      process.env.ROCOEATS_PUSH_DELIVERY_ENABLED = "true";
      process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID = otherDelivery.id;
      assert.equal(await processPushDelivery(async () => {
        sends++;
        throw new Error("Synthetic provider acknowledgement lost");
      }), true);
      const [unconfirmed] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, otherDelivery.id));
      assert.equal(unconfirmed.state, "failed");
      assert.equal(unconfirmed.attempts, 1);
      assert.equal(unconfirmed.errorCode, "PROVIDER_ACKNOWLEDGEMENT_UNCONFIRMED");
      const retryPath = `/admin/push-deliveries/${otherDelivery.id}/retry`;
      assert.equal((await api(retryPath, ids.admin, "POST", { reason: "Review unconfirmed test receipt" })).status, 409);
      assert.deepEqual((await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, otherDelivery.id)))[0], unconfirmed);
      await db.update(pushDeliveriesTable).set({ nextAttemptAt: new Date(0) }).where(eq(pushDeliveriesTable.id, otherDelivery.id));
      assert.equal(await processPushDelivery(async () => { sends++; }), false);

      for (const staleState of ["processing", "pending"] as const) {
        await db.update(pushDeliveriesTable).set({
          state: staleState, leaseToken: staleState === "processing" ? randomUUID() : null,
          leaseExpiresAt: staleState === "processing" ? new Date(0) : null,
        }).where(eq(pushDeliveriesTable.id, otherDelivery.id));
        assert.equal(await processPushDelivery(async () => { sends++; }), true);
        const [recovered] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, otherDelivery.id));
        assert.equal(recovered.state, "failed");
        assert.equal(recovered.attempts, 1);
        assert.equal(recovered.leaseToken, null);
      }
      assert.equal(sends, 2, "Crash recovery and unconfirmed receipts must not trigger a second scoped attempt");
      process.env.ROCOEATS_PUSH_DELIVERY_ENABLED = "false";
      assert.equal((await api(retryPath, ids.admin, "POST", { reason: "Audit separately approved retry" })).status, 202);
      assert.equal(await processPushDelivery(async () => { sends++; }), false);
      if (previousStaging === undefined) delete process.env.ROCOEATS_PRIVATE_STAGING;
      else process.env.ROCOEATS_PRIVATE_STAGING = previousStaging;
      const health=await api('/notification-devices/config',ids.customer);assert.equal(health.data.deliveryEnabled,false);assert.equal(health.data.android,true);
      assert.equal(JSON.stringify(health.data).includes(delivery.id), false);
      await db.delete(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, otherDelivery.id));
    } finally {
      if(previousKey===undefined)delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;else process.env.FIREBASE_SERVICE_ACCOUNT_JSON=previousKey;
      if(previousGate===undefined)delete process.env.ROCOEATS_PUSH_DELIVERY_ENABLED;else process.env.ROCOEATS_PUSH_DELIVERY_ENABLED=previousGate;
      if (previousStaging === undefined) delete process.env.ROCOEATS_PRIVATE_STAGING;
      else process.env.ROCOEATS_PRIVATE_STAGING = previousStaging;
      if (previousTarget === undefined) delete process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID;
      else process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID = previousTarget;
      if (previousTesters === undefined) delete process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS;
      else process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = previousTesters;
      await db.delete(notificationDevicesTable).where(eq(notificationDevicesTable.id,device.id));
    }
  });
  await t.test('customer and driver app push deliveries retain distinct APNs topic identity', async () => {
    const customer = await api('/notification-devices', ids.customer, 'POST', { platform: 'ios', token: 'c'.repeat(64), appId: 'com.rocoeats.app' });
    const driver = await api('/notification-devices', ids.customer, 'POST', { platform: 'ios', token: 'd'.repeat(64), appId: 'com.rocoeats.driver.staging' });
    assert.equal(customer.status, 201); assert.equal(driver.status, 201);
    assert.equal((await api('/notification-devices', ids.customer, 'POST', { platform: 'ios', token: 'e'.repeat(64), appId: 'untrusted.topic' })).status, 400);
    const [notice] = await db.insert(notificationsTable).values({ profileId: ids.customer, eventKey: randomUUID(), title: 'Native app routing fixture', body: 'Synthetic notification only' }).returning();
    await db.insert(pushDeliveriesTable).values([{ notificationId: notice.id, deviceId: customer.data.deviceId }, { notificationId: notice.id, deviceId: driver.data.deviceId }]);
    const seen: string[] = [];
    const send = async (_platform: string, _token: string, id: string, appId?: string) => { assert.equal(id, notice.id); seen.push(appId!); };
    assert.equal(await processPushDelivery(send, { android: false, ios: true, deliveryEnabled: true, testMode: true }), true);
    assert.equal(await processPushDelivery(send, { android: false, ios: true, deliveryEnabled: true, testMode: true }), true);
    assert.deepEqual(seen.sort(), ['com.rocoeats.app', 'com.rocoeats.driver.staging']);
    await api('/notification-devices', ids.customer, 'DELETE', { deviceId: customer.data.deviceId });
    await api('/notification-devices', ids.customer, 'DELETE', { deviceId: driver.data.deviceId });
  });
  await t.test(
    "push fan-out retains individual receipts and retries only unsuccessful devices",
    async () => {
      // Existing order fixtures have not enrolled for delivery in this test window.
      await db
        .update(notificationsTable)
        .set({ pushNextAttemptAt: new Date(Date.now() + 86400000) })
        .where(eq(notificationsTable.pushState, "pending"));
      const owner = randomUUID();
      await db.insert(profilesTable).values({
        id: owner,
        clerkUserId: owner,
        role: "customer",
        displayName: "Push test fixture",
      });
      const [notification] = await db
        .insert(notificationsTable)
        .values({
          profileId: owner,
          eventKey: randomUUID(),
          title: "Test notification",
          body: "Test fixture",
        })
        .returning();
      for (const token of [
        "push_good_fixture_token",
        "push_retry_fixture_token",
      ])
        await db
          .insert(notificationDevicesTable)
          .values({ profileId: owner, platform: "android", token });
      assert.equal(await fanOutPushNotifications(), 1);
      assert.equal(await fanOutPushNotifications(), 0);
      const counts = new Map<string, number>();
      const send = async (_platform: string, token: string) => {
        counts.set(token, (counts.get(token) ?? 0) + 1);
        if (token.includes("retry"))
          throw new Error("Provider temporarily unavailable");
      };
      while (
        await processPushDelivery(send, {
          android: true,
          ios: false,
          deliveryEnabled: true, testMode: true,
        })
      ) {}
      assert.equal(counts.get("push_good_fixture_token"), 1);
      assert.equal(counts.get("push_retry_fixture_token"), 1);
      const [queued] = await db
        .select()
        .from(notificationsTable)
        .where(eq(notificationsTable.id, notification.id));
      assert.equal(queued.pushState, "queued");
      const tasks = await db
        .select()
        .from(pushDeliveriesTable)
        .where(eq(pushDeliveriesTable.notificationId, notification.id));
      assert.equal(tasks.length, 2);
      const pending = tasks.find((task) => task.state === "pending")!;
      assert.equal(pending.attempts, 1);
      await db
        .update(pushDeliveriesTable)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(pushDeliveriesTable.id, pending.id));
      await processPushDelivery(
        async (_platform, token) => {
          counts.set(token, (counts.get(token) ?? 0) + 1);
        },
        { android: true, ios: false, deliveryEnabled: true, testMode: true },
      );
      assert.equal(counts.get("push_good_fixture_token"), 1);
      assert.equal(counts.get("push_retry_fixture_token"), 2);
      const [accepted] = await db
        .select()
        .from(notificationsTable)
        .where(eq(notificationsTable.id, notification.id));
      assert.equal(accepted.pushState, "provider_accepted");
    },
  );
  await t.test(
    "push lease takeover fences stale results and invalid tokens stop retrying",
    async () => {
      const owner = randomUUID();
      await db.insert(profilesTable).values({
        id: owner,
        clerkUserId: owner,
        role: "customer",
        displayName: "Push lease fixture",
      });
      const [notification] = await db
        .insert(notificationsTable)
        .values({
          profileId: owner,
          eventKey: randomUUID(),
          title: "Test notification",
          body: "Test fixture",
        })
        .returning();
      const [device] = await db
        .insert(notificationDevicesTable)
        .values({
          profileId: owner,
          platform: "android",
          token: "push_lease_fixture_token",
        })
        .returning();
      await fanOutPushNotifications();
      let release!: () => void, began!: () => void;
      const gate = new Promise<void>((r) => (release = r)),
        started = new Promise<void>((r) => (began = r));
      const config = { android: true, ios: false, deliveryEnabled: true, testMode: true as const };
      const first = processPushDelivery(async () => {
        began();
        await gate;
      }, config);
      await started;
      try {
        assert.equal(
          await processPushDelivery(async () => {
            throw new Error("Current lease cannot be claimed");
          }, config),
          false,
        );
        const [task] = await db
          .select()
          .from(pushDeliveriesTable)
          .where(eq(pushDeliveriesTable.notificationId, notification.id));
        await db
          .update(pushDeliveriesTable)
          .set({ leaseExpiresAt: new Date(0) })
          .where(eq(pushDeliveriesTable.id, task.id));
        await processPushDelivery(async () => {
          throw Object.assign(new Error("Invalid token fixture"), {
            code: "messaging/registration-token-not-registered",
          });
        }, config);
        release();
        await first;
        const [saved] = await db
          .select()
          .from(pushDeliveriesTable)
          .where(eq(pushDeliveriesTable.id, task.id));
        assert.equal(saved.state, "invalid_token");
        assert.equal(saved.acceptedAt, null);
        assert.equal(saved.attempts, 2);
        assert.equal(
          (
            await db
              .select()
              .from(notificationDevicesTable)
              .where(eq(notificationDevicesTable.id, device.id))
          ).length,
          0,
        );
        assert.equal(
          await processPushDelivery(async () => {
            throw new Error("Permanent failure cannot resend");
          }, config),
          false,
        );
      } finally {
        release?.();
        await first;
      }
    },
  );
  await t.test(
    "missing push configuration does not consume attempts or block configured devices",
    async () => {
      const owners = [randomUUID(), randomUUID()];
      for (const owner of owners)
        await db.insert(profilesTable).values({
          id: owner,
          clerkUserId: owner,
          role: "customer",
          displayName: "Push configuration fixture",
        });
      const notices = [];
      for (const owner of owners) {
        const [n] = await db
          .insert(notificationsTable)
          .values({
            profileId: owner,
            eventKey: randomUUID(),
            title: "Test notification",
            body: "Test fixture",
          })
          .returning();
        notices.push(n);
      }
      const [ios] = await db
        .insert(notificationDevicesTable)
        .values({
          profileId: owners[0],
          platform: "ios",
          token: "a".repeat(64),
        })
        .returning();
      await db.insert(notificationDevicesTable).values({
        profileId: owners[1],
        platform: "android",
        token: "push_configured_fixture_token",
      });
      await fanOutPushNotifications();
      let called = 0;
      assert.equal(
        await processPushDelivery(
          async () => {
            called++;
          },
          { android: false, ios: false, deliveryEnabled: true, testMode: true },
        ),
        false,
      );
      assert.equal(called, 0);
      assert.equal(
        await processPushDelivery(
          async (platform) => {
            called++;
            assert.equal(platform, "android");
          },
          { android: true, ios: false, deliveryEnabled: true, testMode: true },
        ),
        true,
      );
      assert.equal(called, 1);
      const [waiting] = await db
        .select()
        .from(pushDeliveriesTable)
        .where(eq(pushDeliveriesTable.notificationId, notices[0].id));
      assert.equal(waiting.attempts, 0);
      assert.equal(waiting.state, "pending");
      await db
        .update(notificationDevicesTable)
        .set({ profileId: owners[1] })
        .where(eq(notificationDevicesTable.id, ios.id));
      await processPushDelivery(
        async () => {
          throw new Error(
            "Reassigned device must not receive old account notification",
          );
        },
        { android: true, ios: false, deliveryEnabled: true, testMode: true },
      );
      const [removed] = await db
        .select()
        .from(pushDeliveriesTable)
        .where(eq(pushDeliveriesTable.id, waiting.id));
      assert.equal(removed.state, "unregistered");
    },
  );
  await t.test(
    "exhausted push retries require an audited admin recovery without exposing device tokens",
    async () => {
      const owner = randomUUID();
      await db.insert(profilesTable).values({
        id: owner,
        clerkUserId: owner,
        role: "customer",
        displayName: "Push exhaustion fixture",
      });
      const [notification] = await db
        .insert(notificationsTable)
        .values({
          profileId: owner,
          eventKey: randomUUID(),
          title: "Test notification",
          body: "Test fixture",
        })
        .returning();
      const token = "push_exhaustion_fixture_secret";
      await db
        .insert(notificationDevicesTable)
        .values({ profileId: owner, platform: "android", token });
      await fanOutPushNotifications();
      const [task] = await db
        .select()
        .from(pushDeliveriesTable)
        .where(eq(pushDeliveriesTable.notificationId, notification.id));
      await db
        .update(pushDeliveriesTable)
        .set({ attempts: 4 })
        .where(eq(pushDeliveriesTable.id, task.id));
      await processPushDelivery(
        async () => {
          throw new Error("Provider unavailable fixture");
        },
        { android: true, ios: false, deliveryEnabled: true, testMode: true },
      );
      const listing = await api(
        "/admin/push-deliveries?state=failed",
        ids.admin,
      );
      assert.equal(listing.status, 200);
      assert.equal(
        listing.data.find((row: { id: string }) => row.id === task.id).attempts,
        5,
      );
      assert.ok(!JSON.stringify(listing.data).includes(token));
      const path = `/admin/push-deliveries/${task.id}/retry`;
      assert.equal(
        (await api("/admin/push-deliveries", ids.driver)).status,
        403,
      );
      assert.equal(
        (
          await api(path, ids.customer, "POST", {
            reason: "Retry repaired provider connection",
          })
        ).status,
        403,
      );
      assert.equal(
        (await api(path, ids.admin, "POST", { reason: "short" })).status,
        400,
      );
      assert.equal(
        (
          await api(path, ids.admin, "POST", {
            reason: "Retry repaired provider connection",
          })
        ).status,
        202,
      );
      await processPushDelivery(async () => {}, {
        android: true,
        ios: false,
        deliveryEnabled: true, testMode: true,
      });
      const [saved] = await db
        .select()
        .from(pushDeliveriesTable)
        .where(eq(pushDeliveriesTable.id, task.id));
      assert.equal(saved.state, "provider_accepted");
      assert.equal(saved.attempts, 1);
      assert.equal(
        (
          await api(path, ids.admin, "POST", {
            reason: "Must not repeat accepted delivery",
          })
        ).status,
        409,
      );
      const audit = await db.execute(
        sql`select action,details from audit_logs where resource_id=${task.id}`,
      );
      assert.equal(audit.rows.length, 1);
      assert.equal(audit.rows[0].action, "push.retry_requested");
    },
  );
  await t.test(
    "expired fifth push claim becomes an actionable failure without a sixth send and fences late acknowledgements",
    async () => {
      const owner = randomUUID();
      await db.insert(profilesTable).values({ id: owner, clerkUserId: owner, role: "customer", displayName: "Final push lease fixture" });
      const [notice] = await db.insert(notificationsTable).values({ profileId: owner, eventKey: randomUUID(), title: "Final claim fixture", body: "Nonprivate local fixture" }).returning();
      await db.insert(notificationDevicesTable).values({ profileId: owner, platform: "android", token: "final_push_claim_fixture_only" });
      await fanOutPushNotifications();
      const [task] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.notificationId, notice.id));
      await db.update(pushDeliveriesTable).set({ attempts: 4 }).where(eq(pushDeliveriesTable.id, task.id));
      const config = { android: true, ios: false, deliveryEnabled: true, testMode: true as const };
      let release!: () => void, began!: () => void;
      const gate = new Promise<void>(resolve => release = resolve), started = new Promise<void>(resolve => began = resolve);
      let sends = 0;
      const original = processPushDelivery(async () => { sends++; began(); await gate; }, config);
      await started;
      try {
        const [claimed] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, task.id));
        assert.equal(claimed.attempts, 5);
        assert.equal(await processPushDelivery(async () => { throw Error("Active final claim must not be touched"); }, config), false);
        await db.update(pushDeliveriesTable).set({ leaseExpiresAt: new Date(0) }).where(eq(pushDeliveriesTable.id, task.id));
        // Recovery must also work with provider configuration unavailable AND delivery disabled.
        assert.equal(await processPushDelivery(async () => { sends++; }, { android: false, ios: false, deliveryEnabled: false, testMode: true }), true);
        let [saved] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, task.id));
        assert.equal(saved.state, "failed");
        assert.equal(saved.attempts, 5);
        assert.equal(saved.leaseToken, null);
        assert.equal(saved.acceptedAt, null);
        assert.equal(saved.errorCode, "PROVIDER_ACKNOWLEDGEMENT_UNCONFIRMED");
        const [summary] = await db.select().from(notificationsTable).where(eq(notificationsTable.id, notice.id));
        assert.equal(summary.pushState, "failed");
        release(); await original;
        [saved] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, task.id));
        assert.equal(saved.state, "failed", "Late original worker cannot overwrite the recovered state");
        assert.equal(sends, 1);
        assert.equal(await processPushDelivery(async () => { sends++; }, config), false);
        const path = `/admin/push-deliveries/${task.id}/retry`;
        assert.equal((await api(path, ids.customer, "POST", { reason: "Review unknown acknowledgement before retry" })).status, 403);
        assert.equal((await api(path, ids.admin, "POST", { reason: "Reviewed unknown outcome; retry test notification" })).status, 202);
        assert.equal(await processPushDelivery(async () => { sends++; }, config), true);
        [saved] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, task.id));
        assert.equal(saved.state, "provider_accepted");
        assert.equal(saved.attempts, 1);
        assert.equal(sends, 2);
      } finally {
        release(); await original;
      }
    },
  );
  await t.test('stale queued push never sends after provider activation and preserves the in-app history', async () => {
    await db.update(pushDeliveriesTable).set({nextAttemptAt:new Date(Date.now()+86400000)}).where(eq(pushDeliveriesTable.state,'pending'));
    await db.update(notificationsTable).set({pushNextAttemptAt:new Date(Date.now()+86400000)}).where(eq(notificationsTable.pushState,'pending'));
    const owner=randomUUID();
    await db.insert(profilesTable).values({id:owner,clerkUserId:owner,role:'customer',displayName:'Stale push fixture'});
    const [notice]=await db.insert(notificationsTable).values({profileId:owner,eventKey:randomUUID(),title:'Historical notice',body:'Preserve this inbox entry',createdAt:new Date(Date.now()-600000)}).returning();
    await db.insert(notificationDevicesTable).values({profileId:owner,platform:'android',token:'stale_push_fixture_token_only'});
    await fanOutPushNotifications();let sends=0;
    assert.equal(await processPushDelivery(async()=>{sends++;},{android:true,ios:false,deliveryEnabled:true,testMode:true}),true);
    assert.equal(sends,0,'Configuring a provider must not release historical alerts as fresh messages');
    const [delivery]=await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.notificationId,notice.id));
    assert.equal(delivery.state,'failed');assert.equal(delivery.errorCode,'NOTIFICATION_EXPIRED');assert.equal(delivery.acceptedAt,null);
    assert.equal((await api(`/admin/push-deliveries/${delivery.id}/retry`,ids.admin,'POST',{reason:'Reviewed the stale alert before retry'})).status,409);
    const [inbox]=await db.select().from(notificationsTable).where(eq(notificationsTable.id,notice.id));
    assert.equal(inbox.body,notice.body);assert.equal(inbox.readAt,null);assert.equal(inbox.createdAt.getTime(),notice.createdAt.getTime());
  });
  await t.test("recovery retries require current administrator access before changing queues", async () => {
    const reviewer = randomUUID();
    const eventId = `evt_retry_authority_${randomUUID()}`;
    await db.insert(profilesTable).values({ id: reviewer, clerkUserId: reviewer, role: "admin", displayName: "Recovery authority fixture" });
    await db.insert(webhookInboxTable).values({
      id: eventId, eventType: "retry.authority.fixture", state: "dead_letter", attempts: 10,
      payload: { id: eventId, type: "retry.authority.fixture", livemode: false, data: { object: {} } },
    });
    const [notice] = await db.insert(notificationsTable).values({
      profileId: ids.customer, eventKey: randomUUID(), title: "Recovery authority fixture", body: "Local fixture only", pushState: "failed",
    }).returning();
    const [device] = await db.insert(notificationDevicesTable).values({
      profileId: ids.customer, platform: "android", token: `retry_authority_fixture_${reviewer}`,
    }).returning();
    const [delivery] = await db.insert(pushDeliveriesTable).values({
      notificationId: notice.id, deviceId: device.id, state: "failed", attempts: 5,
    }).returning();
    const reason = { reason: "Reviewed the local recovery fixture" };
    try {
      const webhookRetry = await beforeMutationTransaction(
        () => api(`/admin/webhook-inbox/${eventId}/retry`, reviewer, "POST", reason),
        () => db.update(profilesTable).set({ role: "customer" }).where(eq(profilesTable.id, reviewer)),
      );
      await db.update(profilesTable).set({ role: "admin" }).where(eq(profilesTable.id, reviewer));
      const pushRetry = await beforeMutationTransaction(
        () => api(`/admin/push-deliveries/${delivery.id}/retry`, reviewer, "POST", reason),
        () => db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, reviewer)),
      );
      assert.deepEqual([webhookRetry.status, pushRetry.status], [403, 403]);
      const [savedEvent] = await db.select().from(webhookInboxTable).where(eq(webhookInboxTable.id, eventId));
      const [savedDelivery] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, delivery.id));
      const [savedNotice] = await db.select().from(notificationsTable).where(eq(notificationsTable.id, notice.id));
      assert.deepEqual([savedEvent.state, savedEvent.attempts], ["dead_letter", 10]);
      assert.deepEqual([savedDelivery.state, savedDelivery.attempts, savedNotice.pushState], ["failed", 5, "failed"]);
      const audits = await db.select().from(auditLogsTable).where(inArray(auditLogsTable.resourceId, [eventId, delivery.id]));
      assert.equal(audits.length, 0);
    } finally {
      await db.delete(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, delivery.id));
      await db.delete(notificationsTable).where(eq(notificationsTable.id, notice.id));
      await db.delete(notificationDevicesTable).where(eq(notificationDevicesTable.id, device.id));
      await db.delete(webhookInboxTable).where(eq(webhookInboxTable.id, eventId));
    }
  });
  await t.test(
    "audited webhook and notification retries are immediately due on database time despite host clock skew",
    async () => {
      const RealDate = Date;
      const config = { android: true, ios: false, deliveryEnabled: true, testMode: true as const };
      for (const offset of [3600000, -3600000]) {
        const id = `evt_retry_clock_${randomUUID()}`;
        await db.insert(webhookInboxTable).values({ id, eventType: "retry.clock.fixture", state: "dead_letter", attempts: 10, payload: { id, type: "retry.clock.fixture", livemode: false, data: { object: {} } } });
        const owner = randomUUID();
        await db.insert(profilesTable).values({ id: owner, clerkUserId: owner, role: "customer", displayName: "Retry clock fixture" });
        const [notice] = await db.insert(notificationsTable).values({ profileId: owner, eventKey: randomUUID(), title: "Retry clock fixture", body: "Local fixture only", pushState: "failed" }).returning();
        const [device] = await db.insert(notificationDevicesTable).values({ profileId: owner, platform: "android", token: `retry_clock_fixture_${owner}` }).returning();
        const [task] = await db.insert(pushDeliveriesTable).values({ notificationId: notice.id, deviceId: device.id, state: "failed", attempts: 5 }).returning();
        try {
          // PostgreSQL CI supplies independent time. Local PGlite shares the JS
          // clock, so local runs cover the same retry/authorization behavior.
          if (process.env.TEST_DATABASE_URL) globalThis.Date = new Proxy(RealDate, {
            construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [RealDate.now() + offset], newTarget); },
            get(target, key, receiver) { return key === "now" ? () => RealDate.now() + offset : Reflect.get(target, key, receiver); },
          });
          const webhookPath = `/admin/webhook-inbox/${id}/retry`, pushPath = `/admin/push-deliveries/${task.id}/retry`;
          const reason = { reason: "Reviewed fixture outcome and repaired processing dependency" };
          assert.equal((await api(webhookPath, ids.customer, "POST", reason)).status, 403);
          assert.equal((await api(pushPath, ids.customer, "POST", reason)).status, 403);
          assert.equal((await api(webhookPath, ids.admin, "POST", reason)).status, 202);
          assert.equal((await api(pushPath, ids.admin, "POST", reason)).status, 202);
          const due = await db.execute<{ due: boolean }>(sql`select next_attempt_at<=clock_timestamp() as due from webhook_inbox where id=${id} union all select next_attempt_at<=clock_timestamp() as due from push_deliveries where id=${task.id}`);
          assert.ok(due.rows.every(row => row.due), "Manual retry must be due immediately, not delayed by host time");
          let processed = 0, sent = 0;
          assert.equal(await processWebhookInbox(async event => { assert.equal(event.id, id); processed++; }), true);
          assert.equal(await processPushDelivery(async (_platform, _token, notificationId) => { assert.equal(notificationId, notice.id); sent++; }, config), true);
          assert.equal(processed, 1); assert.equal(sent, 1);
          assert.equal((await api(webhookPath, ids.admin, "POST", reason)).status, 409);
          assert.equal((await api(pushPath, ids.admin, "POST", reason)).status, 409);
          const audits = await db.select().from(auditLogsTable).where(sql`${auditLogsTable.resourceId} in (${id},${task.id})`);
          assert.equal(audits.length, 2);
        } finally { globalThis.Date = RealDate; }
      }
    },
  );
  await t.test(
    "worker leases start after a delayed claim transaction",
    async (t) => {
      async function withDelayedClaim(
        testContext: TestContext,
        run: () => Promise<boolean>,
        readExpiry: () => Date | null,
        leaseMs: number,
        claimTransaction = 1,
      ) {
        const transaction = db.transaction.bind(db);
        let enteredAt: Date | undefined;
        let expiresAt: Date | null | undefined;
        let transactions = 0;
        const mock = testContext.mock.method(db, "transaction", async (callback, config) => {
          if (++transactions === claimTransaction) {
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            enteredAt = await databaseNow();
          }
          return transaction(callback, config);
        });
        try {
          assert.equal(await run(), true);
          expiresAt = readExpiry();
        } finally {
          mock.mock.restore();
        }
        assert.ok(enteredAt);
        assert.ok(expiresAt);
        assert.ok(expiresAt.getTime() >= enteredAt.getTime() + leaseMs - 20,
          "Waiting for the claim must not shorten the new lease");
      }

      await t.test("webhook inbox claim", async (child) => {
        const id = `evt_claim_clock_${randomUUID()}`;
        await db.insert(webhookInboxTable).values({
          id, eventType: "claim.clock.fixture",
          payload: { id, type: "claim.clock.fixture" },
        });
        let lease: Date | null = null;
        await withDelayedClaim(child, () => processWebhookInbox(async (event) => {
          assert.equal(event.id, id);
          const [row] = await db.select().from(webhookInboxTable).where(eq(webhookInboxTable.id, id));
          lease = row.leaseExpiresAt;
        }), () => lease, 60_000);
      });

      await t.test("financial operation claim", async (child) => {
        const order = await create();
        const id = `checkout-claim-clock:${order.id}`;
        const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test", checkoutAttempt: 1 })
          .where(eq(paymentsTable.orderId, order.id)).returning();
        await db.insert(financialOperationsTable).values({
          id, orderId: order.id, kind: "checkout", resourceId: payment.id,
          provider: "stripe_test", payload: { attempt: payment.checkoutAttempt },
        });
        let lease: Date | null = null;
        try {
          await withDelayedClaim(child, () => processFinancialOperation(async (job) => {
            assert.equal(job.id, id);
            lease = job.leaseExpiresAt;
            return { id: `cs_claim_clock_${order.id}`, status: "open" };
          }), () => lease, 120_000);
        } finally {
          await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close lease-clock fixture" });
          await db.delete(financialOperationsTable).where(eq(financialOperationsTable.orderId, order.id));
        }
      });

      await t.test("account provisioning claim", async (child) => {
        const profileId = randomUUID();
        await db.insert(profilesTable).values({
          id: profileId, clerkUserId: profileId, role: "restaurant", displayName: "Provisioning claim fixture",
        });
        await db.insert(payoutProvisioningTable).values({ profileId });
        let lease: Date | null = null;
        await withDelayedClaim(child, () => processPayoutProvisioning(async (id) => {
          assert.equal(id, profileId);
          const [row] = await db.select().from(payoutProvisioningTable).where(eq(payoutProvisioningTable.profileId, id));
          lease = row.leaseExpiresAt;
          return `acct_claim_clock_${profileId}`;
        }), () => lease, 120_000);
      });

      await t.test("push delivery claim", async (child) => {
        const profileId = randomUUID();
        await db.insert(profilesTable).values({
          id: profileId, clerkUserId: profileId, role: "customer", displayName: "Push lease fixture",
        });
        const [notice] = await db.insert(notificationsTable).values({
          profileId, eventKey: randomUUID(), title: "Push lease fixture", body: "Fixture only", pushState: "queued",
        }).returning();
        const [device] = await db.insert(notificationDevicesTable).values({
          profileId, platform: "android", token: "push_claim_clock_fixture_token",
        }).returning();
        const [delivery] = await db.insert(pushDeliveriesTable).values({
          notificationId: notice.id, deviceId: device.id, nextAttemptAt: new Date(0),
        }).returning();
        let lease: Date | null = null;
        const config = { android: true, ios: false, deliveryEnabled: true, testMode: true as const };
        // Push runs exhausted-claim recovery before the transaction that takes a lease.
        await withDelayedClaim(child, () => processPushDelivery(async (_platform, _token, id) => {
          assert.equal(id, notice.id);
          const [row] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, delivery.id));
          lease = row.leaseExpiresAt;
        }, config), () => lease, 120_000, 2);
        const [saved] = await db.select().from(pushDeliveriesTable).where(eq(pushDeliveriesTable.id, delivery.id));
        assert.equal(saved.state, "provider_accepted");
        assert.equal(saved.attempts, 1);
      });
    },
  );
  await t.test(
    "database clock controls job eligibility and leases despite application clock skew",
    async () => {
      const originalNow = Date.now;
      // PGlite's WASM clock is implemented by the same JavaScript runtime.
      // Independent host/database skew is exercised by the PostgreSQL CI lane.
      Date.now = process.env.TEST_DATABASE_URL
        ? () => originalNow() + 3600000
        : originalNow;
      try {
        for (let i = 0; i < 10; i++) {
          const id = `evt_clock_${randomUUID()}`;
          await db.insert(webhookInboxTable).values({
            id,
            eventType: "clock.fixture",
            payload: {
              id,
              type: "clock.fixture",
              livemode: false,
              data: { object: {} },
            },
          });
          const processed = await processWebhookInbox(async () => {
            const [saved] = await db
              .select()
              .from(webhookInboxTable)
              .where(eq(webhookInboxTable.id, id));
            const difference = saved.leaseExpiresAt!.getTime() - originalNow();
            assert.ok(
              difference > 45000 && difference < 75000,
              `Lease skewed by ${difference}ms`,
            );
          });
          assert.equal(processed, true);
          const [saved] = await db
            .select()
            .from(webhookInboxTable)
            .where(eq(webhookInboxTable.id, id));
          assert.equal(saved.state, "processed");
        }
      } finally {
        Date.now = originalNow;
      }
    },
  );
  await t.test("restorable GPS constraints still reject invalid coordinates and accuracy",async()=>{
    const [delivery]=await db.select().from(deliveriesTable).limit(1);assert.ok(delivery);
    for(const invalid of [{latitude:91,longitude:0,accuracyMeters:1},{latitude:0,longitude:181,accuracyMeters:1},{latitude:0,longitude:0,accuracyMeters:-1}]){
      await assert.rejects(()=>db.insert(deliveryLocationsTable).values({deliveryId:delivery.id,driverProfileId:ids.driver,observedAt:new Date(),...invalid}).onConflictDoNothing());
    }
  });
  await t.test("recovery fingerprint is deterministic and detects changed database contents",async()=>{
    const script=await readFile('../../scripts/recovery-fingerprint.sql','utf8');
    async function fingerprint(mutation=''){const raw=await engine.exec(script.replace('BEGIN;\n','BEGIN;\n'+mutation+'\n'));const chunks=Array.isArray(raw)?raw:[raw];const rows=chunks.flatMap((c:any)=>c.rows??[]).filter((r:any)=>typeof r.fingerprint==='string');assert.equal(rows.length,1);assert.match(rows[0].fingerprint,/^[a-f0-9]{32}$/);return rows[0].fingerprint;}
    const before=await fingerprint();assert.equal(await fingerprint(),before);
    // Roll back the probe inside PostgreSQL; restoring JS Dates would truncate
    // native timestamp microseconds and invalidate a legitimate byte-level check.
    assert.notEqual(await fingerprint(`UPDATE profiles SET display_name='Recovery fingerprint probe' WHERE id='${ids.other}';`),before);
    assert.equal(await fingerprint(),before);
  });

  await t.test("unpaid reservations release stock once under competing workers, checkout and cancellation",async()=>{
    await db.update(menuItemsTable).set({stockOnHand:4}).where(eq(menuItemsTable.id,ids.item));
    const order=await create();
    try{
      await db.update(ordersTable).set({reservationExpiresAt:new Date(0)}).where(eq(ordersTable.id,order.id));
      const outcomes=await Promise.all([processReservationExpiry(),processReservationExpiry()]);
      assert.equal(outcomes.filter(Boolean).length,1);
      const [item]=await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item));assert.equal(item.stockOnHand,4);
      const [current]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));assert.equal(current.status,'cancelled');
      assert.equal((await api(`/orders/${order.id}/checkout`,ids.customer,'POST')).status,409);
      assert.equal((await api(`/orders/${order.id}/cancel`,ids.customer,'POST',{reason:'Repeated expiry cancellation'})).status,200);
      const after=(await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item)))[0];assert.equal(after.stockOnHand,4);
      const events=await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId,order.id));assert.equal(events.filter(e=>e.note==='Unpaid reservation expired').length,1);
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));assert.equal(audits.filter(a=>a.action==='order.reservation_expired').length,1);
      const second=await create();await db.update(ordersTable).set({reservationExpiresAt:new Date(0)}).where(eq(ordersTable.id,second.id));
      assert.equal((await api(`/orders/${second.id}/checkout`,ids.customer,'POST')).status,410);
      assert.equal((await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item)))[0].stockOnHand,4);
    }finally{await db.update(menuItemsTable).set({stockOnHand:null}).where(eq(menuItemsTable.id,ids.item));}
  });
  await t.test("confirmed payments survive reservation expiry; late Stripe payment stays cancelled and queues refund",async()=>{
    const paid=await create();await pay(paid.id);
    await db.update(ordersTable).set({reservationExpiresAt:new Date(0)}).where(eq(ordersTable.id,paid.id));
    await processReservationExpiry();
    assert.equal((await db.select().from(ordersTable).where(eq(ordersTable.id,paid.id)))[0].status,'placed');
    await api(`/orders/${paid.id}/cancel`,ids.customer,'POST',{reason:'End paid reservation check'});
    await db.update(menuItemsTable).set({stockOnHand:4}).where(eq(menuItemsTable.id,ids.item));
    const late=await create();
    try{
      await db.update(paymentsTable).set({provider:'stripe_test'}).where(eq(paymentsTable.orderId,late.id));
      await db.update(ordersTable).set({reservationExpiresAt:new Date(0)}).where(eq(ordersTable.id,late.id));
      process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';
      await Promise.all([processReservationExpiry(),db.transaction(tx=>recordPayment(tx,late.id,`pi_late_${late.id}`,late.totalCents,'usd'))]);
      const [current]=await db.select().from(ordersTable).where(eq(ordersTable.id,late.id));assert.equal(current.status,'cancelled');
      assert.equal((await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item)))[0].stockOnHand,4);
      const refunds=await db.select().from(refundsTable).where(eq(refundsTable.orderId,late.id));assert.equal(refunds.length,1);assert.equal(refunds[0].amountCents,late.totalCents);
      const ops=await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.orderId,late.id));assert.equal(ops.filter(o=>o.kind==='refund').length,1);
      const events=await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId,late.id));assert.equal(events.filter(e=>e.toStatus==='cancelled').length,1);
      await db.transaction(tx=>recordPayment(tx,late.id,`pi_late_${late.id}`,late.totalCents,'usd'));
      assert.equal((await db.select().from(menuItemsTable).where(eq(menuItemsTable.id,ids.item)))[0].stockOnHand,4);
    }finally{process.env.PAYMENT_PROVIDER='sandbox';delete process.env.STRIPE_SECRET_KEY;await db.update(menuItemsTable).set({stockOnHand:null}).where(eq(menuItemsTable.id,ids.item));}
  });

  await t.test("successful reservations cannot hide repeated timing review failures from readiness", async () => {
    const waiting = await create();
    await pay(waiting.id);
    const expired = [await create(), await create()];
    const overdue = new Date("1900-01-02T00:00:00Z");
    const workers = ["finance", "webhooks", "onboarding", "push", "maintenance", "orders", ...Object.values(orderWorkerComponents)]
      .map((component) => ({ workerId: randomUUID(), component }));
    const timing = workers.find(({ component }) => component === orderWorkerComponents.timing)!;
    const ready = async () => (await (await fetch(`${origin}/readyz`)).json()).workerReady;
    const tick = () => runOrderWorkerTick(() => false, (component) =>
      recordWorkerHeartbeat(workers.find((worker) => worker.component === component)!.workerId, component));
    await db.insert(workerHeartbeatsTable).values(workers);
    await db.update(ordersTable).set({ timingReviewAt: overdue }).where(eq(ordersTable.id, waiting.id));
    await db.update(paymentsTable).set({ processedAt: overdue }).where(eq(paymentsTable.orderId, waiting.id));
    await engine.exec(`CREATE FUNCTION test_timing_review_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected timing review failure'; END $$;
      CREATE TRIGGER test_timing_review_failure BEFORE UPDATE OF timing_review_at ON orders
      FOR EACH ROW WHEN (OLD.timing_review_at = TIMESTAMPTZ '1900-01-02 00:00:00+00')
      EXECUTE FUNCTION test_timing_review_failure();`);
    try {
      await db.update(workerHeartbeatsTable).set({ lastSuccessAt: sql`now() - interval '91 seconds'` })
        .where(eq(workerHeartbeatsTable.workerId, timing.workerId));
      assert.equal(await ready(), false);
      for (const order of expired) {
        await db.update(ordersTable).set({ reservationExpiresAt: overdue }).where(eq(ordersTable.id, order.id));
        await assert.rejects(tick, (error) => String((error as Error).cause ?? error).includes("injected timing review failure"));
        const [state] = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id));
        assert.equal(state.status, "cancelled");
        assert.equal(await ready(), false, "Reservation success cannot renew a failed timing review heartbeat");
      }
      assert.deepEqual(await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, waiting.id)), []);
      await engine.exec("DROP TRIGGER test_timing_review_failure ON orders");
      await tick();
      assert.equal(await ready(), true);
      const incidents = await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, waiting.id));
      assert.equal(incidents.length, 1);
      assert.equal(incidents[0].kind, "restaurant_response");
    } finally {
      await engine.exec("DROP TRIGGER IF EXISTS test_timing_review_failure ON orders; DROP FUNCTION test_timing_review_failure()");
      await db.delete(workerHeartbeatsTable).where(inArray(workerHeartbeatsTable.workerId, workers.map(({ workerId }) => workerId)));
      for (const order of [waiting, ...expired]) {
        await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close order readiness fixture" });
      }
    }
  });
  await t.test("a rolled-back reservation expiry does not stop unrelated escalation in the same tick", async () => {
    const expiring = await create();
    const otherExpiring = await create();
    const waiting = await create();
    await pay(waiting.id);
    const overdue = new Date("1900-01-01T00:00:00Z");
    const conflictingJob = `expire:${expiring.id}`;
    await db.update(ordersTable).set({ reservationExpiresAt: overdue }).where(eq(ordersTable.id, expiring.id));
    await db.update(ordersTable).set({ reservationExpiresAt: new Date(overdue.getTime() + 60_000) })
      .where(eq(ordersTable.id, otherExpiring.id));
    await db.update(paymentsTable).set({ provider: "stripe_test" }).where(eq(paymentsTable.orderId, expiring.id));
    await db.update(ordersTable).set({ timingReviewAt: overdue }).where(eq(ordersTable.id, waiting.id));
    await db.update(paymentsTable).set({ processedAt: overdue }).where(eq(paymentsTable.orderId, waiting.id));
    await db.insert(financialOperationsTable).values({
      id: conflictingJob, orderId: expiring.id, kind: "expire_checkout",
      resourceId: randomUUID(), provider: "stripe_test", payload: {},
    });
    const incidents = () => db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, waiting.id));
    const expiryEvents = (orderId: string) => db.select().from(orderEventsTable).where(and(
      eq(orderEventsTable.orderId, orderId), eq(orderEventsTable.note, "Unpaid reservation expired"),
    ));
    const heartbeats: string[] = [];
    const tick = () => runOrderWorkerTick(() => false, async (component) => { heartbeats.push(component); });
    try {
      await assert.rejects(tick, /Financial operation parameters conflict/);
      const [unpaid] = await db.select().from(ordersTable).where(eq(ordersTable.id, expiring.id));
      assert.equal(unpaid.status, "placed");
      assert.deepEqual(await expiryEvents(expiring.id), []);
      assert.deepEqual(heartbeats, [orderWorkerComponents.timing]);
      const [incident] = await incidents();
      assert.equal(incident?.kind, "restaurant_response");
      const [unrelated] = await db.select().from(ordersTable).where(eq(ordersTable.id, otherExpiring.id));
      assert.equal(unrelated.status, "cancelled", "A conflicting order must not block another unpaid reservation");
      assert.equal((await expiryEvents(otherExpiring.id)).length, 1);

      await db.update(ordersTable).set({ timingReviewAt: overdue }).where(eq(ordersTable.id, waiting.id));
      await assert.rejects(tick, /Financial operation parameters conflict/);
      assert.equal((await incidents()).length, 1);
      const notices = await db.select().from(notificationsTable).where(eq(notificationsTable.orderId, waiting.id));
      assert.equal(notices.filter((notice) => notice.eventKey === `incident:${incident.id}:1`).length, 1);

      await db.delete(financialOperationsTable).where(eq(financialOperationsTable.id, conflictingJob));
      await tick();
      const [cancelled] = await db.select().from(ordersTable).where(eq(ordersTable.id, expiring.id));
      assert.equal(cancelled.status, "cancelled");
      assert.equal((await expiryEvents(expiring.id)).length, 1);
      assert.equal((await expiryEvents(otherExpiring.id)).length, 1);
      assert.equal((await incidents()).length, 1);
    } finally {
      await db.delete(financialOperationsTable).where(eq(financialOperationsTable.id, conflictingJob));
      await db.update(paymentsTable).set({ provider: "sandbox" }).where(eq(paymentsTable.orderId, expiring.id));
      for (const order of [expiring, otherExpiring, waiting]) {
        await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close order worker isolation fixture" });
      }
    }
  });
  await t.test("an invalid saved timing policy does not block other orders or mutate custody", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({
      id: courier, clerkUserId: courier, role: "driver", displayName: "Timing recovery fixture", driverApproved: true,
    });
    const affected = await create();
    const healthy = await create();
    await ready(affected.id);
    await pay(healthy.id);
    assert.equal((await goOnline(courier)).status, 200);
    assert.equal((await api(`/driver/orders/${affected.id}/claim`, courier, "POST")).status, 201);
    const [original] = await db.select().from(ordersTable).where(eq(ordersTable.id, affected.id));
    const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, affected.id));
    const first = new Date("1900-01-01T00:00:00Z");
    const second = new Date("1900-01-01T00:01:00Z");
    try {
      await db.update(deliveriesTable).set({ assignedAt: first }).where(eq(deliveriesTable.id, delivery.id));
      const [custody] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, delivery.id));
      await db.update(ordersTable).set({ timingPolicy: sql`'{}'::jsonb`, timingReviewAt: first })
        .where(eq(ordersTable.id, affected.id));
      await db.update(ordersTable).set({ timingReviewAt: second }).where(eq(ordersTable.id, healthy.id));
      await db.update(paymentsTable).set({ processedAt: first }).where(eq(paymentsTable.orderId, healthy.id));

      assert.equal(await processOrderTiming(), true);
      const [deferred] = await db.select().from(ordersTable).where(eq(ordersTable.id, affected.id));
      assert.deepEqual(deferred.timingPolicy, {});
      assert.ok(deferred.timingReviewAt > await databaseNow());
      assert.deepEqual((await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, delivery.id)))[0], custody);
      assert.deepEqual(await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, affected.id)), []);

      assert.equal(await processOrderTiming(), true);
      const [incident] = await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, healthy.id));
      assert.equal(incident?.kind, "restaurant_response");

      await db.update(ordersTable).set({ timingPolicy: original.timingPolicy, timingReviewAt: first })
        .where(eq(ordersTable.id, affected.id));
      assert.equal(await processOrderTiming(), true);
      const [recovered] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, delivery.id));
      assert.equal(recovered.driverProfileId, null);
      assert.equal(recovered.status, "unassigned");
    } finally {
      await db.update(ordersTable).set({ timingPolicy: original.timingPolicy }).where(eq(ordersTable.id, affected.id));
      for (const order of [affected, healthy]) {
        await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close isolated invalid timing fixture" });
      }
    }
  });
  await t.test("dispatch and operational changes require current administrator access", async () => {
    const reviewer = randomUUID();
    const courier = randomUUID();
    const member = randomUUID();
    await db.insert(profilesTable).values([
      { id: reviewer, clerkUserId: reviewer, role: "admin", displayName: "Operations authority fixture" },
      { id: courier, clerkUserId: courier, role: "driver", driverApproved: true, displayName: "Operations courier fixture" },
      { id: member, clerkUserId: member, role: "customer", displayName: "Operations member fixture" },
    ]);
    const order = await create();
    await ready(order.id);
    assert.equal((await goOnline(courier)).status, 200);
    const [incident] = await db.insert(orderIncidentsTable).values({
      orderId: order.id, kind: "driver_unassigned", phaseKey: "operations-authority-fixture",
    }).returning();
    const [restaurant] = await db.select().from(restaurantsTable).where(eq(restaurantsTable.id, ids.business));
    const policyKey = eq(platformSettingsTable.settingKey, "order_timing_policy");
    const [storedPolicy] = await db.select().from(platformSettingsTable).where(policyKey);
    const pricingKey = eq(platformSettingsTable.settingKey, "test_pricing");
    const [storedPricing] = await db.select().from(platformSettingsTable).where(pricingKey);
    const policy = (await api("/admin/order-timing", ids.admin)).data;
    const changedPolicy = { ...policy, reservationMinutes: policy.reservationMinutes === 20 ? 21 : 20 };
    const assignmentPath = `/admin/orders/${order.id}/assignment`;
    const assignment = { driverProfileId: courier, expectedDriverProfileId: null, expectedAssignedAt: null, reason: "Operations authority fixture" };
    const attempts: (() => ReturnType<typeof api>)[] = [
      () => api(assignmentPath, reviewer, "POST", assignment),
      () => api("/admin/order-timing", reviewer, "PUT", { policy: changedPolicy, reason: "Operations authority fixture" }),
      () => api(`/admin/order-incidents/${incident.id}/acknowledge`, reviewer, "POST", { version: incident.version, note: "Operations authority fixture" }),
      () => api(`/admin/restaurants/${ids.business}/status`, reviewer, "PATCH", { status: "suspended" }),
      () => api(`/admin/profiles/${member}`, reviewer, "PATCH", { isActive: false }),
      () => api("/admin/pricing", reviewer, "PUT", { ...testPricing, deliveryFeeCents: testPricing.deliveryFeeCents + 1 }),
    ];
    try {
      const statuses: number[] = [];
      for (const [index, send] of attempts.entries()) {
        const profile = eq(profilesTable.id, reviewer);
        await db.update(profilesTable).set({ role: "admin", isActive: true }).where(profile);
        const result = await beforeMutationTransaction(send, () => db.update(profilesTable)
          .set(index % 2 ? { isActive: false } : { role: "customer" }).where(profile));
        statuses.push(result.status);
      }
      assert.deepEqual(statuses, [403, 403, 403, 403, 403, 403]);
      const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
      assert.equal(delivery?.driverProfileId ?? null, null);
      const [current] = await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.id, incident.id));
      assert.deepEqual([current.status, current.version, current.reviewedBy], ["open", incident.version, null]);
      assert.deepEqual((await api("/admin/order-timing", ids.admin)).data, policy);
      const [currentRestaurant] = await db.select().from(restaurantsTable).where(eq(restaurantsTable.id, ids.business));
      assert.deepEqual([currentRestaurant.status, currentRestaurant.acceptingOrders], [restaurant.status, restaurant.acceptingOrders]);
      const [currentMember] = await db.select().from(profilesTable).where(eq(profilesTable.id, member));
      assert.equal(currentMember.isActive, true);
      const [currentPricing] = await db.select().from(platformSettingsTable).where(pricingKey);
      assert.deepEqual(currentPricing, storedPricing);
      assert.deepEqual(await db.select().from(auditLogsTable).where(eq(auditLogsTable.actorProfileId, reviewer)), []);
    } finally {
      await db.update(restaurantsTable).set({ status: restaurant.status, acceptingOrders: restaurant.acceptingOrders }).where(eq(restaurantsTable.id, ids.business));
      if (storedPolicy) await db.update(platformSettingsTable).set({ value: storedPolicy.value }).where(policyKey);
      else await db.delete(platformSettingsTable).where(policyKey);
      if (storedPricing) await db.update(platformSettingsTable)
        .set({ value: storedPricing.value, updatedByProfileId: storedPricing.updatedByProfileId }).where(pricingKey);
      else await db.delete(platformSettingsTable).where(pricingKey);
      await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close operations authority fixture" });
    }
  });
  await t.test("timeout policy snapshots, restaurant escalation, operator acknowledgement and recovery",async()=>{
    const path='/admin/order-timing',policy={reservationMinutes:20,restaurantResponseMinutes:2,driverAssignmentMinutes:2,driverPickupMinutes:2};
    assert.equal((await api(path,null)).status,401);assert.equal((await api(path,ids.customer,'PUT',{policy,reason:'Cannot configure owner timings'})).status,403);
    assert.equal((await api(path,ids.admin,'PUT',{policy:{...policy,reservationMinutes:0},reason:'Invalid deadline range'})).status,400);
    assert.equal((await api(path,ids.admin,'PUT',{policy,reason:'Configure staged operational timing policy'})).status,200);
    const order=await create();
    try{
      const [snapshot]=await db.select().from(ordersTable).where(eq(ordersTable.id,order.id));assert.deepEqual(snapshot.timingPolicy,policy);assert.ok(snapshot.reservationExpiresAt.getTime()-Date.now()>19*60000);
      await api(path,ids.admin,'PUT',{policy:{...policy,reservationMinutes:30},reason:'Future orders use new timing only'});
      assert.equal((await db.select().from(ordersTable).where(eq(ordersTable.id,order.id)))[0].timingPolicy.reservationMinutes,20);
      await pay(order.id);await db.update(paymentsTable).set({processedAt:new Date(0)}).where(eq(paymentsTable.orderId,order.id));
      await db.update(ordersTable).set({timingReviewAt:new Date(0)}).where(eq(ordersTable.id,order.id));
      await Promise.all([processOrderTiming(),processOrderTiming()]);
      const incidents=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,order.id));assert.equal(incidents.length,1);assert.equal(incidents[0].kind,'restaurant_response');
      const notices=await db.select().from(notificationsTable).where(eq(notificationsTable.orderId,order.id));assert.equal(notices.filter(n=>n.eventKey.startsWith('incident:')).length,1);
      const ack=`/admin/order-incidents/${incidents[0].id}/acknowledge`,body={version:incidents[0].version,note:'Operator contacted restaurant for recovery'};
      assert.equal((await api(ack,ids.driver,'POST',body)).status,403);assert.equal((await api(ack,ids.admin,'POST',body)).status,200);assert.equal((await api(ack,ids.admin,'POST',body)).status,409);
      assert.equal((await api(`/orders/${order.id}`,ids.restaurant,'PATCH',{status:'accepted'})).status,200);
      await db.update(ordersTable).set({timingReviewAt:new Date(0)}).where(eq(ordersTable.id,order.id));await processOrderTiming();
      const [recovered]=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.id,incidents[0].id));assert.equal(recovered.status,'resolved');assert.ok(recovered.resolvedAt);
      assert.equal((await api(ack,ids.admin,'POST',{...body,version:recovered.version})).status,409);
    }finally{await db.delete(platformSettingsTable).where(eq(platformSettingsTable.settingKey,'order_timing_policy'));await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'End response timeout verification'});}
  });
  await t.test("new timeout phases notify affected members once, preserve custody and recover through normal delivery", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Delay notification fixture", role: "driver", driverApproved: true });
    const order = await create(); await pay(order.id);
    const review = async () => { await db.update(ordersTable).set({ timingReviewAt: new Date(0) }).where(eq(ordersTable.id, order.id)); await Promise.all([processOrderTiming(), processOrderTiming()]); };
    const notices = () => db.select().from(notificationsTable).where(eq(notificationsTable.orderId, order.id));
    const phaseNotices = async (kind: string) => {
      const incidents = await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, order.id));
      const incident = incidents.find(i => i.kind === kind)!; assert.ok(incident);
      return (await notices()).filter(n => n.eventKey === `${order.id}:delay:${incident.id}:1`);
    };
    await db.update(paymentsTable).set({ processedAt: new Date(0) }).where(eq(paymentsTable.orderId, order.id));
    await review(); await review();
    let rows = await phaseNotices("restaurant_response");
    assert.deepEqual(rows.map(n => n.profileId).sort(), [ids.customer, ids.restaurant].sort());
    assert.ok(rows.every(n => /confirmation is taking longer/.test(n.body)));
    assert.equal((await api(`/orders/${order.id}`, ids.customer)).data.status, "placed");
    for (const status of ["accepted", "preparing", "ready_for_pickup"]) assert.equal((await api(`/orders/${order.id}`, ids.restaurant, "PATCH", { status })).status, 200);
    await db.update(orderEventsTable).set({ createdAt: new Date(0) }).where(sql`${orderEventsTable.orderId}=${order.id} and ${orderEventsTable.toStatus}='ready_for_pickup'`);
    await review(); await review();
    rows = await phaseNotices("driver_unassigned");
    assert.deepEqual(rows.map(n => n.profileId).sort(), [ids.customer, ids.restaurant].sort());
    assert.ok(rows.every(n => /finding an available driver/.test(n.body)));
    assert.equal((await goOnline(courier)).status, 200);
    assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 201);
    assert.equal((await api(`/driver/orders/${order.id}/arrive`, courier, "POST")).status, 200);
    await db.update(deliveriesTable).set({ assignedAt: new Date(0) }).where(eq(deliveriesTable.orderId, order.id));
    await review(); await review();
    rows = await phaseNotices("driver_pickup");
    assert.deepEqual(rows.map(n => n.profileId).sort(), [ids.customer, ids.restaurant, courier].sort());
    const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
    assert.equal(delivery.driverProfileId, courier); assert.equal(delivery.status, "assigned");
    assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);
    const proof = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
    assert.equal((await api(`/driver/orders/${order.id}/deliver`, courier, "POST", { code: proof.data.code })).status, 200);
    await review(); await review();
    const incidents = await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId, order.id));
    assert.ok(incidents.every(i => i.status === "resolved"));
    assert.equal((await notices()).filter(n => n.eventKey.includes(":delay:")).length, 7);
    assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id))).length, 2);
  });
  await t.test("driver timeouts release only before arrival and recover without duplicate assignment or alerts",async()=>{
    const driver=randomUUID();await db.insert(profilesTable).values({id:driver,clerkUserId:driver,displayName:'Timeout driver fixture',role:'driver',driverApproved:true});
    await goOnline(driver);
    const order=await create();await ready(order.id);
    const review=async()=>{await db.update(ordersTable).set({timingReviewAt:new Date(0)}).where(eq(ordersTable.id,order.id));await processOrderTiming();};
    try{
      await db.update(orderEventsTable).set({createdAt:new Date(0)}).where(sql`${orderEventsTable.orderId}=${order.id} AND ${orderEventsTable.toStatus}='ready_for_pickup'`);
      await review();
      let incidents=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,order.id));assert.equal(incidents.find(i=>i.kind==='driver_unassigned')?.status,'open');
      assert.equal((await api(`/driver/orders/${order.id}/claim`,driver,'POST')).status,201);
      await review();incidents=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,order.id));assert.equal(incidents.find(i=>i.kind==='driver_unassigned')?.status,'resolved');
      const [delivery]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));
      await db.update(deliveriesTable).set({assignedAt:new Date(0)}).where(eq(deliveriesTable.id,delivery.id));
      await db.insert(deliveryLocationsTable).values({deliveryId:delivery.id,driverProfileId:driver,latitude:35,longitude:-84,accuracyMeters:8,observedAt:new Date()});
      await review();
      const [released]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.id,delivery.id));assert.equal(released.driverProfileId,null);assert.equal(released.status,'unassigned');
      assert.equal((await db.select().from(deliveryLocationsTable).where(eq(deliveryLocationsTable.deliveryId,delivery.id))).length,0);
      assert.equal((await api(`/driver/orders/${order.id}/pickup`,driver,'POST')).status,409);
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));assert.equal(audits.filter(a=>a.action==='delivery.assignment_expired').length,1);
      await review();const again=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));assert.equal(again.filter(a=>a.action==='delivery.assignment_expired').length,1);
      assert.equal((await api(`/driver/orders/${order.id}/claim`,driver,'POST')).status,201);
      assert.equal((await api(`/driver/orders/${order.id}/arrive`,driver,'POST')).status,200);
      await db.update(deliveriesTable).set({assignedAt:new Date(1)}).where(eq(deliveriesTable.id,delivery.id));
      await review();
      assert.equal((await db.select().from(deliveriesTable).where(eq(deliveriesTable.id,delivery.id)))[0].driverProfileId,driver);
      incidents=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,order.id));assert.ok(incidents.some(i=>i.kind==='driver_pickup'&&i.status==='open'));
      assert.equal((await api(`/driver/orders/${order.id}/pickup`,driver,'POST')).status,200);
      await review();incidents=await db.select().from(orderIncidentsTable).where(eq(orderIncidentsTable.orderId,order.id));assert.ok(incidents.every(i=>i.status==='resolved'));
      const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');assert.equal((await api(`/driver/orders/${order.id}/deliver`,driver,'POST',{code:code.data.code})).status,200);
    }finally{await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'End timeout recovery verification'});await api('/driver/availability',driver,'PUT',{available:false});}
  });

  await t.test("financial request transactions reject revoked actors before checkout, cancellation, credit or transfer writes", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Financial request authority fixture", role: "driver", driverApproved: true });
    const completed = await create(); await ready(completed.id);
    await goOnline(courier);
    await api(`/driver/orders/${completed.id}/claim`, courier, "POST");
    await api(`/driver/orders/${completed.id}/pickup`, courier, "POST");
    const code = await api(`/orders/${completed.id}/delivery-code`, ids.customer, "POST");
    assert.equal((await api(`/driver/orders/${completed.id}/deliver`, courier, "POST", { code: code.data.code })).status, 200);
    const unpaid = await create();
    const [payout] = await db.select().from(payoutsTable).where(sql`${payoutsTable.orderId}=${completed.id} and ${payoutsTable.recipientProfileId}=${courier}`);
    await db.insert(connectedAccountsTable).values({ profileId: courier, provider: "stripe_test", providerAccountId: `acct_authority_${courier}`, ready: true });
    await db.update(paymentsTable).set({ provider: "stripe_test", providerPaymentId: `pi_authority_${completed.id}` }).where(eq(paymentsTable.orderId, completed.id));
    await db.update(paymentsTable).set({ provider: "stripe_test" }).where(eq(paymentsTable.orderId, unpaid.id));
    const prior = { provider: process.env.PAYMENT_PROVIDER, key: process.env.STRIPE_SECRET_KEY, webhook: process.env.STRIPE_WEBHOOK_SECRET };
    process.env.PAYMENT_PROVIDER = "stripe_test"; process.env.STRIPE_SECRET_KEY = "sk_test_fixture"; process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
    const snapshot = async () => ({
      orders: await db.select().from(ordersTable).where(sql`${ordersTable.id} in (${unpaid.id},${completed.id})`).orderBy(ordersTable.id),
      payments: await db.select().from(paymentsTable).where(sql`${paymentsTable.orderId} in (${unpaid.id},${completed.id})`).orderBy(paymentsTable.id),
      jobs: await db.select().from(financialOperationsTable).where(sql`${financialOperationsTable.orderId} in (${unpaid.id},${completed.id})`),
      credits: await db.select().from(partialRefundsTable).where(eq(partialRefundsTable.orderId, completed.id)),
      refunds: await db.select().from(refundsTable).where(sql`${refundsTable.orderId} in (${unpaid.id},${completed.id})`),
      payouts: await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, completed.id)).orderBy(payoutsTable.id),
      journals: await db.select().from(ledgerTransactionsTable).where(sql`${ledgerTransactionsTable.orderId} in (${unpaid.id},${completed.id})`).orderBy(ledgerTransactionsTable.id),
      audits: await db.select().from(auditLogsTable).where(sql`${auditLogsTable.resourceId} in (${unpaid.id},${completed.id},${payout.id})`).orderBy(auditLogsTable.id),
    });
    const scenarios = [
      { actor: ids.customer, patch: { isActive: false }, path: `/orders/${unpaid.id}/checkout`, body: {} },
      { actor: ids.customer, patch: { isActive: false }, path: `/orders/${unpaid.id}/cancel`, body: { reason: "Revoked customer cancellation fixture" } },
      { actor: ids.restaurant, patch: { isActive: false }, path: `/orders/${unpaid.id}/cancel`, body: { reason: "Revoked restaurant cancellation fixture" } },
      { actor: ids.admin, patch: { role: "driver" as const }, path: `/orders/${completed.id}/cancel`, body: { reason: "Revoked administrator refund fixture" } },
      { actor: ids.admin, patch: { role: "driver" as const }, path: `/admin/payouts/${payout.id}/transfer`, body: {} },
      { actor: ids.admin, patch: { role: "driver" as const }, path: `/admin/orders/${completed.id}/partial-refunds`, body: { id: randomUUID(), amountCents: 100, fundingPolicy: "platform_goodwill_v1", reason: "Revoked administrator credit fixture" } },
    ];
    try {
      for (const scenario of scenarios) {
        const before = await snapshot();
        const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, scenario.actor));
        const original = db.transaction.bind(db);
        let release!: () => void, entered!: () => void, paused = false;
        const gate = new Promise<void>(resolve => release = resolve), started = new Promise<void>(resolve => entered = resolve);
        (db as any).transaction = async (...args: any[]) => { if (!paused) { paused = true; entered(); await gate; } return (original as any)(...args); };
        const pending = api(scenario.path, scenario.actor, "POST", scenario.body);
        try {
          await started;
          await db.update(profilesTable).set(scenario.patch).where(eq(profilesTable.id, actor.id));
          (db as any).transaction = original; release();
          const response = await pending;
          assert.equal(response.status, 403, `${scenario.path}: ${JSON.stringify(response.data)}`);
          assert.deepEqual(await snapshot(), before, "Revoked financial request must not alter money, order, queue or audit state");
        } finally {
          (db as any).transaction = original; release(); await pending;
          await db.update(profilesTable).set({ role: actor.role, isActive: actor.isActive }).where(eq(profilesTable.id, actor.id));
        }
      }
    } finally {
      if (prior.provider === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = prior.provider;
      if (prior.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior.key;
      if (prior.webhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = prior.webhook;
      await db.update(financialOperationsTable).set({ state: "cancelled" }).where(sql`${financialOperationsTable.orderId} in (${unpaid.id},${completed.id})`);
      await db.update(paymentsTable).set({ provider: "sandbox" }).where(eq(paymentsTable.orderId, unpaid.id));
      await api(`/orders/${unpaid.id}/cancel`, ids.customer, "POST", { reason: "Close isolated financial request authority fixture" });
    }
  });
  await t.test("partial refunds are durable, cumulative, webhook-monotonic and combine with a remaining full refund",async()=>{
    const driver=randomUUID();await db.insert(profilesTable).values({id:driver,clerkUserId:driver,displayName:'Refund delivery fixture',role:'driver',driverApproved:true});await goOnline(driver);
    const order=await create();await ready(order.id);await api(`/driver/orders/${order.id}/claim`,driver,'POST');await api(`/driver/orders/${order.id}/pickup`,driver,'POST');const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');assert.equal((await api(`/driver/orders/${order.id}/deliver`,driver,'POST',{code:code.data.code})).status,200);
    const pi=`pi_partial_${order.id}`;await db.update(paymentsTable).set({provider:'stripe_test',providerPaymentId:pi}).where(eq(paymentsTable.orderId,order.id));
    process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';
    const path=`/admin/orders/${order.id}/partial-refunds`,request={id:randomUUID(),amountCents:501,fundingPolicy:'platform_goodwill_v1',reason:'Platform funded service recovery credit'};
    const run=async(id:string,execute:(job:any)=>Promise<any>)=>{await db.update(financialOperationsTable).set({createdAt:new Date(0),nextAttemptAt:new Date(0)}).where(eq(financialOperationsTable.id,id));assert.equal(await processFinancialOperation(async(job)=>{assert.equal(job.id,id);return execute(job);}),true);};
    try{
      assert.equal((await api(path,ids.customer,'POST',request)).status,403);
      const retries=await Promise.all([api(path,ids.admin,'POST',request),api(path,ids.admin,'POST',request)]);assert.deepEqual(retries.map(r=>r.status),[202,202]);
      assert.equal((await api(path,ids.admin,'POST',{...request,amountCents:502})).status,409);
      assert.equal((await db.select().from(partialRefundsTable).where(eq(partialRefundsTable.orderId,order.id))).length,1);
      assert.equal((await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'Must wait for pending partial refund'})).status,409);
      const opId=`partial_refund:${request.id}`,remoteId=`re_partial_${request.id}`;
      const event=(id:string,status:string,amount=501)=>({id,type:'refund.updated',livemode:false,data:{object:{id:remoteId,object:'refund',payment_intent:pi,amount,currency:'usd',status,metadata:{operationId:opId}}}} as any);
      await run(opId,async()=>{
        await processStripeEvent(event('evt_partial_success','succeeded'));
        return {id:remoteId,status:'pending'};
      });
      await processStripeEvent(event('evt_partial_success','succeeded'));
      await processStripeEvent(event('evt_partial_stale','failed'));
      const [saved]=await db.select().from(partialRefundsTable).where(eq(partialRefundsTable.id,request.id));assert.equal(saved.status,'succeeded');
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,opId)))[0].state,'succeeded');
      await assert.rejects(()=>processStripeEvent(event('evt_partial_mismatch','succeeded',500)));
      await assert.rejects(engine.exec(`UPDATE partial_refunds SET amount_cents=1 WHERE id='${request.id}'`));
      await assert.rejects(engine.exec(`UPDATE partial_refunds SET status='pending' WHERE id='${request.id}'`));
      await assert.rejects(engine.exec(`DELETE FROM partial_refunds WHERE id='${request.id}'`));
      await assert.rejects(engine.exec('TRUNCATE partial_refunds'));
      const second={...request,id:randomUUID(),amountCents:99};assert.equal((await api(path,ids.admin,'POST',second)).status,202);
      await run(`partial_refund:${second.id}`,async()=>({id:`re_partial_${second.id}`,status:'succeeded'}));
      const earnings=await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id));assert.equal(earnings.find(p=>p.kind==='driver')?.amountCents,699);assert.equal(earnings.find(p=>p.kind==='restaurant')?.amountCents,1800);
      const details=await api(`/orders/${order.id}/payment`,ids.customer);assert.equal(details.data.partialRefunds.length,2);
      assert.equal((await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'Refund remaining amount after goodwill credits'})).status,200);
      const [full]=await db.select().from(refundsTable).where(eq(refundsTable.orderId,order.id));assert.equal(full.amountCents,order.totalCents-600);
      const [job]=await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,`refund:${order.id}`));assert.equal(job.payload.amount,order.totalCents-600);
      const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
      const providerRefundId = `re_remaining_${order.id}`;
      await run(job.id, async () => ({ id: providerRefundId, status: "unknown_provider_status" }));
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, job.id)))[0].state, "reconciliation");
      assert.deepEqual((await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id)))[0], full);
      const unknownEvent = (id: string) => ({
        id,
        type: "refund.updated",
        livemode: false,
        data: { object: {
          id: providerRefundId, object: "refund", payment_intent: pi,
          amount: full.amountCents, currency: "usd", status: "unknown_provider_status",
          metadata: { operationId: job.id },
        } },
      } as any);
      await assert.rejects(() => processStripeEvent(unknownEvent("evt_full_unknown_unbound")), /Unrecognized provider refund status/);
      assert.deepEqual((await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id)))[0], full);
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, job.id)))[0].state, "reconciliation");
      await reconcileFinancialOperation(job.id, actor, async () => ({ id: providerRefundId, status: "pending" }));
      const [pendingJob] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, job.id));
      await assert.rejects(() => processStripeEvent(unknownEvent("evt_full_unknown_bound")), /Unrecognized provider refund status/);
      assert.deepEqual((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, job.id)))[0], pendingJob);
      await run(job.id, async () => ({ id: `re_conflicting_${order.id}`, status: "succeeded" }));
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, job.id)))[0].state, "reconciliation");
      const [pendingRefund] = await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id));
      assert.equal(pendingRefund.providerRefundId, providerRefundId);
      assert.equal(pendingRefund.status, "pending");
      assert.equal((await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.id, job.id))).length, 0);
      await reconcileFinancialOperation(job.id, actor, async () => ({ id: providerRefundId, status: "succeeded" }));
      assert.equal((await db.select().from(paymentsTable).where(eq(paymentsTable.orderId,order.id)))[0].status,'refunded');
      assert.equal((await api(path,ids.admin,'POST',{...request,id:randomUUID()})).status,409);
      const journals=await db.select({line:ledgerLinesTable}).from(ledgerLinesTable).innerJoin(ledgerTransactionsTable,eq(ledgerTransactionsTable.id,ledgerLinesTable.transactionId)).where(eq(ledgerTransactionsTable.orderId,order.id));
      const balances=new Map<string,number>();for(const {line} of journals)balances.set(line.account,(balances.get(line.account)??0)+line.amountCents);assert.ok([...balances.values()].every(n=>n===0));
      await db.transaction(tx=>journalRefund(tx,order.id,order.totalCents));
    }finally{process.env.PAYMENT_PROVIDER='sandbox';delete process.env.STRIPE_SECRET_KEY;await api('/driver/availability',driver,'PUT',{available:false});}
  });
  await t.test("concurrent partial refunds reserve the cumulative budget and retain unknown provider outcomes",async()=>{
    const driver=randomUUID();await db.insert(profilesTable).values({id:driver,clerkUserId:driver,displayName:'Refund budget fixture',role:'driver',driverApproved:true});await goOnline(driver);
    const order=await create();await ready(order.id);await api(`/driver/orders/${order.id}/claim`,driver,'POST');await api(`/driver/orders/${order.id}/pickup`,driver,'POST');const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');await api(`/driver/orders/${order.id}/deliver`,driver,'POST',{code:code.data.code});
    await db.update(paymentsTable).set({provider:'stripe_test',providerPaymentId:`pi_budget_${order.id}`}).where(eq(paymentsTable.orderId,order.id));process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';
    const path=`/admin/orders/${order.id}/partial-refunds`,requests=[0,1].map(()=>({id:randomUUID(),amountCents:order.totalCents-1,fundingPolicy:'platform_goodwill_v1',reason:'Concurrent credit budget verification'}));
    try{
      const results=await Promise.all(requests.map(r=>api(path,ids.admin,'POST',r)));assert.deepEqual(results.map(r=>r.status).sort(),[202,409]);
      const accepted=requests[results.findIndex(r=>r.status===202)],id=`partial_refund:${accepted.id}`;
      await db.update(financialOperationsTable).set({createdAt:new Date(0),nextAttemptAt:new Date(0)}).where(eq(financialOperationsTable.id,id));
      await processFinancialOperation(async(job)=>{assert.equal(job.id,id);throw new Error('Provider accepted request but response was lost');});
      const [unknown]=await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,id));assert.equal(unknown.state,'queued');assert.equal(unknown.attempts,1);
      assert.equal((await api(path,ids.admin,'POST',accepted)).status,202);
      assert.equal((await api(path,ids.admin,'POST',{...accepted,id:randomUUID(),amountCents:1})).status,409);
      assert.equal((await api(`/orders/${order.id}/cancel`,ids.admin,'POST',{reason:'Unknown credit must remain reserved'})).status,409);
      await db.update(financialOperationsTable).set({nextAttemptAt:new Date(0)}).where(eq(financialOperationsTable.id,id));
      await processFinancialOperation(async(job)=>{assert.equal(job.id,id);return {id:`re_budget_${accepted.id}`,status:'failed'};});
      assert.equal((await api(path,ids.admin,'POST',{...accepted,id:randomUUID(),amountCents:200})).status,202);
    }finally{process.env.PAYMENT_PROVIDER='sandbox';delete process.env.STRIPE_SECRET_KEY;await api('/driver/availability',driver,'PUT',{available:false});}
  });

  await t.test("signed disputes hold outgoing funds; provider reconciliation fences stale reads and releases only verified recovery",async()=>{
    const driver=randomUUID();await db.insert(profilesTable).values({id:driver,clerkUserId:driver,displayName:'Dispute fixture driver',role:'driver',driverApproved:true});await goOnline(driver);
    const order=await create();await ready(order.id);await api(`/driver/orders/${order.id}/claim`,driver,'POST');await api(`/driver/orders/${order.id}/pickup`,driver,'POST');const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');await api(`/driver/orders/${order.id}/deliver`,driver,'POST',{code:code.data.code});
    const pi=`pi_dispute_${order.id}`,dp=`dp_${order.id}`,holdId=`dispute:${dp}`;await db.update(paymentsTable).set({provider:'stripe_test',providerPaymentId:pi}).where(eq(paymentsTable.orderId,order.id));
    process.env.PAYMENT_PROVIDER='stripe_test';process.env.STRIPE_SECRET_KEY='sk_test_fixture';process.env.STRIPE_WEBHOOK_SECRET='whsec_fixture';
    const [actor]=await db.select().from(profilesTable).where(eq(profilesTable.id,ids.admin));
    const request={id:randomUUID(),amountCents:250,fundingPolicy:'platform_goodwill_v1',reason:'Pending credit before dispute receipt'},path=`/admin/orders/${order.id}/partial-refunds`;
    const event=(id:string,status:string,created:number)=>({id,type:'charge.dispute.updated',created,livemode:false,data:{object:{id:dp,object:'dispute',payment_intent:pi,amount:1000,currency:'usd',livemode:false,status}}} as any);
    const now=Math.floor(Date.now()/1000),received=event(`evt_${dp}`,'needs_response',now),stripe=new Stripe('sk_test_fixture');
    const withdrawal={id:`txn_withdraw_${dp}`,sourceId:dp,kind:'adjustment',amountCents:-1000,feeCents:15,netCents:-1015,currency:'usd' as const,status:'available' as const},reinstatement={id:`txn_return_${dp}`,sourceId:dp,kind:'adjustment',amountCents:1000,feeCents:0,netCents:1000,currency:'usd' as const,status:'available' as const};
    const proof={id:dp,paymentId:pi,amountCents:1000,currency:'usd',status:'won',livemode:false,balances:[withdrawal,reinstatement]};
    try{
      assert.equal((await api(path,ids.admin,'POST',request)).status,202);
      const payload=JSON.stringify(received),response=await fetch(`${origin}/api/webhooks/stripe`,{method:'POST',headers:{'content-type':'application/json','stripe-signature':stripe.webhooks.generateTestHeaderString({payload,secret:'whsec_fixture'})},body:payload});assert.equal(response.status,202);await processWebhookInbox();
      assert.equal((await api('/admin/financial-holds',ids.driver)).status,403);
      let hold=(await db.select().from(financialHoldsTable).where(eq(financialHoldsTable.id,holdId)))[0];assert.equal(hold.active,true);
      await processStripeEvent(received);await processStripeEvent(event('evt_dispute_old','under_review',now-10));
      assert.equal((await db.select().from(financialHoldsTable).where(eq(financialHoldsTable.id,holdId)))[0].version,hold.version);
      assert.equal((await api(path,ids.admin,'POST',{...request,id:randomUUID()})).status,409);
      const [payout]=await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id));assert.equal((await api(`/admin/payouts/${payout.id}/transfer`,ids.admin,'POST')).status,409);
      let attemptedHeld=false;await processFinancialOperation(async job=>{if(job.id===`partial_refund:${request.id}`)attemptedHeld=true;throw new Error('Unrelated fixture work retains retry state');});assert.equal(attemptedHeld,false);
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,`partial_refund:${request.id}`)))[0].attempts,0);
      const heldJobId=`partial_refund:${request.id}`;
      await db.update(financialOperationsTable).set({state:'processing',firstAttemptAt:new Date(Date.now()-1000),leaseExpiresAt:new Date(0),leaseToken:randomUUID(),attempts:1}).where(eq(financialOperationsTable.id,heldJobId));
      try {
        await assert.rejects(() => reconcileFinancialOperation(heldJobId, actor, async () => {
          await db.update(profilesTable).set({ role: "driver" }).where(eq(profilesTable.id, actor.id));
          return { id: `re_after_hold_${request.id}`, status: "pending" };
        }), (error: any) => error?.status === 403);
      } finally { await db.update(profilesTable).set({ role: actor.role }).where(eq(profilesTable.id, actor.id)); }
      assert.equal((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id,heldJobId)))[0].state, 'processing');
      const recovered = await reconcileFinancialOperation(heldJobId, actor, async job => {
        assert.equal(job.id, heldJobId);
        return { id: `re_after_hold_${request.id}`, status: "requires_action" };
      });
      assert.equal(recovered.state, "pending");
      assert.equal(recovered.completedAt, null);
      assert.equal((await db.select().from(partialRefundsTable)
        .where(eq(partialRefundsTable.id, request.id)))[0].status, "requires_action");
      assert.equal((await db.select().from(financialHoldsTable).where(eq(financialHoldsTable.id,holdId)))[0].active,true);

      let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),reading=new Promise<void>(r=>started=r);
      const pending=reconcileDispute(holdId,actor,'Provider evidence review with concurrent update',async()=>{started();await gate;return proof;});await reading;
      await processStripeEvent(event('evt_dispute_new','under_review',now+1));release();await assert.rejects(()=>pending,/changed during/);
      assert.equal((await db.select().from(providerBalanceEntriesTable).where(eq(providerBalanceEntriesTable.orderId,order.id))).length,0);
      await assert.rejects(()=>reconcileDispute(holdId,actor,'Reject mismatched evidence',async()=>({...proof,currency:'eur'})));
      const [beforeRevocation] = await db.select().from(financialHoldsTable).where(eq(financialHoldsTable.id, holdId));
      try {
        await assert.rejects(() => reconcileDispute(holdId, actor, "Reject authority revoked during dispute evidence read", async () => {
          await db.update(profilesTable).set({ role: "driver" }).where(eq(profilesTable.id, actor.id));
          return proof;
        }), (error: any) => error?.status === 403);
      } finally { await db.update(profilesTable).set({ role: actor.role }).where(eq(profilesTable.id, actor.id)); }
      assert.deepEqual((await db.select().from(financialHoldsTable).where(eq(financialHoldsTable.id, holdId)))[0], beforeRevocation);
      assert.equal((await db.select().from(providerBalanceEntriesTable).where(eq(providerBalanceEntriesTable.orderId,order.id))).length, 0);
      const lost=await reconcileDispute(holdId,actor,'Record settled loss while owner reviews',async()=>({...proof,status:'lost',balances:[withdrawal]}));assert.equal(lost.active,true);
      const won=await reconcileDispute(holdId,actor,'Verify settled withdrawal and reinstatement',async()=>proof);assert.equal(won.active,false);assert.ok(won.releasedAt);
      await reconcileDispute(holdId,actor,'Idempotent provider evidence review',async()=>proof);
      const balances=await db.select().from(providerBalanceEntriesTable).where(eq(providerBalanceEntriesTable.orderId,order.id));assert.equal(balances.length,2);
      const journals=await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId,order.id));assert.equal(journals.filter(j=>j.kind==='dispute').length,2);
      const id=`partial_refund:${request.id}`;await db.update(financialOperationsTable).set({createdAt:new Date(0),nextAttemptAt:new Date(0)}).where(eq(financialOperationsTable.id,id));
      await processFinancialOperation(async job=>{assert.equal(job.id,id);return{id:`re_after_hold_${request.id}`,status:'succeeded'};});assert.equal((await db.select().from(partialRefundsTable).where(eq(partialRefundsTable.id,request.id)))[0].status,'succeeded');
      const canceledRequest = { ...request, id: randomUUID() };
      assert.equal((await api(path, ids.admin, "POST", canceledRequest)).status, 202);
      const cancelJobId = `partial_refund:${canceledRequest.id}`;
      await db.update(financialOperationsTable).set({ state: "reconciliation" })
        .where(eq(financialOperationsTable.id, cancelJobId));
      const canceled = await reconcileFinancialOperation(cancelJobId, actor, async () => ({
        id: `re_canceled_${canceledRequest.id}`, status: "canceled",
      }));
      assert.equal(canceled.state, "failed");
      assert.equal(canceled.errorCode, "PROVIDER_REJECTED");
      assert.ok(canceled.completedAt);
      assert.equal((await db.select().from(partialRefundsTable)
        .where(eq(partialRefundsTable.id, canceledRequest.id)))[0].status, "canceled");
      assert.equal((await db.select().from(ledgerTransactionsTable)
        .where(eq(ledgerTransactionsTable.id, cancelJobId))).length, 0);
    }finally{process.env.PAYMENT_PROVIDER='sandbox';delete process.env.STRIPE_SECRET_KEY;delete process.env.STRIPE_WEBHOOK_SECRET;await api('/driver/availability',driver,'PUT',{available:false});}
  });
  await t.test("signed fixture payment through dispatch and delivery reconciles exact immutable charge evidence", async () => {
    const order = await create();
    const pi = `pi_reconcile_${order.id}`, ch = `ch_${order.id}`, id = `txn_charge_${order.id}`;
    const session = `cs_reconcile_${order.id}`, eventId = `evt_reconcile_${order.id}`;
    const fixturePriority = new Date("1900-01-01T00:00:00Z");
    const originalWebhook = process.env.STRIPE_WEBHOOK_SECRET;
    await db.update(paymentsTable).set({ provider: "stripe_test" }).where(eq(paymentsTable.orderId, order.id));
    process.env.PAYMENT_PROVIDER = "stripe_test";
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
    try {
      const checkout = await api(`/orders/${order.id}/checkout`, ids.customer, "POST");
      assert.equal(checkout.status, 202);
      await db.update(financialOperationsTable).set({ createdAt: fixturePriority, nextAttemptAt: fixturePriority })
        .where(eq(financialOperationsTable.id, checkout.data.operationId));
      assert.equal(await processFinancialOperation(async (job) => {
        assert.equal(job.id, checkout.data.operationId);
        return { id: session, status: "open" };
      }), true);
      const payload = JSON.stringify({
        id: eventId, type: "checkout.session.completed", livemode: false,
        data: { object: {
          id: session, payment_status: "paid", payment_intent: pi, currency: "usd",
          metadata: { orderId: order.id }, client_reference_id: order.id, amount_total: order.totalCents,
        } },
      });
      const stripe = new Stripe("sk_test_fixture");
      const ingest = await fetch(`${origin}/api/webhooks/stripe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_fixture" }),
        },
        body: payload,
      });
      assert.equal(ingest.status, 202);
      await db.update(webhookInboxTable).set({ receivedAt: fixturePriority }).where(eq(webhookInboxTable.id, eventId));
      assert.equal(await processWebhookInbox(), true);
      assert.equal((await db.select().from(webhookInboxTable).where(eq(webhookInboxTable.id, eventId)))[0].state, "processed");
      const [payment] = await db.select().from(paymentsTable).where(eq(paymentsTable.orderId, order.id));
      assert.equal(payment.status, "succeeded");
      assert.equal(payment.providerPaymentId, pi);
    } finally {
      process.env.PAYMENT_PROVIDER = "sandbox";
      delete process.env.STRIPE_SECRET_KEY;
      if (originalWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = originalWebhook;
    }
    for (const status of ["accepted", "preparing", "ready_for_pickup"]) {
      assert.equal((await api(`/orders/${order.id}`, ids.restaurant, "PATCH", { status })).status, 200);
    }
    const courier = randomUUID();
    await db.insert(profilesTable).values({
      id: courier, clerkUserId: courier, displayName: "Reconciled delivery fixture", role: "driver", driverApproved: true,
    });
    assert.equal((await goOnline(courier)).status, 200);
    const assignment = await api(`/admin/orders/${order.id}/assignment`, ids.admin, "POST", {
      driverProfileId: courier, expectedDriverProfileId: null, expectedAssignedAt: null,
      reason: "Assign the local reconciliation fixture",
    });
    assert.equal(assignment.status, 200);
    assert.equal(assignment.data.driverProfileId, courier);
    assert.equal((await api(`/driver/orders/${order.id}/arrive`, courier, "POST")).status, 200);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);
    const handoff = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
    assert.equal(handoff.status, 200);
    assert.equal((await api(`/driver/orders/${order.id}/deliver`, courier, "POST", { code: handoff.data.code })).status, 200);
    assert.equal((await api(`/orders/${order.id}`, ids.customer)).data.status, "delivered");
    assert.equal((await api("/driver/availability", courier, "PUT", { available: false })).status, 200);
    const [actor]=await db.select().from(profilesTable).where(eq(profilesTable.id,ids.admin));
    const [historical] = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id));
    await db.update(ordersTable).set({ addressSnapshot: { ...historical.addressSnapshot, city: 'Kingston', postalCode: '37763' } }).where(eq(ordersTable.id, order.id));
    // New coverage rules must not prevent financial reconciliation of a prior payment.
    const proof={id:pi,amountReceived:order.totalCents,currency:'usd',livemode:false,status:'succeeded',chargeId:ch,chargePaymentId:pi,chargeAmount:order.totalCents,chargePaid:true,balance:{id,sourceId:ch,kind:'charge',amountCents:order.totalCents,feeCents:100,netCents:order.totalCents-100,currency:'usd' as const,status:'available' as const}};
    assert.equal((await api(`/admin/orders/${order.id}/reconcile-payment`,ids.customer,'POST',{reason:'Unauthorized provider reconciliation'})).status,403);
    for(const invalid of [{...proof,livemode:true},{...proof,amountReceived:1},{...proof,chargePaymentId:'pi_wrong'},{...proof,balance:{...proof.balance,sourceId:'ch_other'}},{...proof,balance:{...proof.balance,feeCents:-1,netCents:proof.amountReceived+1}},{...proof,balance:{...proof.balance,netCents:1}},{...proof,balance:{...proof.balance,status:'pending'}}])await assert.rejects(()=>reconcilePayment(order.id,actor,'Reject inconsistent provider data',async()=>invalid as any));
    const snapshots = async () => ({
      audits: await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id)),
      payments: await db.select().from(paymentsTable).where(eq(paymentsTable.orderId,order.id)),
      orders: await db.select().from(ordersTable).where(eq(ordersTable.id,order.id)),
      balances: await db.select().from(providerBalanceEntriesTable).where(eq(providerBalanceEntriesTable.orderId,order.id)),
      journals: await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId,order.id)),
    });
    const beforeWait = await snapshots();
    const paymentPath = `/orders/${order.id}/payment`;
    const balancesPath = `/admin/orders/${order.id}/provider-balances`;
    const verificationPath = `/admin/orders/${order.id}/payment-verification`;
    const previewPath = `/admin/orders/${order.id}/payment-reconciliation-preview`;
    const missingProfile = randomUUID();
    async function inspectWithOwners(owners: string, user: string | null, path = verificationPath) {
      const previous = process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = owners;
      try {
        const response = await fetch(`${origin}/api${path}`, {
          headers: user ? { "x-test-user": user } : {},
        });
        return { status: response.status, cache: response.headers.get("cache-control"), data: await response.json() };
      } finally {
        if (previous === undefined) delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
        else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = previous;
      }
    }
    assert.equal((await inspectWithOwners(ids.admin, null)).status, 401);
    assert.equal((await inspectWithOwners(ids.admin, ids.customer)).status, 403);
    assert.equal((await inspectWithOwners("", ids.admin)).status, 403);
    for (const unqualified of [ids.customer, missingProfile]) {
      assert.equal((await inspectWithOwners(unqualified, unqualified)).status, 403);
    }
    assert.equal((await db.select().from(profilesTable).where(eq(profilesTable.clerkUserId, missingProfile))).length, 0);
    assert.equal((await db.select().from(profilesTable).where(eq(profilesTable.id, ids.customer)))[0].role, "customer");
    const inspection = await inspectWithOwners(ids.admin, ids.admin);
    assert.deepEqual(inspection, { status: 200, cache: "no-store", data: {
      orderId: order.id,
      payment: { provider: "stripe_test", paymentIntentId: pi, amountCents: order.totalCents, currency: "USD", status: "succeeded" },
      charges: [],
    } });
    assert.equal((await inspectWithOwners(ids.admin, ids.admin, `/admin/orders/${randomUUID()}/payment-verification`)).status, 404);
    assert.equal((await inspectWithOwners(ids.admin, null, previewPath)).status, 401);
    assert.equal((await inspectWithOwners(ids.admin, ids.customer, previewPath)).status, 403);
    assert.equal((await inspectWithOwners("", ids.admin, previewPath)).status, 403);
    assert.equal((await inspectWithOwners(missingProfile, missingProfile, previewPath)).status, 403);
    const previousOwners = process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
    process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = ids.admin;
    try {
      const request = await inspectWithOwners(ids.admin, ids.admin, previewPath);
      assert.equal(request.status, 503, "The real route reaches provider configuration only for the owner");
      assert.equal(request.cache, "no-store");
      const preview = await inspectOriginalTestCharge(order.id, ids.admin, async paymentId => {
        assert.equal(paymentId, pi);
        return proof;
      });
      assert.deepEqual(preview, {
        orderId: order.id, paymentIntentId: pi, chargeId: ch, balanceTransactionId: id,
        amountCents: order.totalCents, feeCents: 100, netCents: order.totalCents - 100,
        currency: "usd", availability: "available",
      });
      await assert.rejects(() => inspectOriginalTestCharge(order.id, ids.admin,
        async () => ({ ...proof, balance: { ...proof.balance, sourceId: "ch_other" } })),
        (error: any) => error?.status === 409);
      await assert.rejects(() => inspectOriginalTestCharge(order.id, ids.admin, async () => {
        delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
        return proof;
      }), (error: any) => error?.status === 403);
    } finally {
      if (previousOwners === undefined) delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = previousOwners;
    }
    assert.deepEqual(await snapshots(), beforeWait, "Stripe evidence preview must leave financial records intact");
    const saved = await api(paymentPath, ids.admin);
    assert.equal(saved.status, 200);
    assert.equal(saved.data.payment.orderId, order.id);
    assert.equal(saved.data.payment.provider, "stripe_test");
    assert.equal(saved.data.payment.providerPaymentId, pi);
    assert.equal(saved.data.payment.checkoutSessionId, session);
    assert.equal(saved.data.payment.amountCents, order.totalCents);
    assert.equal(saved.data.payment.currency, "USD");
    assert.equal(saved.data.payment.status, "succeeded");
    assert.equal((await api(paymentPath, ids.other)).status, 403);
    assert.deepEqual(await api(balancesPath, ids.admin), { status: 200, data: [] });
    assert.deepEqual(await snapshots(), beforeWait, "Inspecting a paid order must leave settlement open");

    for (const revoked of [{ role: "driver" }, { isActive: false }] as const) {
      try {
        await assert.rejects(() => reconcilePayment(order.id, actor, "Reject authorization revoked during provider read", async () => {
          await db.update(profilesTable).set(revoked).where(eq(profilesTable.id, actor.id));
          return proof;
        }), (error: any) => error?.status === 403);
      } finally {
        await db.update(profilesTable).set({ role: actor.role, isActive: actor.isActive }).where(eq(profilesTable.id, actor.id));
      }
      assert.deepEqual(await snapshots(), beforeWait, "Revoked authority must not create reconciliation evidence, journal or audit entries");
    }
    for (const status of ['pending', 'unknown']) {
      await assert.rejects(() => reconcilePayment(order.id, actor, 'Preserve paid delivery while evidence waits', async () => ({ ...proof, balance: { ...proof.balance, status } } as any)), error => error instanceof ProviderEvidenceError && error.code === (status === 'pending' ? 'STRIPE_BALANCE_PENDING' : 'STRIPE_BALANCE_INVALID'));
      assert.deepEqual(await snapshots(), beforeWait);
    }
    for (const code of ['STRIPE_BALANCE_MISSING', 'STRIPE_BALANCE_PENDING'] as const) {
      await assert.rejects(() => reconcilePayment(order.id, actor, 'Missing provider evidence leaves records unchanged', async () => { throw new ProviderEvidenceError(code, 'Fixture provider evidence is not ready'); }));
      assert.deepEqual(await snapshots(), beforeWait);
    }
    const [first, concurrent] = await Promise.all([
      reconcilePayment(order.id, actor, "Verify original settled charge and fees", async () => proof),
      reconcilePayment(order.id, actor, "Concurrent retry of the same original charge", async () => proof),
    ]);
    assert.equal(first.feeCents, 100);
    assert.equal(first.netCents, order.totalCents - 100);
    assert.deepEqual(concurrent, first);
    const firstReconciliation = await snapshots();
    assert.equal(firstReconciliation.audits.length, beforeWait.audits.length + 1);
    assert.deepEqual(await reconcilePayment(order.id,actor,'Replay original settled charge evidence',async()=>proof), first);
    assert.deepEqual(await snapshots(), firstReconciliation, "Replaying a reconciliation must not append another audit entry");
    const entries=await db.select().from(providerBalanceEntriesTable).where(eq(providerBalanceEntriesTable.orderId,order.id));assert.equal(entries.length,1);
    const journals=await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId,order.id));assert.equal(journals.filter(j=>j.kind==='provider_fee').length,1);
    const afterReconciliation = await snapshots();
    process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = ids.admin;
    try {
      const changedProof = { ...proof, balance: { ...proof.balance, feeCents: 101, netCents: order.totalCents - 101 } };
      for (const verify of [
        () => inspectOriginalTestCharge(order.id, ids.admin, async () => changedProof),
        () => reconcilePayment(order.id, actor, "Reject changed immutable fee evidence", async () => changedProof),
      ]) {
        await assert.rejects(verify, (error: any) => error?.status === 409 &&
          error.message === "Provider balance entry conflicts with its immutable record");
      }
      assert.deepEqual(await snapshots(), afterReconciliation);
    } finally {
      if (previousOwners === undefined) delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
      else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = previousOwners;
    }
    const recovered = await api(balancesPath, ids.admin);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.length, 1);
    assert.equal(recovered.data[0].orderId, order.id);
    assert.equal(recovered.data[0].id, proof.balance.id);
    assert.equal(recovered.data[0].sourceId, proof.chargeId);
    assert.equal(recovered.data[0].kind, "charge");
    assert.equal(recovered.data[0].amountCents, proof.balance.amountCents);
    assert.equal(recovered.data[0].feeCents, proof.balance.feeCents);
    assert.equal(recovered.data[0].netCents, proof.balance.netCents);
    assert.equal(recovered.data[0].currency, proof.balance.currency);
    assert.equal((await api(balancesPath, ids.customer)).status, 403);
    assert.equal((await api(balancesPath, null)).status, 401);
    const inspectedCharge = await inspectWithOwners(ids.admin, ids.admin);
    assert.equal(inspectedCharge.status, 200);
    assert.equal(inspectedCharge.data.payment.paymentIntentId, pi);
    assert.deepEqual(inspectedCharge.data.charges, [{
      balanceTransactionId: id, chargeId: ch, amountCents: order.totalCents,
      feeCents: 100, netCents: order.totalCents - 100, currency: "usd",
      recordedAt: entries[0].recordedAt.toISOString(),
      feeJournal: { id: `provider_fee:${id}`, amountCents: 100, postedAt: journals.find(journal => journal.kind === "provider_fee")!.createdAt.toISOString() },
    }]);
    assert.deepEqual(await snapshots(), afterReconciliation, "Reading recorded evidence must leave financial records intact");
    const ledger = await api(`/admin/ledger?orderId=${order.id}`, ids.admin);
    assert.equal(ledger.status, 200);
    assert.equal(ledger.data.balanced, true);
    assert.equal(Number(ledger.data.missingPaymentBaselines), 0);
    const feeJournal = ledger.data.journals.find((entry: { kind: string }) => entry.kind === "provider_fee");
    assert.deepEqual(feeJournal.lines.map(({ account, amountCents }: { account: string; amountCents: number }) => [account, amountCents]),
      [["platform_cash", -100], ["provider_fee", 100]]);
    const earnings = await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id));
    assert.equal(earnings.length, 2);
    assert.equal(earnings.find((entry) => entry.kind === "driver")?.recipientProfileId, courier);
    await assert.rejects(()=>reconcilePayment(order.id,actor,'Reject conflicting immutable fee evidence',async()=>({...proof,balance:{...proof.balance,feeCents:101,netCents:order.totalCents-101}})));
    await assert.rejects(() => reconcilePayment(order.id, actor, "Reject a second original charge journal", async () => ({
      ...proof, balance: { ...proof.balance, id: "txn_conflicting_original" },
    })), /different original charge balance transaction/);
    assert.deepEqual(await snapshots(), afterReconciliation);
    await assert.rejects(engine.exec(`UPDATE provider_balance_entries SET fee_cents=1 WHERE id='${id}'`));await assert.rejects(engine.exec(`DELETE FROM provider_balance_entries WHERE id='${id}'`));await assert.rejects(engine.exec('TRUNCATE provider_balance_entries'));
  });

  await t.test("support conversations preserve private append-only history, safe retries, reopening and stable pagination",async()=>{
    const id=randomUUID(),created=await api('/support/cases',ids.customer,'POST',{id,category:'delivery',subject:'Delivery support follow up',message:'Initial private delivery issue details'});assert.equal(created.status,201);
    const path=`/support/cases/${id}/messages`,reply={id:randomUUID(),version:1,message:'Please update the recovery plan'};
    assert.equal((await api(path,null)).status,401);assert.equal((await api(path,ids.other)).status,404);assert.equal((await api(path,ids.driver,'POST',reply)).status,404);
    const retries=await Promise.all([api(path,ids.customer,'POST',reply),api(path,ids.customer,'POST',reply)]);assert.deepEqual(retries.map(r=>r.status),[201,201]);
    assert.equal((await api(path,ids.customer,'POST',{...reply,message:'Conflicting content'})).status,409);
    const races=await Promise.all([api(path,ids.customer,'POST',{id:randomUUID(),version:2,message:'First concurrent follow up'}),api(path,ids.admin,'POST',{id:randomUUID(),version:2,message:'Operator concurrent follow up'})]);assert.deepEqual(races.map(r=>r.status).sort(),[201,409]);
    assert.equal((await api(`/admin/support/cases/${id}`,ids.admin,'PATCH',{version:3,status:'resolved',resolution:'Operations recorded the full recovery decision'})).status,200);
    let page=await api(path,ids.customer);assert.equal(page.data.case.status,'resolved');assert.ok(page.data.messages.some((m:any)=>m.kind==='decision'&&m.body.includes('full recovery decision')));
    const reopened=await api(path,ids.customer,'POST',{id:randomUUID(),version:4,message:'The issue remains unresolved; please reopen'});assert.equal(reopened.status,201);
    const [entry]=await db.select().from(supportCasesTable).where(eq(supportCasesTable.id,id));assert.equal(entry.status,'open');assert.equal(entry.resolution,null);
    let version=reopened.data.caseVersion;
    for(let i=0;i<31;i++){const sent=await api(path,ids.customer,'POST',{id:randomUUID(),version,message:`Pagination follow up message ${i}`});assert.equal(sent.status,201);version=sent.data.caseVersion;}
    page=await api(path,ids.admin);assert.equal(page.status,200);assert.equal(page.data.messages.length,30);assert.ok(page.data.nextBeforeVersion);
    const older=await api(`${path}?beforeVersion=${page.data.nextBeforeVersion}`,ids.customer);assert.equal(older.data.nextBeforeVersion,null);
    const messages=[...older.data.messages,...page.data.messages];assert.equal(messages.length,35);assert.equal(new Set(messages.map((m:any)=>m.id)).size,35);
    for(let i=1;i<messages.length;i++)assert.ok(messages[i].caseVersion>messages[i-1].caseVersion);
    assert.ok(messages.some((m:any)=>m.kind==='decision'&&m.body.includes('full recovery decision')));
    const notices=await db.select().from(notificationsTable).where(eq(notificationsTable.eventKey,`support.reply:${reply.id}`));assert.equal(notices.length,1);
    await assert.rejects(engine.exec(`UPDATE support_messages SET body='rewritten' WHERE id='${reply.id}'`));await assert.rejects(engine.exec(`DELETE FROM support_messages WHERE id='${reply.id}'`));await assert.rejects(engine.exec('TRUNCATE support_messages'));
  });

  await t.test("database-clock handoff expiry blocks expired codes and concurrent delivery retries create earnings once", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Handoff clock fixture", role: "driver", driverApproved: true });
    const realNow = Date.now;
    for (const offset of [3600000, -3600000]) {
      const order = await create(); await ready(order.id);
      try {
        Date.now = process.env.TEST_DATABASE_URL ? () => realNow() + offset : realNow;
        assert.equal((await goOnline(courier)).status, 200);
        assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 201);
        assert.equal((await api(`/driver/orders/${order.id}/arrive`, courier, "POST")).status, 200);
        assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);
        const proofPath = `/orders/${order.id}/delivery-code`;
        const deliveryPath = `/driver/orders/${order.id}/deliver`;
        const issued = await api(proofPath, ids.customer, "POST");
        assert.equal(issued.status, 200);
        assert.ok(Math.abs(Date.parse(issued.data.expiresAt) - realNow() - 15 * 60000) < 30000);
        await db.update(deliveriesTable).set({ handoffExpiresAt: sql`clock_timestamp()-interval '1 minute'` }).where(eq(deliveriesTable.orderId, order.id));
        assert.equal((await api(deliveryPath, courier, "POST", { code: issued.data.code })).status, 400);
        assert.equal((await api(`/orders/${order.id}`, ids.customer)).data.status, "out_for_delivery");
        assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id))).length, 0);
        const renewed = await api(proofPath, ids.customer, "POST");
        assert.equal(renewed.status, 200);
        const attempts = await Promise.all([api(deliveryPath, courier, "POST", { code: renewed.data.code }), api(deliveryPath, courier, "POST", { code: renewed.data.code })]);
        assert.deepEqual(attempts.map(r => r.status), [200, 200]);
        const [delivery] = await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId, order.id));
        assert.equal(delivery.status, "delivered");
        assert.ok(Math.abs(delivery.deliveredAt!.getTime() - realNow()) < 30000);
        assert.equal(delivery.deliveredAt!.getTime(), delivery.proofConfirmedAt!.getTime());
        assert.equal(delivery.handoffHash, null);
        const events = await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId, order.id));
        assert.equal(events.filter(e => e.toStatus === "delivered").length, 1);
        assert.equal((await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id))).length, 2);
      } finally {
        Date.now = realNow;
      }
    }
  });
  await t.test("dispatch uses database time for presence, optional offers and assignments; future/stale heartbeats require explicit reconnect", async () => {
    const courier = randomUUID();
    await db.insert(profilesTable).values({ id: courier, clerkUserId: courier, displayName: "Clock fixture", role: "driver", driverApproved: true });
    const order = await create(); await ready(order.id);
    const realNow = Date.now;
    const declinePath = `/driver/orders/${order.id}/decline-offer`;
    const assignment = { driverProfileId: courier, expectedDriverProfileId: null, expectedAssignedAt: null, reason: "Dispatch database-clock regression fixture" };
    try {
      for (const offset of [3600000, -3600000]) {
        // Only real PostgreSQL has a clock independent from the JS host. The
        // local PGlite lane still verifies all freshness and recovery behavior.
        Date.now = process.env.TEST_DATABASE_URL ? () => realNow() + offset : realNow;
        assert.equal((await api("/driver/availability", courier, "PUT", { available: true })).status, 200);
        assert.equal((await api("/driver/availability", courier)).data.online, true);
        assert.equal((await api("/driver/offers", courier)).status, 409);
        assert.equal((await api("/driver/heartbeat", courier, "POST")).status, 200);
        assert.equal((await api("/driver/location", courier, "POST", { latitude: 35.87, longitude: -84.68, accuracyMeters: 5, observedAt: new Date(realNow()).toISOString() })).status, 200);
        assert.ok((await api("/driver/offers", courier)).data.some((o: any) => o.orderId === order.id));
        const declined = await api(declinePath, courier, "POST", {});
        assert.equal(declined.status, 200);
        assert.ok(Math.abs(Date.parse(declined.data.expiresAt) - realNow() - 15 * 60000) < 30000);
        assert.equal((await api(declinePath, courier, "DELETE", { expectedDeclineId: declined.data.declineId })).status, 200);
        const assigned = await api(`/admin/orders/${order.id}/assignment`, ids.admin, "POST", assignment);
        assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
        assert.ok(Math.abs(Date.parse(assigned.data.assignedAt) - realNow()) < 30000);
        assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 201);
        assert.equal((await api(`/driver/orders/${order.id}/release`, courier, "POST")).status, 200);
        for (const interval of [sql`interval '10 minutes'`, sql`interval '-2 minutes'`]) {
          await db.update(driverPresenceTable).set({ heartbeatAt: sql`clock_timestamp()+${interval}` }).where(eq(driverPresenceTable.profileId, courier));
          assert.equal((await api("/driver/availability", courier)).data.online, false);
          assert.equal((await api("/driver/offers", courier)).status, 409);
          assert.equal((await api("/driver/heartbeat", courier, "POST")).status, 409);
          assert.equal((await api(declinePath, courier, "POST", {})).status, 409);
          assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 409);
          assert.equal((await api(`/admin/orders/${order.id}/assignment`, ids.admin, "POST", assignment)).status, 409);
          const dispatch = await api("/admin/dispatch", ids.admin);
          assert.equal(dispatch.data.drivers.find((d: any) => d.profileId === courier).online, false);
        }
        assert.equal((await goOnline(courier)).status, 200);
        assert.equal((await api("/driver/availability", courier)).data.online, true);
      }
    } finally {
      Date.now = realNow;
      await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close isolated database-clock regression order" });
    }
  });
  await t.test("driver offer declines persist per courier, expire, fence stale reconsideration and serialize with claim/dispatch",async()=>{
    const couriers=[randomUUID(),randomUUID()];
    for(let i=0;i<couriers.length;i++)await db.insert(profilesTable).values({id:couriers[i],clerkUserId:couriers[i],displayName:`Decline fixture ${i}`,role:'driver',driverApproved:true});
    const order=await create();await ready(order.id);const path=`/driver/orders/${order.id}/decline-offer`;
    assert.equal((await api(path,ids.customer,'POST',{})).status,403);
    assert.equal((await api(path,couriers[0],'POST',{})).status,409);
    for(const courier of couriers)assert.equal((await goOnline(courier)).status,200);
    const replies=await Promise.all([api(path,couriers[0],'POST',{}),api(path,couriers[0],'POST',{})]);
    assert.ok(replies.every(reply=>reply.status===200));assert.equal(replies[0].data.declineId,replies[1].data.declineId);
    assert.equal((await api('/driver/offers',couriers[0])).data.some((offer:any)=>offer.orderId===order.id),false);
    const declined=await api('/driver/offers?declined=true',couriers[0]);const entry=declined.data.find((offer:any)=>offer.orderId===order.id);
    assert.equal(entry.declineId,replies[0].data.declineId);assert.equal('deliveryAddress' in entry,false);
    assert.equal((await api('/driver/offers',couriers[1])).data.some((offer:any)=>offer.orderId===order.id),true);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,couriers[0],'POST')).status,409);
    const assigned=await api(`/admin/orders/${order.id}/assignment`,ids.admin,'POST',{driverProfileId:couriers[0],expectedDriverProfileId:null,expectedAssignedAt:null,reason:'Dispatch respects a courier declined offer'});
    assert.equal(assigned.status,409);assert.match(assigned.data.error,/declined/);
    await api(path,couriers[1],'DELETE',{expectedDeclineId:entry.declineId});
    assert.equal((await api('/driver/offers?declined=true',couriers[0])).data.some((offer:any)=>offer.orderId===order.id),true);
    assert.equal((await api(path,couriers[0],'DELETE',{expectedDeclineId:randomUUID()})).status,409);
    assert.equal((await api(path,couriers[0],'DELETE',{expectedDeclineId:entry.declineId})).status,200);
    const renewed=await api(path,couriers[0],'POST',{});assert.notEqual(renewed.data.declineId,entry.declineId);
    assert.equal((await api(path,couriers[0],'DELETE',{expectedDeclineId:entry.declineId})).status,409);
    await db.update(driverOfferDeclinesTable).set({declinedAt:new Date(Date.now()-20*60000),expiresAt:new Date(Date.now()-60000)}).where(eq(driverOfferDeclinesTable.id,renewed.data.declineId));
    assert.equal((await api('/driver/offers',couriers[0])).data.some((offer:any)=>offer.orderId===order.id),true);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,couriers[0],'POST')).status,201);
    assert.equal((await api(path,couriers[0],'POST',{})).status,409);
    await api(`/driver/orders/${order.id}/release`,couriers[0],'POST',{reason:'Release declined-offer concurrency fixture before pickup'});
    const raceOrder=await create();await ready(raceOrder.id);
    const race=await Promise.all([api(`/driver/orders/${raceOrder.id}/decline-offer`,couriers[0],'POST',{}),api(`/driver/orders/${raceOrder.id}/claim`,couriers[0],'POST')]);
    assert.ok(race.map(result=>result.status).sort().join(',')==='200,409'||race.map(result=>result.status).sort().join(',')==='201,409');
    for(const created of [order,raceOrder])await api(`/orders/${created.id}/cancel`,ids.admin,'POST',{reason:'Finish declined-offer fixture and release delivery custody'});
    for(const courier of couriers)await api('/driver/availability',courier,'PUT',{available:false});
    const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,order.id));
    assert.equal(audits.filter(row=>row.action==='delivery.offer_declined').length,2);
    assert.equal(audits.filter(row=>row.action==='delivery.offer_reconsidered').length,1);
  });
  await t.test("customer and restaurant tracking follows actual assignment, arrival, pickup and proof-confirmed completion without leaking driver identity or stale GPS",async()=>{
    const drivers=[randomUUID(),randomUUID()];
    for(let i=0;i<drivers.length;i++){
      await db.insert(profilesTable).values({id:drivers[i],clerkUserId:drivers[i],displayName:`Tracking courier ${i+1}`,role:'driver',driverApproved:true});
      assert.equal((await goOnline(drivers[i])).status,200);
    }
    const order = await create();
    assert.ok(order.deliveryAddress.street1);
    const orderPath = `/orders/${order.id}`;
    const restaurantOrder = (await api("/orders/me", ids.restaurant)).data.find((entry: { id: string }) => entry.id === order.id);
    assert.equal(restaurantOrder.deliveryAddress, null);
    assert.equal((await api(orderPath, ids.restaurant)).data.deliveryAddress, null);
    assert.deepEqual((await api(orderPath, ids.customer)).data.deliveryAddress, order.deliveryAddress);
    assert.deepEqual((await api(orderPath, ids.admin)).data.deliveryAddress, order.deliveryAddress);
    await pay(order.id);
    for (const status of ["accepted", "preparing", "ready_for_pickup"]) {
      const update = await api(orderPath, ids.restaurant, "PATCH", { status });
      assert.equal(update.status, 200);
      assert.equal(update.data.deliveryAddress, null);
    }
    assert.equal((await api(`/driver/orders/${order.id}/claim`,drivers[0],'POST')).status,201);
    assert.equal((await api(`/driver/orders/${order.id}/arrive`,drivers[0],'POST')).status,200);
    assert.equal((await api(`/driver/orders/${order.id}/location`,drivers[0],'POST',{latitude:35.88,longitude:-84.51,accuracyMeters:8,observedAt:new Date()})).status,202);
    for(const actor of [ids.customer,ids.restaurant,ids.admin,drivers[0]]){
      const tracking=await api(`/orders/${order.id}/tracking`,actor);assert.equal(tracking.status,200);
      assert.equal(tracking.data.assignedDriver.displayName,'Tracking courier 1');assert.ok(tracking.data.arrivedAt);
      assert.equal(tracking.data.locationStatus,'current');assert.equal(tracking.data.location.latitude,35.88);
      assert.equal(JSON.stringify(tracking.data).includes('clerkUserId'),false);
    }
    const trackingPath = `/orders/${order.id}/tracking`;
    assert.equal((await api(trackingPath, ids.other)).status, 403);
    const revoked = await api(`/admin/drivers/${drivers[0]}/approval`, ids.admin, "PATCH", { approved: false });
    assert.equal(revoked.status, 200);
    const denied = await api(trackingPath, drivers[0]);
    assert.equal(denied.status, 403);
    assert.equal(denied.data.location, undefined);
    const customerAfterRevocation = await api(trackingPath, ids.customer);
    assert.equal(customerAfterRevocation.data.driverAssigned, true);
    assert.equal(customerAfterRevocation.data.location, null);
    assert.equal(customerAfterRevocation.data.locationStatus, "not_shared");

    await db.update(profilesTable).set({ driverApproved: true }).where(eq(profilesTable.id, drivers[0]));
    assert.equal((await goOnline(drivers[0])).status, 200);
    const locationAfterReconnect = await api(`/driver/orders/${order.id}/location`, drivers[0], "POST", {
      latitude: 35.88, longitude: -84.51, accuracyMeters: 8, observedAt: new Date(),
    });
    assert.equal(locationAfterReconnect.data.accepted, true);
    const [trackedDelivery]=await db.select().from(deliveriesTable).where(eq(deliveriesTable.orderId,order.id));
    await db.update(deliveryLocationsTable).set({observedAt:new Date(Date.now()-130000)}).where(eq(deliveryLocationsTable.deliveryId,trackedDelivery.id));
    const stale=await api(`/orders/${order.id}/tracking`,ids.restaurant);assert.equal(stale.data.locationStatus,'stale');assert.equal(stale.data.location,null);
    await pruneDriverLocations();
    assert.equal((await api(`/orders/${order.id}/tracking`, ids.restaurant)).data.locationStatus, "stale");
    await db.update(deliveryLocationsTable).set({ receivedAt: new Date(Date.now() - 16 * 60 * 1000) })
      .where(eq(deliveryLocationsTable.deliveryId, trackedDelivery.id));
    await pruneDriverLocations();
    assert.equal((await api(`/orders/${order.id}/tracking`, ids.restaurant)).data.locationStatus, "not_shared");
    assert.equal((await db.select().from(deliveryLocationsTable)
      .where(eq(deliveryLocationsTable.deliveryId, trackedDelivery.id))).length, 0);
    assert.equal((await api(`/driver/orders/${order.id}/release`,drivers[0],'POST',{reason:'Transfer this staging delivery to another eligible courier'})).status,200);
    assert.equal((await api(`/driver/orders/${order.id}/claim`,drivers[1],'POST')).status,201);
    const reassigned=await api(`/orders/${order.id}/tracking`,ids.restaurant);
    assert.equal(reassigned.data.assignedDriver.displayName,'Tracking courier 2');assert.equal(reassigned.data.arrivedAt,null);
    assert.equal(reassigned.data.locationStatus,'not_shared');
    assert.equal((await api(`/orders/${order.id}/tracking`,drivers[0])).status,403);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`,drivers[1],'POST')).status,200);
    assert.ok((await api(`/orders/${order.id}/tracking`,ids.customer)).data.pickedUpAt);
    const handoff=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');assert.equal(handoff.status,200);
    assert.equal((await api(`/driver/orders/${order.id}/deliver`,drivers[1],'POST',{code:handoff.data.code})).status,200);
    const ended=await api(`/orders/${order.id}/tracking`,ids.restaurant);
    assert.equal(ended.data.status,'delivered');assert.ok(ended.data.deliveredAt);assert.equal(ended.data.location,null);assert.equal(ended.data.locationStatus,'not_active');
    assert.equal((await api(orderPath, ids.restaurant)).data.deliveryAddress, null);
    const response=await fetch(`${origin}/api/orders/${order.id}/tracking`,{headers:{'x-test-user':ids.customer}});
    assert.equal(response.headers.get('cache-control'),'no-store');
    for(const driver of drivers)await api('/driver/availability',driver,'PUT',{available:false});
  });
  await t.test("only server-configured owners delegate administrators with audit, stale-role and custody guards; revocation preserves ordinary driver approval rules", async () => {
    const owner=`user_QADelegator${randomUUID().replaceAll('-','')}`;
    const previous=process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
    try {
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=owner;
      const ownerProfile=await api('/profiles/me',owner);assert.equal(ownerProfile.status,200);
      const versionFor=async(id:string)=>(await api('/admin/administrator-access',owner)).data.find((member:any)=>member.id===id).accessVersion;
      assert.equal((await api('/admin/administrator-access',ids.admin)).status,403);
      const staff=`user_QAStaff${randomUUID().replaceAll('-','')}`;
      const saved=await api('/profiles/me',staff,'POST',{role:'customer',displayName:'Dedicated staff fixture'});
      const path=`/admin/administrator-access/${saved.data.id}`;
      const grant={enabled:true,expectedRole:'customer',expectedVersion:await versionFor(saved.data.id),reason:'Owner approved a dedicated staging operator'};
      assert.equal((await api(path,null,'PUT',grant)).status,401);
      assert.equal((await api(path,ids.admin,'PUT',grant)).status,403);
      assert.equal((await api(path,staff,'PUT',grant)).status,403);
      assert.equal((await api(path,owner,'PUT',{...grant,reason:'short'})).status,400);
      const ownerRow = eq(profilesTable.id, ownerProfile.data.id);
      try {
        const suspended = await beforeMutationTransaction(
          () => api(path, owner, "PUT", grant),
          () => db.update(profilesTable).set({ isActive: false }).where(ownerRow),
        );
        assert.equal(suspended.status, 403);
        assert.equal((await api('/profiles/me', staff)).data.role, 'customer');
      } finally {
        await db.update(profilesTable).set({ isActive: true }).where(ownerRow);
      }
      assert.equal((await api(`/admin/administrator-access/${ownerProfile.data.id}`,owner,'PUT',{...grant,enabled:false,expectedRole:'admin'})).status,403);
      const results=await Promise.all([api(path,owner,'PUT',grant),api(path,owner,'PUT',grant)]);
      assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
      assert.equal((await api('/admin/profiles',staff)).status,200);
      assert.equal((await api('/driver/availability',staff)).data.approved,false);
      assert.equal((await api(path,staff,'PUT',{enabled:false,expectedRole:'admin',reason:'A delegated admin cannot manage administrator authority'})).status,403);
      assert.equal((await api(path,owner,'PUT',{enabled:false,expectedRole:'admin',expectedVersion:await versionFor(saved.data.id),reason:'Owner removed the temporary staging operator'})).data.role,'customer');
      assert.equal((await api(path,owner,'PUT',grant)).status,409); // Role returned to customer; the old version still cannot re-grant.
      assert.equal((await api('/admin/profiles',staff)).status,403);
      const rows=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,saved.data.id));
      assert.equal(rows.filter(row=>row.action==='administrator.access_granted').length,1);
      assert.equal(rows.filter(row=>row.action==='administrator.access_revoked').length,1);
      const active=await create();
      const blocked=await api(`/admin/administrator-access/${ids.customer}`,owner,'PUT',{...grant,expectedVersion:await versionFor(ids.customer)});
      assert.equal(blocked.status,409);assert.match(blocked.data.error,/Finish active/);
      await api(`/orders/${active.id}/cancel`,ids.customer,'POST',{reason:'Close administrator eligibility test order'});
      for(const approved of [false,true]){
        const subject=`user_QAStaffDriver${randomUUID().replaceAll('-','')}`;
        const member=await api('/profiles/me',subject,'POST',{role:'customer',displayName:'Staff driver enrollment fixture'});
        const permissionPath=`/admin/administrator-access/${member.data.id}`;
        assert.equal((await api(permissionPath,owner,'PUT',{...grant,expectedVersion:await versionFor(member.data.id)})).status,200);
        const application=await api('/driver/application',subject,'PUT',{phone:'+1 865 555 0199',vehicleMake:'Toyota',vehicleModel:'Corolla',vehicleYear:2022,licenseState:'TN',licenseExpiresOn:'2030-12-31',eligibilityAttested:true,insuranceAttested:true});
        assert.equal(application.status,200);
        if(approved)assert.equal((await api(`/admin/driver-applications/${member.data.id}/review`,owner,'POST',{version:application.data.version,approved:true,identityChecked:true,screeningChecked:true,insuranceChecked:true,note:'TEST external screening and insurance evidence checked'})).status,200);
        const revoked=await api(permissionPath,owner,'PUT',{enabled:false,expectedRole:'admin',expectedVersion:await versionFor(member.data.id),reason:'Remove administrator authority and retain driver application'});
        assert.equal(revoked.status,200);assert.equal(revoked.data.role,'driver');
        assert.equal((await api('/driver/availability',subject)).data.approved,approved);
        assert.equal((await api('/admin/profiles',subject)).status,403);
      }
    } finally {if(previous===undefined)delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=previous;}
  });
  await t.test("account settings are self-only, audited, race-safe and cannot change privileges; configured owners are protected before bootstrap", async () => {
    const subject=`user_QASettings${randomUUID().replaceAll('-','')}`;
    const created=await api('/profiles/me',subject,'POST',{displayName:'Account settings fixture',role:'customer'});
    assert.equal(created.status,201);
    const path='/profiles/me';
    assert.equal((await api(path,null,'PATCH',{displayName:'Changed',expectedDisplayName:created.data.displayName})).status,401);
    assert.equal((await api(path,subject,'PATCH',{displayName:'Changed',expectedDisplayName:created.data.displayName,role:'admin'})).status,400);
    assert.equal((await api(path,subject,'PATCH',{displayName:' ',expectedDisplayName:created.data.displayName})).status,400);
    const changes=await Promise.all(['First profile edit','Second profile edit'].map(displayName=>api(path,subject,'PATCH',{displayName,expectedDisplayName:created.data.displayName})));
    assert.deepEqual(changes.map(result=>result.status).sort(),[200,409]);
    const saved=await api(path,subject);assert.equal(saved.data.role,'customer');
    const audit=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,created.data.id));
    assert.equal(audit.filter(row=>row.action==='profile.settings_updated').length,1);
    await db.update(profilesTable).set({isActive:false}).where(eq(profilesTable.id,created.data.id));
    assert.equal((await api(path,subject,'PATCH',{displayName:'Suspended edit',expectedDisplayName:saved.data.displayName})).status,403);
    const owner=`user_QABefore${randomUUID().replaceAll('-','')}`;
    const [pending]=await db.insert(profilesTable).values({clerkUserId:owner,displayName:'Owner before bootstrap',role:'customer'}).returning();
    const previous=process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
    try {
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=owner;
      assert.equal((await api(`/admin/profiles/${pending.id}`,ids.admin,'PATCH',{isActive:false})).status,403);
      assert.equal((await api(`/admin/profiles/${pending.id}`,ids.admin,'PATCH',{role:'driver'})).status,403);
      const [unchanged]=await db.select().from(profilesTable).where(eq(profilesTable.id,pending.id));
      assert.equal(unchanged.isActive,true);assert.equal(unchanged.role,'customer');
      assert.equal((await api('/dashboard',owner)).data.role,'admin');
      assert.equal((await api(path,owner,'PATCH',{displayName:'Owner business name',expectedDisplayName:pending.displayName})).status,200);
    } finally {if(previous===undefined)delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=previous;}
  });
  await t.test("first owner sign-in bootstraps once and self-only access diagnostics work across private admission", async () => {
    const previous = process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;
    const previousDriver = process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS;
    const owner = `user_QAFirst${randomUUID().replaceAll('-','')}`;
    try {
      process.env.ROCOEATS_PRIVATE_STAGING = "true";
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS = owner;
      process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS = owner;
      assert.equal((await api('/session/access',null)).status,401);
      const member = await api('/session/access',ids.customer);
      assert.equal(member.status,200); assert.equal(member.data.ownerConfigured,true);
      assert.equal(member.data.ownerMatched,false); assert.equal(member.data.administrator,false);
      assert.equal((await api('/admin/profiles',ids.customer)).status,403);
      assert.equal((await api('/session/access',ids.customer,'POST',{})).status,403);
      assert.equal(JSON.stringify(member.data).includes(owner),false);
      assert.equal(JSON.stringify(member.data).includes(ids.customer),false);
      const visits = await Promise.all([api('/dashboard',owner),api('/profiles/me',owner)]);
      assert.ok(visits.every(result => result.status===200 && result.data.role==='admin'));
      const access = await api('/session/access',owner);
      assert.equal(access.data.superAdministrator,true);assert.equal(access.data.driver,true);
      assert.equal(access.data.ownerDriverMatched,true);
      assert.equal(access.data.profileStatus,'active');
      const [saved] = await db.select().from(profilesTable).where(eq(profilesTable.clerkUserId,owner));
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,saved.id));
      assert.equal(audits.filter(row=>row.action==='owner.bootstrap.granted').length,1);
      assert.equal((await api('/admin/profiles',owner)).status,200);
      assert.equal((await api('/driver/availability',owner)).data.ownerDriverAccess,true);
      await db.update(profilesTable).set({isActive:false}).where(eq(profilesTable.id,saved.id));
      const suspended = await api('/session/access',owner);
      assert.equal(suspended.data.profileStatus,'suspended');assert.equal(suspended.data.administrator,false);
      assert.equal(suspended.data.driver,false);
      assert.equal((await api('/dashboard',owner)).status,403);
    } finally {
      delete process.env.ROCOEATS_PRIVATE_STAGING;
      if(previous===undefined)delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=previous;
      if(previousDriver===undefined)delete process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS;else process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS=previousDriver;
    }
  });
  await t.test("server-configured owners bootstrap securely and deliver without self-approval; other admins and drivers cannot borrow access",async()=>{
    const previousDriver=process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS;
    const previous=process.env.LOCALEATS_ADMIN_CLERK_USER_IDS,ownerClerk=`user_QAOwner${randomUUID().replaceAll('-','')}`,otherClerk=`user_QAMember${randomUUID().replaceAll('-','')}`;
    process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=`  ${ownerClerk}  `;
    process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS=ownerClerk;
    let ownerId='';
    try{
      assert.equal((await api('/admin/profiles',null)).status,401);
      assert.equal((await api('/profiles/me',otherClerk,'POST',{displayName:'Fake client owner',role:'admin',ownerDriverAccess:true,clerkUserId:ownerClerk})).status,400);
      const ordinary=await api('/profiles/me',otherClerk,'POST',{displayName:'Ordinary member',role:'customer',driverApproved:true,isOwner:true,clerkUserId:ownerClerk});assert.equal(ordinary.status,201);assert.equal(ordinary.data.role,'customer');
      assert.equal((await api('/admin/profiles',otherClerk)).status,403);assert.equal((await goOnline(otherClerk)).status,403);
      const created=await api('/profiles/me',ownerClerk,'POST',{displayName:'Configured owner fixture',role:'customer'});assert.equal(created.status,201);assert.equal(created.data.role,'admin');ownerId=created.data.id;
      assert.equal((await api('/admin/profiles',ownerClerk)).status,200);
      let access=await api('/driver/availability',ownerClerk);assert.equal(access.data.ownerDriverAccess,true);assert.equal(access.data.approved,true);
      assert.equal((await api('/driver/application',ownerClerk)).data,null);
      assert.equal((await api("/driver/availability", ownerClerk, "PUT", { available: true })).status,200);
      assert.equal((await api('/driver/heartbeat',ownerClerk,'POST')).status,200);
      assert.equal((await api('/driver/location',ownerClerk,'POST',{latitude:35.8,longitude:-84.7,accuracyMeters:8,observedAt:new Date()})).status,200);
      const order=await create();await ready(order.id);
      assert.equal((await api(`/driver/orders/${order.id}/claim`,ownerClerk,'POST')).status,201);
      const second=await create();await ready(second.id);assert.equal((await api(`/driver/orders/${second.id}/claim`,ownerClerk,'POST')).status,409);
      const dispatch=await api('/admin/dispatch',ownerClerk);const ownerDriver=dispatch.data.drivers.find((d:any)=>d.profileId===ownerId);assert.equal(ownerDriver.approved,true);assert.equal(ownerDriver.status,'delivering');assert.equal('clerkUserId' in ownerDriver,false);
      assert.equal((await api(`/driver/orders/${order.id}/pickup`,ownerClerk,'POST')).status,200);
      assert.equal((await api(`/driver/orders/${order.id}/deliver`,ownerClerk,'POST')).status,400);
      const code=await api(`/orders/${order.id}/delivery-code`,ids.customer,'POST');assert.equal((await api(`/driver/orders/${order.id}/deliver`,ownerClerk,'POST',{code:code.data.code})).status,200);
      const earnings=await db.select().from(payoutsTable).where(eq(payoutsTable.orderId,order.id));assert.equal(earnings.find(p=>p.kind==='driver')?.recipientProfileId,ownerId);
      const assigned=await api(`/admin/orders/${second.id}/assignment`,ownerClerk,'POST',{driverProfileId:ownerId,expectedDriverProfileId:null,expectedAssignedAt:null,reason:'Owner delivery assignment without self review'});assert.equal(assigned.status,200);
      assert.equal((await api(`/driver/orders/${second.id}/release`,ownerClerk,'POST')).status,200);
      await api(`/orders/${second.id}/cancel`,ownerClerk,'POST',{reason:'End owner dispatch verification'});
      const application={phone:'+1 865 555 0199',vehicleMake:'Toyota',vehicleModel:'Corolla',vehicleYear:2022,licenseState:'TN',licenseExpiresOn:'2030-12-31',eligibilityAttested:true,insuranceAttested:true};
      const submitted=await api('/driver/application',ownerClerk,'PUT',application);assert.equal(submitted.status,200);assert.equal(submitted.data.status,'pending');assert.equal(submitted.data.reviewedBy,null);
      assert.equal((await api('/driver/availability',ownerClerk)).data.approved,true);
      await db.update(driverApplicationsTable).set({licenseExpiresOn:'2020-01-01'}).where(eq(driverApplicationsTable.profileId,ownerId));
      assert.equal((await api('/driver/availability',ownerClerk)).data.approved,false);assert.equal((await goOnline(ownerClerk)).status,403);
      await api('/driver/application',ownerClerk,'PUT',application);assert.equal((await goOnline(ownerClerk)).status,200);
      const [stored]=await db.select().from(profilesTable).where(eq(profilesTable.id,ownerId));assert.equal(stored.driverApproved,false);assert.equal(stored.role,'admin');
      const adminQueue=(await api('/admin/drivers',ownerClerk)).data.find((d:any)=>d.id===ownerId);assert.equal(adminQueue.ownerDriverAccess,true);
      const ownerDriverIds=process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS;process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS=ids.admin;
      assert.equal((await api('/driver/availability',ids.admin)).data.ownerDriverAccess,false);process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS=ownerDriverIds;
      assert.equal((await api('/driver/offers',ids.admin)).status,403);
      assert.equal((await api('/driver/availability',ids.unapproved,'PUT',{available:true,ownerDriverAccess:true})).status,400);
      const bootstrapAudits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,ownerId));assert.equal(bootstrapAudits.filter(a=>a.action==='owner.bootstrap.granted').length,1);
      process.env.LOCALEATS_ADMIN_CLERK_USER_IDS='';access=await api('/driver/availability',ownerClerk);assert.equal(access.data.ownerDriverAccess,false);assert.equal(access.data.approved,false);
      assert.equal((await api('/driver/heartbeat',ownerClerk,'POST')).status,403);assert.equal((await api('/admin/profiles',ownerClerk)).status,200);
    }finally{if(previousDriver===undefined)delete process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS;else process.env.ROCOEATS_OWNER_DRIVER_CLERK_USER_IDS=previousDriver;if(previous===undefined)delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=previous;if(ownerId)await db.update(driverPresenceTable).set({available:false}).where(eq(driverPresenceTable.profileId,ownerId));}
  });
  await t.test("owner bootstrap applies on protected APIs, serializes grants and does not reactivate suspended accounts",async()=>{
    const previous=process.env.LOCALEATS_ADMIN_CLERK_USER_IDS,activeClerk=`user_QABootstrap${randomUUID().replaceAll('-','')}`,inactiveClerk=`user_QASuspended${randomUUID().replaceAll('-','')}`,activeId=randomUUID(),inactiveId=randomUUID();
    await db.insert(profilesTable).values([{id:activeId,clerkUserId:activeClerk,displayName:'Existing owner fixture',role:'customer'},{id:inactiveId,clerkUserId:inactiveClerk,displayName:'Suspended owner fixture',role:'customer',isActive:false}]);
    process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=`${activeClerk},${inactiveClerk}`;
    try{
      const results=await Promise.all([api('/admin/profiles',activeClerk),api('/admin/profiles',activeClerk)]);assert.deepEqual(results.map(r=>r.status),[200,200]);
      assert.equal((await api('/profiles/me',activeClerk)).data.role,'admin');
      assert.equal((await api('/driver/availability',activeClerk)).data.approved,false);
      const audits=await db.select().from(auditLogsTable).where(eq(auditLogsTable.resourceId,activeId));assert.equal(audits.filter(a=>a.action==='owner.bootstrap.granted').length,1);
      assert.equal((await api('/admin/profiles',inactiveClerk)).status,403);assert.equal((await api('/driver/availability',inactiveClerk)).status,403);
      const [suspended]=await db.select().from(profilesTable).where(eq(profilesTable.id,inactiveId));assert.equal(suspended.role,'customer');assert.equal(suspended.isActive,false);
    }finally{if(previous===undefined)delete process.env.LOCALEATS_ADMIN_CLERK_USER_IDS;else process.env.LOCALEATS_ADMIN_CLERK_USER_IDS=previous;}
  });
  await t.test("a private Stripe TEST window expires automatically and caps provider checkout", async () => {
    process.env.ROCOEATS_ORDERING_ENABLED = "false";
    process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED = "true";
    process.env.ROCOEATS_PRIVATE_STAGING = "true";
    process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = ids.customer;
    process.env.PAYMENT_PROVIDER = "stripe_test";
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
    const realNow = Date.now;
    const cutoff = Math.floor(realNow() / 1000 + 3600) * 1000;
    process.env.ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT = new Date(cutoff).toISOString();
    const resource = Object.getPrototypeOf(new Stripe("sk_test_fixture").checkout.sessions);
    const realCreate = resource.create;
    try {
      const quote = await api("/orders/quote", ids.customer, "POST", input());
      assert.equal(quote.status, 200);
      const payload = { ...input(), expectedTotalCents: quote.data.totalCents };
      const config = await api("/commerce/config", ids.customer);
      assert.equal(config.data.publicOrderingEnabled, false);
      assert.equal(config.data.privateTestOrderingEnabled, true);
      assert.equal(config.data.mode, "stripe_test");
      assert.equal(config.data.liveChargesEnabled, false);
      for (const [actor, status] of [[null, 401], [ids.other, 403]] as const) {
        assert.equal((await api("/orders", actor, "POST", payload, randomUUID())).status, status);
      }
      const created = await api("/orders", ids.customer, "POST", payload, randomUUID());
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const orderPath = `/orders/${created.data.id}`;
      process.env.ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT = new Date(realNow() + 30 * 60 * 1000).toISOString();
      assert.equal((await api(`${orderPath}/checkout`, ids.customer, "POST")).status, 503);
      process.env.ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT = new Date(cutoff).toISOString();

      const queued = await api(`${orderPath}/checkout`, ids.customer, "POST");
      assert.equal(queued.status, 202);
      const [job] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, queued.data.operationId));
      assert.equal(job.payload.expiresAt, cutoff / 1000);
      const { requestVersion, ...legacyPayload } = job.payload;
      assert.equal(requestVersion, "card_allowlist_v1");
      const storedJob = () => db.select().from(financialOperationsTable)
        .where(eq(financialOperationsTable.id, job.id)).then(([row]) => row);
      const setJob = (values: Partial<typeof job>) => db.update(financialOperationsTable).set(values)
        .where(eq(financialOperationsTable.id, job.id));
      let legacyRequests = 0;
      resource.create = async () => { legacyRequests++; throw new Error("Unsafe legacy request replay"); };
      await setJob({ payload: legacyPayload, attempts: 8, firstAttemptAt: new Date(realNow()),
        createdAt: new Date(0), nextAttemptAt: new Date(0) });
      assert.equal(await processFinancialOperation(), true);
      const legacy = await storedJob();
      assert.equal(legacy.state, "reconciliation");
      assert.equal(legacy.errorCode, "CHECKOUT_REQUEST_VERSION_UNKNOWN");
      assert.deepEqual(legacy.payload, legacyPayload);
      assert.equal(legacyRequests, 0);
      const retry = await api(`${orderPath}/checkout`, ids.customer, "POST");
      assert.equal(retry.status, 202);
      assert.equal(retry.data.operationId, job.id);
      assert.equal(retry.data.url, null);
      assert.equal((await api(`${orderPath}/financial-operations`, ids.customer)).data.length, 1);

      // Model a separate, never-claimed legacy job using the same isolated fixture.
      await setJob({ state: "queued", attempts: 0, firstAttemptAt: null, nextAttemptAt: new Date(0) });
      let rejectedRequests = 0;
      resource.create = async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
        rejectedRequests++;
        assert.deepEqual(params.allowed_payment_method_types, ["card"]);
        assert.equal(params.payment_method_types, undefined);
        assert.equal(options.idempotencyKey, job.id);
        throw new Stripe.errors.StripeInvalidRequestError({ type: "invalid_request_error", statusCode: 400 });
      };
      assert.equal(await processFinancialOperation(), true);
      const rejected = await storedJob();
      assert.equal(rejected.state, "reconciliation");
      assert.equal(rejected.errorCode, "CHECKOUT_PROVIDER_REQUEST_REJECTED");
      assert.equal(rejected.payload.requestVersion, requestVersion);
      assert.equal(rejected.attempts, 1);
      assert.equal(rejectedRequests, 1);

      let requests = 0;
      let returnedExpiry = cutoff / 1000 + 1;
      resource.create = async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
        requests++;
        assert.equal(params.expires_at, cutoff / 1000);
        assert.deepEqual(params.allowed_payment_method_types, ["card"]);
        assert.equal(params.payment_method_types, undefined);
        assert.equal(options.idempotencyKey, job.id);
        return {
          id: `cs_private_deadline_${created.data.id}`, livemode: false, status: "open", mode: "payment",
          client_reference_id: created.data.id, metadata: { operationId: job.id },
          amount_total: quote.data.totalCents, currency: "usd", expires_at: returnedExpiry,
          url: "https://checkout.stripe.com/test-window-fixture",
        };
      };
      await assert.rejects(() => executeStripeOperation(job), /checkout does not match/i);
      returnedExpiry--;
      const receipt = await executeStripeOperation(job);
      assert.equal(receipt.expiresAt, cutoff / 1000);
      // Save the verified simulated receipt to exercise both read and replay.
      await db.update(paymentsTable).set({ checkoutSessionId: receipt.id }).where(eq(paymentsTable.orderId, created.data.id));
      await db.update(financialOperationsTable).set({ state: "succeeded", result: receipt }).where(eq(financialOperationsTable.id, job.id));
      assert.equal((await api(`${orderPath}/financial-operations`, ids.customer)).data[0].result.url, receipt.url);
      assert.equal((await api(`${orderPath}/checkout`, ids.customer, "POST")).data.url, receipt.url);

      Date.now = () => cutoff;
      assert.equal((await api("/commerce/config", ids.customer)).data.privateTestOrderingEnabled, false);
      assert.equal((await api("/orders", ids.customer, "POST", payload, randomUUID())).status, 503);
      assert.equal((await api(`${orderPath}/checkout`, ids.customer, "POST")).status, 503);
      assert.equal((await api(`${orderPath}/financial-operations`, ids.customer)).data[0].result.url, null);
      await assert.rejects(() => executeStripeOperation(job), /ordering is not open/i);
      assert.equal(requests, 2, "No new provider request may start at the cutoff");
      assert.equal((await api(`${orderPath}/cancel`, ids.customer, "POST", { reason: "Close private staging fixture" })).status, 200);
      await db.delete(financialOperationsTable).where(eq(financialOperationsTable.orderId, created.data.id));
    } finally {
      Date.now = realNow;
      resource.create = realCreate;
      delete process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED;
      delete process.env.ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT;
    }
  });

  await t.test("an invited operator can prepare the Test Kitchen while staging checkout stays closed", async () => {
    const operator = randomUUID();
    await db.insert(profilesTable).values({
      id: operator, clerkUserId: operator, role: "restaurant", displayName: "Test Kitchen operator",
    });
    process.env.ROCOEATS_PRIVATE_STAGING = "true";
    process.env.ROCOEATS_ORDERING_ENABLED = "false";
    process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED = "false";
    process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = [operator, ids.customer, ids.driver, ids.admin].join(",");
    try {
      const created = await api("/restaurants/me", operator, "POST", {
        name: "RoCoEats Test Kitchen", street1: "100 Test Kitchen Way",
        city: "Rockwood", region: "TN", postalCode: "37854",
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      assert.equal(created.data.status, "pending");
      const restaurantId = created.data.id;
      const restaurantPath = `/restaurants/${restaurantId}`;
      const reviewPath = `/admin${restaurantPath}/status`;
      assert.equal((await api(restaurantPath, ids.customer)).status, 404);
      assert.equal((await api(reviewPath, operator, "PATCH", { status: "approved" })).status, 403);
      assert.equal((await api(reviewPath, ids.admin, "PATCH", { status: "approved" })).status, 200);

      const category = await api("/restaurants/me/categories", operator, "POST", { name: "Test Menu" });
      assert.equal(category.status, 201);
      const items = [];
      for (const [name, priceCents] of [["Cheeseburger", 899], ["French Fries", 349], ["Soda", 200]] as const) {
        const item = await api("/restaurants/me/menu-items", operator, "POST", {
          categoryId: category.data.id, name, priceCents, isAvailable: true,
        });
        assert.equal(item.status, 201, JSON.stringify(item.data));
        items.push({ menuItemId: item.data.id, quantity: 1 });
        const inventory = (await api("/restaurants/me/inventory", operator)).data;
        const stock = inventory.find((row: { id: string }) => row.id === item.data.id);
        const saved = await api(`/restaurants/me/inventory/${item.data.id}`, operator, "PUT", {
          stockOnHand: 5, expectedRevision: stock.revision, reason: "Initial staging fixture stock",
        });
        assert.equal(saved.status, 200);
        assert.equal(saved.data.stockOnHand, 5);
      }
      assert.equal((await api("/restaurants/me/availability/settings", operator, "PUT", {
        acceptingOrders: true, maxOpenOrders: 1,
        hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: false, openTime: "00:00", closeTime: "24:00" })),
      })).status, 200);
      assert.equal((await api(restaurantPath, ids.other)).status, 403);
      assert.equal((await api(restaurantPath, ids.customer)).status, 200);

      const workspaceAccess = [
        [ids.customer, [200, 403, 403]],
        [operator, [403, 200, 403]],
        [ids.driver, [403, 403, 200]],
      ] as const;
      const paths = ["/addresses/me", "/restaurants/me", "/driver/availability"];
      for (const [actor, expected] of workspaceAccess) {
        for (const [index, path] of paths.entries()) {
          assert.equal((await api(path, actor)).status, expected[index], path);
        }
        assert.equal((await api("/admin/dispatch", actor)).status, 403);
      }
      assert.equal((await api("/admin/dispatch", ids.admin)).status, 200);

      const cart = { ...input(), restaurantId, items };
      const quote = await api("/orders/quote", ids.customer, "POST", cart);
      assert.equal(quote.status, 200, JSON.stringify(quote.data));
      assert.equal(quote.data.subtotalCents, 1448);
      assert.equal((await api("/orders", ids.customer, "POST", {
        ...cart, expectedTotalCents: quote.data.totalCents,
      }, randomUUID())).status, 503);
      assert.equal((await goOnline(ids.driver)).status, 200);
      const driver = (await api("/driver/availability", ids.driver)).data;
      assert.equal(driver.approved, true);
      assert.equal(driver.online, true);
      assert.equal(driver.activeOrderId, null);
      await api("/driver/availability", ids.driver, "PUT", { available: false });

      const invitations = process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS;
      process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = [operator, ids.customer, ids.admin].join(",");
      try {
        assert.equal((await api("/session/access", ids.driver)).data.stagingAdmitted, false);
        assert.equal((await api("/driver/availability", ids.driver)).status, 403);
        assert.equal((await goOnline(ids.driver)).status, 403);
      } finally {
        process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = invitations;
      }
      assert.equal((await api("/driver/availability", ids.driver)).data.online, false);
    } finally {
      delete process.env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED;
    }
  });

  await t.test("a new Clerk identity distinguishes a staging invitation from missing profile and provisions only the requested member role", async () => {
    const subjects = { customer: randomUUID(), restaurant: randomUUID(), driver: randomUUID() };
    process.env.ROCOEATS_PRIVATE_STAGING = "true";
    const profilePath = "/profiles/me";
    const create = (subject: string, role: string) => api(profilePath, subject, "POST", { role, displayName: "Signup fixture" });
    const subject = subjects.restaurant;
    assert.equal((await api(profilePath, null)).status, 401);
    assert.equal((await api(profilePath, subject)).status, 403);
    assert.equal((await create(subject, "restaurant")).status, 403);
    const before = await api("/session/access", subject);
    assert.equal(before.status, 200);
    assert.equal(before.data.stagingAdmitted, false);
    assert.equal(before.data.profileStatus, "setup_required");

    process.env.ROCOEATS_STAGING_TESTER_CLERK_USER_IDS = Object.values(subjects).join(",");
    for (const [role, identity] of Object.entries(subjects)) {
      const access = await api("/session/access", identity);
      assert.equal(access.data.stagingAdmitted, true);
      assert.equal((await api(profilePath, identity)).status, 404);
      assert.equal((await create(identity, "admin")).status, 400);
      const results = await Promise.all([create(identity, role), create(identity, role)]);
      assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
      assert.equal((await api(profilePath, identity)).data.role, role);
      assert.equal((await create(identity, "driver")).status, 409);
      assert.equal((await api("/session/access", identity)).data.administrator, false);
      assert.equal((await api("/session/access", identity)).data.driver, false);
    }
    assert.equal((await api("/restaurants/me", subject, "POST", {
      name: "Signup fixture kitchen", street1: "100 Test Kitchen Way",
      city: "Rockwood", region: "TN", postalCode: "37854",
    })).status, 201);
  });

});

// Top-level so recovery regressions can run without replaying the commerce suite.
test("checkout worker holds mismatched Stripe session receipts", async () => {
  const order = await create();
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  const resource = Object.getPrototypeOf(new Stripe("sk_test_fixture").checkout.sessions);
  const prior = { create: resource.create, retrieve: resource.retrieve, provider: process.env.PAYMENT_PROVIDER,
    key: process.env.STRIPE_SECRET_KEY, webhook: process.env.STRIPE_WEBHOOK_SECRET };
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
  const path = `/orders/${order.id}/checkout`;
  try {
    const queued = await api(path, ids.customer, "POST");
    assert.equal(queued.status, 202);
    const id = queued.data.operationId;
    const [job] = await db.update(financialOperationsTable).set({ createdAt: new Date(0), nextAttemptAt: new Date(0) })
      .where(eq(financialOperationsTable.id, id)).returning();
    const valid = {
      id: `cs_worker_fixture_${order.id}`, client_reference_id: order.id, metadata: { operationId: id },
      livemode: false, mode: "payment", amount_total: order.totalCents, currency: "usd", status: "open",
      url: "https://checkout.stripe.com/test-worker-fixture",
    };
    resource.create = async () => ({ ...valid, amount_total: order.totalCents + 1 });
    assert.equal(await processFinancialOperation(), true);
    const [held] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id));
    assert.equal(held.state, "reconciliation");
    assert.equal((await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id)))[0].checkoutSessionId, null);
    const retry = await api(path, ids.customer, "POST");
    assert.equal(retry.data.operationId, id);
    assert.equal(retry.data.url, null);

    for (const patch of [{ livemode: true }, { currency: "eur" }, { mode: "setup" }, { status: null },
      { client_reference_id: randomUUID() }, { metadata: { operationId: "another-checkout" } }]) {
      resource.create = async () => ({ ...valid, ...patch });
      await assert.rejects(() => executeStripeOperation(job), /checkout does not match/);
    }
    let creates = 0;
    resource.create = async () => { creates++; return valid; };
    await assert.rejects(() => executeStripeOperation({ ...job, resourceId: randomUUID() }), /current payment attempt/);
    await assert.rejects(() => executeStripeOperation({
      ...job, payload: { ...job.payload, attempt: Number(job.payload.attempt) + 1 },
    }), /current payment attempt/);
    assert.equal(creates, 0);
    assert.deepEqual(await executeStripeOperation(job), { id: valid.id, status: "open", url: valid.url });
    assert.equal(creates, 1);
    await db.update(ordersTable).set({ reservationExpiresAt: new Date(1) }).where(eq(ordersTable.id, order.id));
    let lateCreates = 0;
    resource.create = async () => { lateCreates++; return valid; };
    await assert.rejects(() => executeStripeOperation(job), /checkout reservation is closed/i);
    assert.equal(lateCreates, 0);
    await db.update(paymentsTable).set({ checkoutSessionId: valid.id }).where(eq(paymentsTable.id, payment.id));
    resource.retrieve = async () => ({ ...valid, id: "cs_wrong_retrieved_fixture" });
    await assert.rejects(() => executeStripeOperation(job), /checkout does not match/);
    resource.retrieve = async () => ({ ...valid, status: "expired" });
    assert.deepEqual(await executeStripeOperation(job), { id: valid.id, status: "expired", url: null });
    await db.update(financialOperationsTable).set({ state: "succeeded", result: { id: valid.id, status: "open", url: valid.url } })
      .where(eq(financialOperationsTable.id, id));
    await db.update(ordersTable).set({ reservationExpiresAt: new Date(Date.now() + 60000) }).where(eq(ordersTable.id, order.id));
    const operationsPath = `/orders/${order.id}/financial-operations`;
    async function checkPublishedLink(expected: string | null) {
      const replay = await api(path, ids.customer, "POST");
      assert.equal(replay.status, 202);
      assert.equal(replay.data.operationId, id);
      const history = await api(operationsPath, ids.customer);
      assert.equal(history.status, 200);
      assert.equal(history.data[0].result.url, expected);
      assert.equal(replay.data.url, expected);
    }
    await checkPublishedLink(valid.url);
    for (const checkoutSessionId of [null, "cs_different_bound_fixture"]) {
      await db.update(paymentsTable).set({ checkoutSessionId }).where(eq(paymentsTable.id, payment.id));
      await checkPublishedLink(null);
    }
    await db.update(paymentsTable).set({ checkoutSessionId: valid.id }).where(eq(paymentsTable.id, payment.id));
    await db.update(financialOperationsTable).set({ resourceId: randomUUID() }).where(eq(financialOperationsTable.id, id));
    await checkPublishedLink(null);
    await db.update(financialOperationsTable).set({ resourceId: payment.id }).where(eq(financialOperationsTable.id, id));
    await checkPublishedLink(valid.url);
    await db.update(paymentsTable).set({ status: "failed" }).where(eq(paymentsTable.id, payment.id));
    const failedRetry = await api(path, ids.customer, "POST");
    assert.equal(failedRetry.status, 202);
    assert.equal(failedRetry.data.operationId, id);
    assert.equal(failedRetry.data.url, null);
  } finally {
    resource.create = prior.create;
    resource.retrieve = prior.retrieve;
    await db.delete(financialOperationsTable).where(eq(financialOperationsTable.orderId, order.id));
    await db.update(paymentsTable).set({ provider: "sandbox", checkoutSessionId: null }).where(eq(paymentsTable.id, payment.id));
    for (const [key, value] of [["PAYMENT_PROVIDER", prior.provider], ["STRIPE_SECRET_KEY", prior.key], ["STRIPE_WEBHOOK_SECRET", prior.webhook]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated checkout worker fixture" });
  }
});

test("checkout cancellation verifies the bound session before provider action and recovery", async () => {
  const order = await create();
  const sessionId = `cs_cancel_worker_fixture_${order.id}`;
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test", checkoutSessionId: sessionId })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
  const resource = Object.getPrototypeOf(new Stripe("sk_test_fixture").checkout.sessions);
  const prior = { retrieve: resource.retrieve, expire: resource.expire,
    provider: process.env.PAYMENT_PROVIDER, key: process.env.STRIPE_SECRET_KEY };
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  const readPayment = async () => (await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id)))[0];
  try {
    const cancelled = await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Checkout cancellation evidence fixture" });
    assert.equal(cancelled.status, 200);
    const id = `expire:${order.id}`;
    const [job] = await db.update(financialOperationsTable).set({ createdAt: new Date(0), nextAttemptAt: new Date(0) })
      .where(eq(financialOperationsTable.id, id)).returning();
    const open = { id: sessionId, client_reference_id: order.id, livemode: false, mode: "payment",
      amount_total: order.totalCents, currency: "usd", status: "open", payment_status: "unpaid" };
    const paid = { ...open, status: "complete", payment_status: "paid", payment_intent: `pi_late_cancellation_${order.id}` };
    let expireCalls = 0;
    resource.retrieve = async () => ({ ...open, id: "cs_wrong_cancel_fixture" });
    resource.expire = async () => { expireCalls++; return { ...open, status: "expired" }; };
    assert.equal(await processFinancialOperation(), true);
    assert.equal(expireCalls, 0);
    const [held] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id));
    assert.equal(held.state, "reconciliation");

    resource.retrieve = async () => open;
    resource.expire = async () => { expireCalls++; return { ...paid, client_reference_id: randomUUID() }; };
    await assert.rejects(() => executeStripeOperation(job), /checkout does not match/);
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /unique matching provider object/);
    assert.equal(expireCalls, 1);
    assert.deepEqual(await readPayment(), payment);

    resource.retrieve = async () => paid;
    const recovered = await reconcileFinancialOperation(id, actor);
    assert.equal(recovered.state, "succeeded");
    assert.equal(expireCalls, 1);
    assert.equal((await readPayment()).providerPaymentId, paid.payment_intent);
    assert.equal((await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)))[0].status, "cancelled");
    assert.equal((await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id))).length, 1);
  } finally {
    resource.retrieve = prior.retrieve;
    resource.expire = prior.expire;
    await db.delete(financialOperationsTable).where(eq(financialOperationsTable.orderId, order.id));
    if (prior.provider === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = prior.provider;
    if (prior.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior.key;
  }
});

test("checkout reconciliation requires one matching session in a complete provider search", async () => {
  const order = await create();
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test", checkoutAttempt: 1 })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
  const id = `checkout:${order.id}:1`;
  const [held] = await db.insert(financialOperationsTable).values({
    id, state: "reconciliation", kind: "checkout", provider: "stripe_test", resourceId: payment.id,
    orderId: order.id, payload: { amount: payment.amountCents, attempt: 1 },
  }).returning();
  const session = {
    id: "cs_test_reconciliation_fixture", metadata: { operationId: id }, client_reference_id: order.id,
    livemode: false, mode: "payment", amount_total: payment.amountCents, currency: "usd", status: "open",
    url: "https://checkout.stripe.com/test-reconciliation-fixture",
  };
  const resource = Object.getPrototypeOf(new Stripe("sk_test_fixture").checkout.sessions);
  const originalList = resource.list;
  const prior = { provider: process.env.PAYMENT_PROVIDER, key: process.env.STRIPE_SECRET_KEY };
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  const readPayment = async () => (await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id)))[0];
  try {
    let sessions = [session, { ...session, id: "cs_test_second_reconciliation_fixture" }];
    resource.list = () => ({ async *[Symbol.asyncIterator]() { yield* sessions; } });
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /unique matching provider object/);
    sessions = [session, ...Array.from({ length: 1000 }, (_, index) => ({
      ...session, id: `cs_unrelated_fixture_${index}`, metadata: { operationId: "unrelated" },
    }))];
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /unique matching provider object/);
    sessions = [{ ...session, currency: "eur" }];
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /checkout does not match/);
    assert.deepEqual((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id)))[0], held);
    assert.deepEqual(await readPayment(), payment);

    let resume!: () => void, reading!: () => void;
    const waiting = new Promise<void>(resolve => { reading = resolve; });
    const resumeRead = new Promise<void>(resolve => { resume = resolve; });
    const inFlight = reconcileFinancialOperation(id, actor, async () => {
      reading();
      await resumeRead;
      return { id: session.id, status: "open", url: session.url };
    });
    try {
      await Promise.race([waiting, inFlight.then(() => assert.fail("Reconciliation never waited for provider evidence"))]);
      const [newerAttempt] = await db.update(paymentsTable).set({ checkoutAttempt: 2 })
        .where(eq(paymentsTable.id, payment.id)).returning();
      resume();
      await assert.rejects(inFlight, /checkout does not match/i);
      assert.deepEqual(await readPayment(), newerAttempt);
      assert.deepEqual((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id)))[0], held);
    } finally {
      resume();
      await inFlight.catch(() => undefined);
      await db.update(paymentsTable).set({ checkoutAttempt: 1, checkoutSessionId: null })
        .where(eq(paymentsTable.id, payment.id));
    }

    const [bound] = await db.update(paymentsTable).set({ checkoutSessionId: session.id })
      .where(eq(paymentsTable.id, payment.id)).returning();
    sessions = [{ ...session, id: "cs_test_conflicting_saved_session_fixture" }];
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /checkout does not match/);
    assert.deepEqual(await readPayment(), bound);
    assert.deepEqual((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id)))[0], held);

    sessions = [session];
    const recovered = await reconcileFinancialOperation(id, actor);
    assert.equal(recovered.state, "succeeded");
    assert.equal((await readPayment()).checkoutSessionId, session.id);
    assert.equal((await readPayment()).status, "pending");
  } finally {
    resource.list = originalList;
    await db.delete(financialOperationsTable).where(eq(financialOperationsTable.id, id));
    await db.update(paymentsTable).set({ provider: "sandbox", checkoutSessionId: null }).where(eq(paymentsTable.id, payment.id));
    if (prior.provider === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = prior.provider;
    if (prior.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior.key;
    await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated reconciliation fixture" });
  }
});

test("order fulfillment rechecks revoked authority before changing order state", async (t) => {
  const order = await create();
  await pay(order.id);
  const path = `/orders/${order.id}`;
  const snapshot = async () => ({
    order: (await db.select().from(ordersTable).where(eq(ordersTable.id, order.id)))[0],
    payment: (await db.select().from(paymentsTable).where(eq(paymentsTable.orderId, order.id)))[0],
    events: (await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId, order.id))).length,
    notifications: (await db.select().from(notificationsTable).where(eq(notificationsTable.orderId, order.id))).length,
    refunds: (await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id))).length,
  });
  const expectRevocation = async (
    request: () => ReturnType<typeof api>, change: () => Promise<unknown>, restore: () => Promise<unknown>,
  ) => {
    const before = await snapshot();
    const transaction = db.transaction.bind(db);
    let changed = false;
    const mock = t.mock.method(db, "transaction", async (callback, config) => {
      if (!changed) {
        changed = true;
        await change();
      }
      return transaction(callback, config);
    });
    try {
      const response = await request();
      assert.ok(changed, "The actor must lose access at the mutation boundary");
      assert.equal(response.status, 403, JSON.stringify(response.data));
      assert.deepEqual(await snapshot(), before);
    } finally {
      mock.mock.restore();
      await restore();
    }
  };
  const suspendRestaurant = async () => db.update(profilesTable).set({ isActive: false }).where(eq(profilesTable.id, ids.restaurant));
  const restoreRestaurant = async () => db.update(profilesTable).set({ isActive: true }).where(eq(profilesTable.id, ids.restaurant));
  await expectRevocation(() => api(path, ids.restaurant, "PATCH", { status: "accepted" }), suspendRestaurant, restoreRestaurant);
  assert.equal((await api(path, ids.restaurant, "PATCH", { status: "accepted" })).status, 200);
  await expectRevocation(
    () => api(path, ids.restaurant, "PATCH", { status: "preparing" }),
    async () => db.update(restaurantsTable).set({ ownerProfileId: ids.other }).where(eq(restaurantsTable.id, ids.business)),
    async () => db.update(restaurantsTable).set({ ownerProfileId: ids.restaurant }).where(eq(restaurantsTable.id, ids.business)),
  );
  await expectRevocation(
    () => api(path, ids.admin, "PATCH", { status: "preparing" }),
    async () => db.update(profilesTable).set({ role: "customer" }).where(eq(profilesTable.id, ids.admin)),
    async () => db.update(profilesTable).set({ role: "admin" }).where(eq(profilesTable.id, ids.admin)),
  );
  await expectRevocation(
    () => api(`${path}/cancel`, ids.restaurant, "POST", { reason: "Sandbox cancellation after authority is revoked" }),
    suspendRestaurant, restoreRestaurant,
  );
  assert.equal((await api(path, ids.restaurant, "PATCH", { status: "preparing" })).status, 200);
  await api(`${path}/cancel`, ids.admin, "POST", { reason: "Close isolated fulfillment authority fixture" });
});

test("restaurant hours and capacity writes reject revocation before committing", async (t) => {
  const path = "/restaurants/me/availability/settings";
  const saved = await api(path, ids.restaurant);
  assert.equal(saved.status, 200);
  const payload = {
    acceptingOrders: !saved.data.acceptingOrders,
    maxOpenOrders: saved.data.maxOpenOrders === 1 ? 2 : 1,
    hours: saved.data.hours.map((hour: { weekday: number; isClosed: boolean; openTime: string; closeTime: string }) => ({
      weekday: hour.weekday,
      isClosed: !hour.isClosed,
      openTime: "09:00",
      closeTime: "23:00",
    })),
  };
  const snapshot = async () => ({
    hours: await db.select().from(restaurantHoursTable)
      .where(eq(restaurantHoursTable.restaurantId, ids.business)).orderBy(restaurantHoursTable.weekday),
    restaurant: (await db.select({
      acceptingOrders: restaurantsTable.acceptingOrders,
      maxOpenOrders: restaurantsTable.maxOpenOrders,
    }).from(restaurantsTable).where(eq(restaurantsTable.id, ids.business)))[0],
    audits: (await db.select({ id: auditLogsTable.id }).from(auditLogsTable)
      .where(and(eq(auditLogsTable.resourceId, ids.business), eq(auditLogsTable.action, "restaurant.availability")))).length,
  });
  const before = await snapshot();
  const setRestaurantRole = (role: "restaurant" | "customer") => db.update(profilesTable)
    .set({ role }).where(eq(profilesTable.id, ids.restaurant));
  const setRestaurantOwner = (ownerProfileId: string) => db.update(restaurantsTable)
    .set({ ownerProfileId }).where(eq(restaurantsTable.id, ids.business));
  const scenarios = [
    [() => setRestaurantRole("customer"), () => setRestaurantRole("restaurant")],
    [() => setRestaurantOwner(ids.other), () => setRestaurantOwner(ids.restaurant)],
  ] as const;
  for (const [revoke, restore] of scenarios) {
    const transaction = db.transaction.bind(db);
    let reachedBoundary = false;
    const mock = t.mock.method(db, "transaction", async (callback, config) => {
      if (!reachedBoundary) {
        reachedBoundary = true;
        await revoke();
      }
      return transaction(callback, config);
    });
    try {
      const response = await api(path, ids.restaurant, "PUT", payload);
      assert.equal(reachedBoundary, true);
      assert.equal(response.status, 403, JSON.stringify(response.data));
      assert.deepEqual(await snapshot(), before);
    } finally {
      mock.mock.restore();
      await restore();
    }
  }
});

test("checkout expiry survives a delayed worker response and fences stale attempts", async () => {
  const order = await create();
  const path = `/orders/${order.id}/checkout`;
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test" })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  const prior = { provider: process.env.PAYMENT_PROVIDER, key: process.env.STRIPE_SECRET_KEY, webhook: process.env.STRIPE_WEBHOOK_SECRET };
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_fixture";
  const expire = (operationId: string, sessionId: string, reference = order.id) => processStripeEvent({
    id: `evt_checkout_expired_${randomUUID()}`,
    type: "checkout.session.expired",
    livemode: false,
    data: { object: { id: sessionId, status: "expired", payment_status: "unpaid",
      metadata: { orderId: order.id, operationId }, client_reference_id: reference } },
  } as unknown as Stripe.Event);
  const readPayment = async () => (await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id)))[0];
  const readOperation = async (id: string) => (await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id)))[0];
  try {
    const first = await api(path, ids.customer, "POST");
    assert.equal(first.status, 202);
    const firstId = first.data.operationId;
    const firstSession = `cs_expired_before_ack_${order.id}`;
    await expire(firstId, firstSession);
    assert.equal((await readPayment()).status, "pending", "An unattempted operation cannot adopt an expiry event");
    await db.update(financialOperationsTable).set({ createdAt: new Date(0), nextAttemptAt: new Date(0) })
      .where(eq(financialOperationsTable.id, firstId));
    assert.equal(await processFinancialOperation(async (job) => {
      assert.equal(job.id, firstId);
      await expire(firstId, firstSession, randomUUID());
      assert.equal((await readPayment()).status, "pending");
      await expire(firstId, firstSession);
      return { id: firstSession, status: "open", url: "https://checkout.stripe.com/test-expired-fixture" };
    }), true);
    assert.deepEqual((await readOperation(firstId)).result, { id: firstSession, status: "expired", url: null });
    assert.equal((await readPayment()).status, "failed");

    const retry = await api(path, ids.customer, "POST");
    assert.equal(retry.status, 202);
    assert.notEqual(retry.data.operationId, firstId);
    assert.equal((await readPayment()).checkoutSessionId, null);
    await expire(firstId, firstSession);
    assert.equal((await readPayment()).status, "pending");
    assert.equal((await api(path, ids.customer, "POST")).data.operationId, retry.data.operationId);
  } finally {
    await db.delete(financialOperationsTable).where(eq(financialOperationsTable.orderId, order.id));
    await db.update(paymentsTable).set({ provider: "sandbox", checkoutSessionId: null }).where(eq(paymentsTable.id, payment.id));
    if (prior.provider === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = prior.provider;
    if (prior.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior.key;
    if (prior.webhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = prior.webhook;
    await api(`/orders/${order.id}/cancel`, ids.customer, "POST", { reason: "Close isolated checkout recovery fixture" });
  }
});

test("early paid checkout evidence binds only to an attempted operation for the saved Stripe TEST payment", async () => {
  const order = await create();
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test", checkoutAttempt: 1 })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  const id = `checkout:${order.id}:1`;
  const sessionId = `cs_early_payment_${order.id}`;
  await db.insert(financialOperationsTable).values({
    id, kind: "checkout", orderId: order.id, resourceId: randomUUID(), provider: "stripe_test",
    state: "reconciliation", attempts: 1, firstAttemptAt: new Date(),
    errorCode: "CHECKOUT_PAUSED_WITH_UNKNOWN_OUTCOME", payload: { attempt: 1 },
  });
  const event = {
    id: `evt_early_payment_${order.id}`, type: "checkout.session.completed", livemode: false,
    data: { object: { id: sessionId, payment_status: "paid", amount_total: order.totalCents, currency: "usd",
      client_reference_id: order.id, metadata: { orderId: order.id, operationId: id }, payment_intent: `pi_early_payment_${order.id}` } },
  } as unknown as Stripe.Event;
  await assert.rejects(() => processStripeEvent(event), /checkout session does not match/i);
  await db.update(financialOperationsTable).set({ resourceId: payment.id, provider: "sandbox" }).where(eq(financialOperationsTable.id, id));
  await assert.rejects(() => processStripeEvent(event), /checkout session does not match/i);
  const [unbound] = await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id));
  assert.equal(unbound.checkoutSessionId, null);
  assert.equal(unbound.status, "pending");
  assert.equal((await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId, order.id))).length, 0);
  await db.update(financialOperationsTable).set({ provider: "stripe_test" }).where(eq(financialOperationsTable.id, id));
  const priorProvider = process.env.PAYMENT_PROVIDER;
  const priorKey = process.env.STRIPE_SECRET_KEY;
  try {
    process.env.PAYMENT_PROVIDER = "stripe_test";
    process.env.STRIPE_SECRET_KEY = "sk_test_earlypaymentfixture";
    await processStripeEvent(event);
    await processStripeEvent(event);
  } finally {
    if (priorProvider === undefined) delete process.env.PAYMENT_PROVIDER;
    else process.env.PAYMENT_PROVIDER = priorProvider;
    if (priorKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorKey;
  }
  const [bound] = await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id));
  const [settled] = await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id));
  assert.equal(bound.checkoutSessionId, sessionId);
  assert.equal(bound.status, "succeeded");
  assert.equal(settled.state, "succeeded");
  assert.equal(settled.errorCode, null);
  assert.equal((await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId, order.id))).length, 1);
});

test("refunded checkout events still require the recorded payment identity", async () => {
  const order = await create();
  await pay(order.id);
  const cancellation = await api(`/orders/${order.id}/cancel`, ids.customer, "POST", {
    reason: "Sandbox payment identity fixture",
  });
  assert.equal(cancellation.status, 200);
  const sessionId = `cs_refunded_fixture_${order.id}`;
  const [payment] = await db.update(paymentsTable).set({ provider: "stripe_test", checkoutSessionId: sessionId })
    .where(eq(paymentsTable.orderId, order.id)).returning();
  assert.equal(payment.status, "refunded");
  assert.ok(payment.providerPaymentId);
  const [paymentProvider, stripeKey] = [process.env.PAYMENT_PROVIDER, process.env.STRIPE_SECRET_KEY];
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  try {
    for (const [paymentId, expectedState] of [
      [`pi_conflicting_${order.id}`, "reconciliation"], [payment.providerPaymentId, "processed"],
    ]) {
      const id = `evt_refunded_fixture_${randomUUID()}`;
      const type = "checkout.session.completed";
      await db.insert(webhookInboxTable).values({
        id, eventType: type, receivedAt: new Date(0),
        payload: { id, type, livemode: false, data: { object: {
          id: sessionId, payment_status: "paid", payment_intent: paymentId,
          metadata: { orderId: order.id }, client_reference_id: order.id,
          amount_total: order.totalCents, currency: "usd",
        } } },
      });
      assert.equal(await processWebhookInbox(), true);
      const [event] = await db.select().from(webhookInboxTable).where(eq(webhookInboxTable.id, id));
      assert.equal(event.state, expectedState);
    }
    assert.deepEqual((await db.select().from(paymentsTable).where(eq(paymentsTable.id, payment.id)))[0], payment);
  } finally {
    if (paymentProvider === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = paymentProvider;
    if (stripeKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = stripeKey;
  }
});

test("reassigned custody remains visible after reconnect with a full delivery history", async () => {
  const courier = randomUUID();
  await db.insert(profilesTable).values({
    id: courier, clerkUserId: courier, displayName: "Returning courier fixture", role: "driver", driverApproved: true,
  });
  const order = await create();
  await ready(order.id);
  const [template] = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id));
  const historyIds = Array.from({ length: 100 }, () => randomUUID());
  try {
    // A previous assignment left an older unassigned row for this ready order.
    await db.insert(deliveriesTable).values({ orderId: order.id, createdAt: new Date(1) });
    await db.insert(ordersTable).values(historyIds.map(id => ({
      ...template, id, requestKey: null, requestHash: null, status: "delivered" as const,
    })));
    await db.insert(deliveriesTable).values(historyIds.map(orderId => ({
      orderId, driverProfileId: courier, status: "delivered" as const,
    })));
    assert.equal((await goOnline(courier)).status, 200);
    assert.equal((await api(`/driver/orders/${order.id}/claim`, courier, "POST")).status, 201);
    assert.equal((await api(`/driver/orders/${order.id}/pickup`, courier, "POST")).status, 200);
    await api("/driver/availability", courier, "PUT", { available: false });

    const resumed = await api("/driver/deliveries", courier);
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.length, 100);
    assert.equal(resumed.data[0].orderId, order.id, "Current custody must survive a bounded history read");
    assert.equal(resumed.data[0].status, "picked_up");
    assert.equal(resumed.data[0].deliveryAddress.street1, order.deliveryAddress.street1);
    assert.ok(resumed.data.slice(1).every((entry: { deliveryAddress: unknown }) => entry.deliveryAddress === null));

    const handoff = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
    assert.equal(handoff.status, 200);
    const attempts = await Promise.all(Array.from({ length: 2 }, () =>
      api(`/driver/orders/${order.id}/deliver`, courier, "POST", { code: handoff.data.code }),
    ));
    assert.deepEqual(attempts.map(result => result.status), [200, 200]);
    const journals = await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId, order.id));
    assert.equal(journals.filter(journal => journal.kind === "allocation").length, 1);
    const proof = await api(`/orders/${order.id}/delivery-proof`, ids.customer);
    assert.equal(proof.data.method, "customer_code");
    const tracked = await api(`/orders/${order.id}/tracking`, ids.customer);
    assert.equal(tracked.data.location, null);
    assert.equal(tracked.data.status, "delivered");
  } finally {
    await db.delete(deliveriesTable).where(inArray(deliveriesTable.orderId, historyIds));
    await db.delete(ordersTable).where(inArray(ordersTable.id, historyIds));
    await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Close isolated delivery-history fixture" });
  }
});

test("refund allocation follows each transfer when both earnings share a recipient", async () => {
  for (const settledKind of ["restaurant", "driver"] as const) {
    const order = await create();
    await pay(order.id);
    const [savedOrder] = await db.select().from(ordersTable).where(eq(ordersTable.id, order.id));
    const recipient = ids.restaurant;
    const restaurantCents = 500;
    const driverCents = 300;
    await db.transaction(async tx => {
      await journalAllocation(tx, savedOrder,
        { id: recipient, amount: restaurantCents }, { id: recipient, amount: driverCents });
      const payouts = await tx.insert(payoutsTable).values([
        { orderId: order.id, kind: "restaurant", recipientProfileId: recipient, amountCents: restaurantCents },
        { orderId: order.id, kind: "driver", recipientProfileId: recipient, amountCents: driverCents },
      ]).returning();
      const settled = payouts.find(payout => payout.kind === settledKind);
      assert.ok(settled);
      await journalTransfer(tx, settled);
      await tx.update(payoutsTable).set({
        providerTransferId: `tr_shared_recipient_${order.id}`, status: "paid",
      }).where(eq(payoutsTable.id, settled.id));
      await journalRefund(tx, order.id, order.totalCents);
      const entries = await tx.select().from(ledgerLinesTable)
        .where(eq(ledgerLinesTable.transactionId, `refund:${order.id}`));
      const earnings = entries.filter(line => line.partyProfileId === recipient)
        .map(({ account, amountCents }) => [account, amountCents]).sort();
      assert.deepEqual(earnings, [
        [settledKind === "driver" ? "driver_recovery" : "driver_payable", driverCents],
        [settledKind === "restaurant" ? "restaurant_recovery" : "restaurant_payable", restaurantCents],
      ]);
      await journalReversal(tx, settled);
      await tx.update(payoutsTable).set({
        status: "reversed", providerReversalId: `trr_shared_recipient_${order.id}`,
      }).where(eq(payoutsTable.id, settled.id));
      await journalRefund(tx, order.id, order.totalCents);
      await tx.update(paymentsTable).set({ status: "refunded" }).where(eq(paymentsTable.orderId, order.id));
    });
    const report = await api(`/admin/ledger?orderId=${order.id}`, ids.admin);
    assert.equal(report.data.balanced, true);
    assert.ok(report.data.balances.every((line: { balanceCents: string }) => line.balanceCents === "0"));
    assert.equal(report.data.journals.filter((journal: { kind: string }) => journal.kind === "refund").length, 1);
  }
});

test("refund recovery requires the saved provider payment, operation and receipt", async () => {
  const order = await create();
  await pay(order.id);
  const paymentId = `pi_refund_binding_${order.id}`;
  await db.update(paymentsTable).set({ provider: "stripe_test", providerPaymentId: paymentId })
    .where(eq(paymentsTable.orderId, order.id));
  const prior = { mode: process.env.PAYMENT_PROVIDER, key: process.env.STRIPE_SECRET_KEY };
  process.env.PAYMENT_PROVIDER = "stripe_test";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  const resource = Object.getPrototypeOf(new Stripe("sk_test_fixture").refunds);
  const original = { retrieve: resource.retrieve, list: resource.list, create: resource.create };
  try {
    assert.equal((await api(`/orders/${order.id}/cancel`, ids.admin, "POST", {
      reason: "Close order for isolated refund binding test",
    })).status, 200);
    const id = `refund:${order.id}`;
    const [held] = await db.update(financialOperationsTable).set({ state: "reconciliation" })
      .where(eq(financialOperationsTable.id, id)).returning();
    const [actor] = await db.select().from(profilesTable).where(eq(profilesTable.id, ids.admin));
    const valid = { id: `re_refund_binding_${order.id}`, payment_intent: paymentId,
      currency: "usd", amount: order.totalCents, status: "succeeded", metadata: { operationId: id, orderId: order.id } };
    const foreign = { ...valid, payment_intent: "pi_different_fixture" };
    resource.list = () => ({ async *[Symbol.asyncIterator]() { yield foreign; } });
    await assert.rejects(() => reconcileFinancialOperation(id, actor), /refund does not match/i);
    const [payment] = await db.select().from(paymentsTable).where(eq(paymentsTable.orderId, order.id));
    assert.equal(payment.status, "succeeded");
    const [refund] = await db.select().from(refundsTable).where(eq(refundsTable.orderId, order.id));
    assert.equal(refund.providerRefundId, null);
    assert.equal((await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.id, id))).length, 0);
    assert.deepEqual((await db.select().from(financialOperationsTable).where(eq(financialOperationsTable.id, id)))[0], held);

    let creates = 0;
    resource.create = async () => { creates++; return valid; };
    for (const changed of [
      { ...valid, id: "re_wrong_fixture" },
      { ...valid, metadata: { operationId: "refund:different" } },
      { ...valid, metadata: { ...valid.metadata, orderId: randomUUID() } },
      { ...valid, currency: "eur" },
      foreign,
    ]) {
      resource.retrieve = async () => changed;
      await assert.rejects(() => executeStripeOperation({
        ...held, result: { id: valid.id, status: "pending" },
      }), /refund does not match/i);
    }
    resource.retrieve = async () => valid;
    assert.deepEqual(await executeStripeOperation({
      ...held, result: { id: valid.id, status: "pending" },
    }), { id: valid.id, status: "succeeded" });
    resource.retrieve = async () => ({ ...valid, metadata: {} });
    assert.deepEqual(await executeStripeOperation({
      ...held, result: { id: valid.id, status: "pending" },
    }), { id: valid.id, status: "succeeded" });
    assert.equal(creates, 0, "Recovery of a known refund must never create a second provider refund");
    resource.list = () => ({ async *[Symbol.asyncIterator]() { yield valid; } });
    assert.equal((await reconcileFinancialOperation(id, actor)).state, "succeeded");
    assert.equal((await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.id, id))).length, 1);
  } finally {
    Object.assign(resource, original);
    if (prior.mode === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = prior.mode;
    if (prior.key === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior.key;
  }
});

test("completed handoff retries remain successful after refund", async () => {
  const courier = randomUUID();
  await db.insert(profilesTable).values({
    id: courier, clerkUserId: courier, displayName: "Handoff recovery fixture", role: "driver", driverApproved: true,
  });
  const order = await create();
  await ready(order.id);
  assert.equal((await goOnline(courier)).status, 200);
  const driverPath = `/driver/orders/${order.id}`;
  assert.equal((await api(`${driverPath}/claim`, courier, "POST")).status, 201);
  const readDriverDelivery = async () => {
    const response = await fetch(`${origin}/api/driver/deliveries`, { headers: { "x-test-user": courier } });
    assert.equal(response.status, 200);
    const rows = await response.json() as Array<{ orderId: string; status: string; deliveryAddress: typeof order.deliveryAddress | null }>;
    return { response, delivery: rows.find(row => row.orderId === order.id) };
  };
  assert.equal((await readDriverDelivery()).delivery?.deliveryAddress?.street1, order.deliveryAddress.street1);
  assert.equal((await api(`${driverPath}/pickup`, courier, "POST")).status, 200);
  assert.equal((await readDriverDelivery()).delivery?.deliveryAddress?.street1, order.deliveryAddress.street1);
  const handoff = await api(`/orders/${order.id}/delivery-code`, ids.customer, "POST");
  assert.equal(handoff.status, 200);
  const body = { code: handoff.data.code };
  assert.equal((await api(`${driverPath}/deliver`, courier, "POST", body)).status, 200);
  const completed = await readDriverDelivery();
  assert.equal(completed.delivery?.status, "delivered");
  assert.equal(completed.delivery?.deliveryAddress, null, "Driver history must not include the home address after handoff");
  assert.equal(completed.response.headers.get("cache-control"), "no-store");
  assert.deepEqual((await api(`/orders/${order.id}`, ids.customer)).data.deliveryAddress, order.deliveryAddress);
  const proofPath = `/orders/${order.id}/delivery-proof`;
  const proof = await api(proofPath, ids.customer);
  assert.equal(proof.data.method, "customer_code");

  const refund = await api(`/orders/${order.id}/cancel`, ids.admin, "POST", { reason: "Sandbox recovery after confirmed handoff" });
  assert.equal(refund.status, 200);
  assert.equal((await api(`/orders/${order.id}/payment`, ids.customer)).data.payment.status, "refunded");
  const readSideEffects = async () => ({
    events: (await db.select().from(orderEventsTable).where(eq(orderEventsTable.orderId, order.id))).length,
    payouts: (await db.select().from(payoutsTable).where(eq(payoutsTable.orderId, order.id))).length,
    journals: (await db.select().from(ledgerTransactionsTable).where(eq(ledgerTransactionsTable.orderId, order.id))).length,
    notices: (await db.select().from(notificationsTable).where(eq(notificationsTable.orderId, order.id))).length,
  });
  const beforeRetry = await readSideEffects();
  const retry = await api(`${driverPath}/deliver`, courier, "POST", body);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.data, { orderId: order.id, status: "delivered" });
  assert.equal((await api(`${driverPath}/deliver`, ids.customer, "POST", body)).status, 403);
  assert.deepEqual((await api(proofPath, ids.customer)).data, proof.data);
  assert.deepEqual(await readSideEffects(), beforeRetry);
});

test('support mutations recheck revoked account authority at their transaction boundary', async t => {
  for (const scenario of [
    { name: 'open by suspended requester', actor: ids.customer, patch: {isActive:false}, method:'POST', endpoint:'open', expected:403 },
    { name: 'reply by suspended requester', actor: ids.customer, patch: {isActive:false}, method:'POST', endpoint:'reply', expected:403 },
    { name: 'reply by demoted administrator to another member case', actor: ids.admin, patch: {role:'driver' as const}, method:'POST', endpoint:'reply', expected:404 },
    { name: 'decision by demoted administrator', actor: ids.admin, patch: {role:'driver' as const}, method:'PATCH', endpoint:'decision', expected:403 },
  ]) await t.test(scenario.name, async()=>{
    const id=randomUUID();
    assert.equal((await api('/support/cases',ids.customer,'POST',{id,category:'account',subject:'Authority recovery fixture',message:'Isolated local support authority regression'})).status,201);
    const snapshot=async()=>({cases:await db.select().from(supportCasesTable),messages:await db.select().from(supportMessagesTable),audits:await db.select().from(auditLogsTable),notifications:await db.select().from(notificationsTable)});
    const before=await snapshot(),[actor]=await db.select().from(profilesTable).where(eq(profilesTable.id,scenario.actor));
    const original=db.transaction.bind(db);let release!:()=>void,entered!:()=>void,paused=false;
    const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
    (db as any).transaction=async(...args:any[])=>{if(!paused){paused=true;entered();await gate;}return (original as any)(...args);};
    const path=scenario.endpoint==='open'?'/support/cases':scenario.endpoint==='reply'?`/support/cases/${id}/messages`:`/admin/support/cases/${id}`;
    const body=scenario.endpoint==='open'?{id:randomUUID(),category:'account',subject:'Revoked opening fixture',message:'Must not save after requester revocation'}:scenario.endpoint==='reply'?{id:randomUUID(),version:1,message:'Must not save after reply authority revocation'}:{version:1,status:'resolved',resolution:'Must not resolve after administrator revocation'};
    const pending=api(path,scenario.actor,scenario.method,body);
    try{
      await started;await db.update(profilesTable).set(scenario.patch).where(eq(profilesTable.id,actor.id));
      (db as any).transaction=original;release();
      const response=await pending;
      assert.equal(response.status,scenario.expected,JSON.stringify(response.data));
      assert.deepEqual(await snapshot(),before,'Revoked support mutation must not change case, message, audit or notification state');
    }finally{(db as any).transaction=original;release();await pending;await db.update(profilesTable).set({isActive:actor.isActive,role:actor.role}).where(eq(profilesTable.id,actor.id));}
  });
});

test('support decision retries preserve one immutable decision across concurrent calls and later replies',async()=>{
  const id=randomUUID(),other=randomUUID();
  for(const caseId of [id,other])assert.equal((await api('/support/cases',ids.customer,'POST',{id:caseId,category:'account',subject:'Decision replay fixture',message:'Local-only support decision recovery test'})).status,201);
  const body={id:randomUUID(),version:1,status:'resolved',resolution:'Reviewed support request without changing any financial record'};
  const path=`/admin/support/cases/${id}`;
  const replies=await Promise.all([api(path,ids.admin,'PATCH',body),api(path,ids.admin,'PATCH',body)]);
  assert.deepEqual(replies.map(r=>r.status),[200,200]);
  const decisions=await db.select().from(supportMessagesTable).where(eq(supportMessagesTable.caseId,id));assert.equal(decisions.length,1);
  assert.equal((await api(`/support/cases/${id}/messages`,ids.customer,'POST',{id:randomUUID(),version:2,message:'Requester reopens after the decision'})).status,201);
  const snapshot=async()=>({cases:await db.select().from(supportCasesTable),messages:await db.select().from(supportMessagesTable),audits:await db.select().from(auditLogsTable),notifications:await db.select().from(notificationsTable)});
  const before=await snapshot();
  const replay=await api(path,ids.admin,'PATCH',body);assert.equal(replay.status,200);assert.equal(replay.data.status,'open');assert.equal(replay.data.version,3);
  assert.equal((await api(path,ids.admin,'PATCH',{...body,resolution:'Changed intent must not overwrite a recorded decision'})).status,409);
  assert.equal((await api(`/admin/support/cases/${other}`,ids.admin,'PATCH',body)).status,409);
  assert.deepEqual(await snapshot(),before,'Replays and conflicting IDs must not change cases, message history, audit or notification counts');
});
