import { testPayoutsEnabled } from "../lib/commerce-policy";
import { requireLaunchServiceArea } from '../lib/municipal-delivery';
import { requireLaunchPostalCodes, launchArea } from '../lib/delivery-area';
import { requireTelephoneAcceptance } from "../lib/telephone-confirmation";
import { requireCustomerAuth } from "../lib/guest-access";
import { hasDriverAccess, isOwnerDriver } from "../lib/owner-access";
import { restaurantCapacity } from "../lib/restaurant-availability";
import { expireReservation } from "../lib/reservation-expiry";
import { driverDutyLocationsTable } from "@workspace/db";
import {
  orderingEnabled,
  privateTestOrderingEnabled,
  requireOrderingEnabled,
} from "../lib/commerce-policy";
import { driverApplicationsTable, driverPresenceTable } from "@workspace/db";
import { and, desc, eq, exists, inArray, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import {
  db,
  ordersTable,
  deliveryLocationsTable,
  paymentsTable,
  payoutsTable,
  profilesTable,
  refundsTable,
  partialRefundsTable,
  connectedAccountsTable,
  notificationsTable,
  platformSettingsTable,
  auditLogsTable,
  restaurantsTable,
  notificationDevicesTable,
  restaurantHoursTable,
  accountDeletionRequestsTable,
  financialOperationsTable,
  payoutProvisioningTable,
} from "@workspace/db";
import { getActiveProfile, requireRole } from "../lib/current-profile";
import { requireLockedActiveProfile, requireLockedAdministrator } from "../lib/transaction-access";
import { requireAuth } from "../middlewares/require-auth";
import {
  audit,
  cancelOrRefundOrder,
  readPricing,
  recordPayment,
  settlePayout,
} from "../lib/commerce";
import {
  CommerceError,
  checkoutOrigin,
  paymentMode,
  pricingSchema,
} from "../lib/commerce-policy";
import {
  boundCheckoutUrl,
  createTestCheckout,
  requireFreshOperation,
  requirePaymentProvider,
  stripeTest,
} from "../lib/payment-provider";
import { pushConfiguration } from "../lib/push";
import { nativePushAppIds } from '../lib/native-push-app';
import { ensureAccepting, openAt } from "../lib/restaurant-availability";
const router: IRouter = Router();
const uuid = z.string().uuid();
async function ownedOrder(req: Request, res: Response) {
  const profile = await getActiveProfile(req, res);
  if (!profile) return null;
  const id = uuid.parse(req.params.orderId);
  const [order] = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.id, id))
    .limit(1);
  if (!order) throw new CommerceError(404, "Order not found");
  if (order.customerProfileId !== profile.id && profile.role !== "admin")
    throw new CommerceError(403, "You cannot access this payment");
  return { profile, order };
}
router.get("/commerce/config", async (_req, res) => {
  let pricing = null;
  try {
    pricing = await readPricing();
  } catch (error) {
    if (!(error instanceof CommerceError && error.status === 503)) throw error;
  }
  res.json({
    mode: paymentMode(),
    testMode: true,
    liveChargesEnabled: false,
    testPayoutsEnabled: testPayoutsEnabled(),
    orderingEnabled: orderingEnabled(),
    publicOrderingEnabled: process.env.ROCOEATS_ORDERING_ENABLED === "true",
    privateTestOrderingEnabled: privateTestOrderingEnabled(),
    pricing,
    configurationRequired: pricing === null,
    launchArea: { ...launchArea, boundaryModel: "postal_locality", municipalBoundaryVerified: false },
    taxNotice:
      "Pricing and tax policy must be explicitly configured. Provider test mode does not certify production tax accuracy.",
  });
});
router.post("/orders/:orderId/checkout", requireCustomerAuth, async (req, res) => {
  const owned = await ownedOrder(req, res);
  if (!owned) return;
  requireOrderingEnabled();
  const mode = requirePaymentProvider();
  if (mode === "stripe_test") {
    const result = await (
      await import("../lib/financial-operations")
    ).requestProviderCheckout(owned.order.id, owned.profile);
    res.status("expired" in result ? 410 : 202).json(result);
    return;
  }
  const result = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, owned.order.id))
      .for("update")
      .limit(1);
    if (await expireReservation(tx, order))
      return {
        expired: true,
        error: "Reservation expired. Start a new order.",
      };
    if (order.status !== "placed")
      throw new CommerceError(
        409,
        "Only an unpaid placed order can enter checkout",
      );
    await requireTelephoneAcceptance(tx, order);
    const [payment] = await tx
      .select()
      .from(paymentsTable)
      .where(eq(paymentsTable.orderId, order.id))
      .limit(1);
    if (
      !payment ||
      !order.pricingSnapshot ||
      payment.provider !== mode ||
      !["pending", "failed"].includes(payment.status)
    )
      throw new CommerceError(409, "Payment is unavailable for this order");
    const [restaurant] = await tx
      .select()
      .from(restaurantsTable)
      .where(eq(restaurantsTable.id, order.restaurantId))
      .limit(1);
    if (restaurant?.status !== "approved")
      throw new CommerceError(409, "Restaurant is no longer accepting orders");
    await requireLaunchServiceArea(restaurant, order.addressSnapshot, (await readPricing(tx)).allowedPostalCodes);
    await ensureAccepting(restaurant, tx);
    if (payment.checkoutSessionId)
      return {
        mode,
        sessionId: payment.checkoutSessionId,
        url: null,
        testMode: true,
      };
    const attempt = payment.checkoutAttempt + 1;
    const session = await createTestCheckout(order, attempt);
    await tx
      .update(paymentsTable)
      .set({
        checkoutSessionId: session.id,
        checkoutAttempt: attempt,
        status: "pending",
      })
      .where(eq(paymentsTable.id, payment.id));
    await audit(tx, owned.profile.id, "checkout.created", order.id, {
      sessionId: session.id,
    });
    return { mode, sessionId: session.id, url: session.url, testMode: true };
  });
  res.status("expired" in result ? 410 : 200).json(result);
});
router.post(
  "/orders/:orderId/sandbox-payment",
  requireAuth,
  async (req, res) => {
    const owned = await ownedOrder(req, res);
    if (!owned) return;
    requireOrderingEnabled();
    if (requirePaymentProvider() !== "sandbox")
      throw new CommerceError(404, "Local simulator is disabled");
    const { outcome } = z
      .object({ outcome: z.enum(["succeeded", "declined"]) })
      .strict()
      .parse(req.body);
    const expired = await db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, owned.order.id))
        .for("update")
        .limit(1);
      if (await expireReservation(tx, order)) return true;
      const [payment] = await tx
        .select()
        .from(paymentsTable)
        .where(eq(paymentsTable.orderId, order.id))
        .limit(1);
      if (
        order.status !== "placed" ||
        !payment?.checkoutSessionId ||
        payment.provider !== "sandbox"
      )
        throw new CommerceError(409, "Start sandbox checkout first");
      if (outcome === "succeeded")
        await recordPayment(
          tx,
          order.id,
          `sandbox_payment_${order.id}`,
          payment.amountCents,
          payment.currency,
        );
      else if (payment.status !== "succeeded")
        await audit(tx, owned.profile.id, "sandbox.card_declined", order.id);
      return false;
    });
    if (expired) {
      res
        .status(410)
        .json({ error: "Reservation expired. Start a new order." });
      return;
    }
    if (outcome === "declined") {
      res.status(402).json({
        error: "Sandbox card declined. No money moved.",
        testMode: true,
      });
      return;
    }
    res.json({ status: "succeeded", testMode: true, moneyMoved: false });
  },
);
router.post("/orders/:orderId/cancel", requireCustomerAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const id = uuid.parse(req.params.orderId);
  const { reason } = z
    .object({ reason: z.string().trim().min(3).max(500) })
    .strict()
    .parse(req.body);
  res.json(await cancelOrRefundOrder(id, profile, reason));
});
router.get("/orders/:orderId/payment", requireCustomerAuth, async (req, res) => {
  const owned = await ownedOrder(req, res);
  if (!owned) return;
  const [payment] = await db
    .select()
    .from(paymentsTable)
    .where(eq(paymentsTable.orderId, owned.order.id))
    .limit(1);
  const [refund] = await db
    .select()
    .from(refundsTable)
    .where(eq(refundsTable.orderId, owned.order.id))
    .limit(1);
  const administrator = owned.profile.role === "admin";
  res.json({
    testMode: true,
    reservationExpiresAt: owned.order.reservationExpiresAt,
    partialRefunds: (
      await db
        .select()
        .from(partialRefundsTable)
        .where(eq(partialRefundsTable.orderId, owned.order.id))
    ).map((r) => ({
      id: r.id,
      amountCents: r.amountCents,
      status: r.status,
      ...(administrator && { fundingPolicy: r.fundingPolicy }),
      createdAt: r.createdAt,
    })),
    payment: !administrator && payment ? {
      id: payment.id, orderId: payment.orderId, amountCents: payment.amountCents,
      currency: payment.currency, status: payment.status, provider: payment.provider,
      processedAt: payment.processedAt, createdAt: payment.createdAt, updatedAt: payment.updatedAt,
    } : payment,
    refund: !administrator && refund ? {
      id: refund.id, orderId: refund.orderId, amountCents: refund.amountCents,
      status: refund.status, reason: refund.reason, createdAt: refund.createdAt,
    } : refund ?? null,
  });
});
router.get("/restaurants/:restaurantId/availability", async (req, res) => {
  const id = uuid.parse(req.params.restaurantId);
  const [restaurant] = await db
    .select()
    .from(restaurantsTable)
    .where(
      and(eq(restaurantsTable.id, id), eq(restaurantsTable.status, "approved")),
    )
    .limit(1);
  if (!restaurant)
    throw new CommerceError(404, "Approved restaurant not found");
  const hours = await db
    .select()
    .from(restaurantHoursTable)
    .where(eq(restaurantHoursTable.restaurantId, id));
  const capacity = await restaurantCapacity(restaurant);
  res.json({
    capacityAvailable: capacity.capacityAvailable,
    acceptingOrders: restaurant.acceptingOrders,
    isOpen:
      restaurant.acceptingOrders && capacity.capacityAvailable && openAt(hours),
    timezone: "America/New_York",
    hours,
  });
});
router.get(
  "/restaurants/me/availability/settings",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["restaurant"], res)) return;
    const [restaurant] = await db
      .select()
      .from(restaurantsTable)
      .where(eq(restaurantsTable.ownerProfileId, profile.id))
      .limit(1);
    if (!restaurant) throw new CommerceError(404, "Restaurant not found");
    res.json({
      ...(await restaurantCapacity(restaurant)),
      acceptingOrders: restaurant.acceptingOrders,
      hours: await db
        .select()
        .from(restaurantHoursTable)
        .where(eq(restaurantHoursTable.restaurantId, restaurant.id)),
    });
  },
);
router.put(
  "/restaurants/me/availability/settings",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["restaurant"], res)) return;
    const [restaurant] = await db
      .select()
      .from(restaurantsTable)
      .where(eq(restaurantsTable.ownerProfileId, profile.id))
      .limit(1);
    if (!restaurant) throw new CommerceError(404, "Restaurant not found");
    const row = z
      .object({
        weekday: z.number().int().min(0).max(6),
        isClosed: z.boolean(),
        openTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        closeTime: z.string().regex(/^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/),
      })
      .strict()
      .refine(
        (h) => h.isClosed || h.openTime < h.closeTime,
        "Closing time must follow opening time on the same day",
      );
    const value = z
      .object({
        acceptingOrders: z.boolean(),
        maxOpenOrders: z.number().int().min(1).max(1000).nullable().optional(),
        hours: z
          .array(row)
          .length(7)
          .refine(
            (h) => new Set(h.map((r) => r.weekday)).size === 7,
            "Provide each weekday exactly once",
          ),
      })
      .strict()
      .parse(req.body);
    await db.transaction(async (tx) => {
      const actor = await requireLockedActiveProfile(tx, profile.id);
      if (actor.role !== "restaurant")
        throw new CommerceError(403, "Active restaurant access is required");
      const [ownedRestaurant] = await tx.select({ id: restaurantsTable.id })
        .from(restaurantsTable)
        .where(and(eq(restaurantsTable.id, restaurant.id), eq(restaurantsTable.ownerProfileId, actor.id)))
        .for("no key update");
      if (!ownedRestaurant) throw new CommerceError(403, "Restaurant ownership changed");
      await tx
        .update(restaurantsTable)
        .set({
          acceptingOrders: value.acceptingOrders,
          ...(value.maxOpenOrders !== undefined
            ? { maxOpenOrders: value.maxOpenOrders }
            : {}),
        })
        .where(eq(restaurantsTable.id, restaurant.id));
      for (const hour of value.hours)
        await tx
          .insert(restaurantHoursTable)
          .values({ ...hour, restaurantId: restaurant.id })
          .onConflictDoUpdate({
            target: [
              restaurantHoursTable.restaurantId,
              restaurantHoursTable.weekday,
            ],
            set: hour,
          });
      await audit(tx, profile.id, "restaurant.availability", restaurant.id, {
        acceptingOrders: value.acceptingOrders,
        ...(value.maxOpenOrders !== undefined
          ? { maxOpenOrders: value.maxOpenOrders }
          : {}),
      });
    });
    res.json(value);
  },
);
router.post("/account/deletion-request", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  await db.transaction(async (tx) => {
    await tx
      .insert(accountDeletionRequestsTable)
      .values({ profileId: profile.id })
      .onConflictDoNothing();
    await audit(tx, profile.id, "account.deletion_requested", profile.id);
  });
  res.status(202).json({
    status: "requested",
    message:
      "Account deletion was requested. Operations must resolve active orders, settle or refund funds, and apply the retention policy before removing the authentication account.",
  });
});
router.get("/admin/deletion-requests", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  res.json(
    await db
      .select()
      .from(accountDeletionRequestsTable)
      .orderBy(desc(accountDeletionRequestsTable.createdAt))
      .limit(200),
  );
});
router.get("/notification-devices/config", requireAuth, async (req, res) => {
  if (!(await getActiveProfile(req, res))) return;
  res.json({...pushConfiguration(),tokenRefreshVersion:1});
});
router.get('/notification-devices/:deviceId', requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const id = z.string().uuid().parse(req.params.deviceId);
  const [device] = await db.select({ platform: notificationDevicesTable.platform, appId: notificationDevicesTable.appId })
    .from(notificationDevicesTable).where(and(eq(notificationDevicesTable.id, id), eq(notificationDevicesTable.profileId, profile.id)));
  res.setHeader('Cache-Control', 'no-store');
  if (!device) { res.status(404).json({ error: 'Device registration is not available for this account' }); return; }
  res.json({ registered: true, platform: device.platform, appId: device.appId });
});
router.post("/notification-devices", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const input = z
    .object({
      platform: z.enum(["android", "ios"]),
      appId: z.enum(nativePushAppIds).default('com.rocoeats.app'),
      token: z
        .string()
        .trim()
        .min(16)
        .max(4096)
        .regex(/^[A-Za-z0-9_:\-]+$/),
    })
    .strict()
    .parse(req.body);
  if (input.platform === "ios" && !/^[a-f0-9]{64}$/i.test(input.token))
    throw new CommerceError(400, "Invalid APNs device token");
  const [device] = await db
    .insert(notificationDevicesTable)
    .values({ ...input, profileId: profile.id })
    .onConflictDoUpdate({
      target: notificationDevicesTable.token,
      set: { profileId: profile.id, platform: input.platform, appId: input.appId },
    }).returning({ id: notificationDevicesTable.id });
  res.status(201).json({ registered: true, deviceId: device.id });
});
// Refresh an existing enrollment; never create one or transfer account/app ownership.
router.put("/notification-devices/:deviceId", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const id = z.string().uuid().parse(req.params.deviceId);
  const input = z
    .object({
      platform: z.enum(["android", "ios"]),
      appId: z.enum(nativePushAppIds),
      token: z
        .string()
        .trim()
        .min(16)
        .max(4096)
        .regex(/^[A-Za-z0-9_:\-]+$/),
    })
    .strict()
    .parse(req.body);
  if (input.platform === "ios" && !/^[a-f0-9]{64}$/i.test(input.token))
    throw new CommerceError(400, "Invalid APNs device token");
  try {
    await db.transaction(async (tx) => {
      const [device] = await tx
        .select()
        .from(notificationDevicesTable)
        .where(
          and(
            eq(notificationDevicesTable.id, id),
            eq(notificationDevicesTable.profileId, profile.id),
          ),
        )
        .for("update")
        .limit(1);
      if (!device)
        throw new CommerceError(
          404,
          "Device registration is not available for this account",
        );
      if (device.platform !== input.platform || device.appId !== input.appId)
        throw new CommerceError(
          409,
          "Device application identity changed; enroll explicitly",
        );
      await tx
        .update(notificationDevicesTable)
        .set({ token: input.token })
        .where(
          and(
            eq(notificationDevicesTable.id, id),
            eq(notificationDevicesTable.profileId, profile.id),
          ),
        );
    });
  } catch (error) {
    const code =
      (error as { code?: string; cause?: { code?: string } })?.code ??
      (error as { cause?: { code?: string } })?.cause?.code;
    if (code === "23505")
      throw new CommerceError(
        409,
        "Device token conflicts with another registration; enroll explicitly",
      );
    throw error;
  }
  res.json({ registered: true, deviceId: id });
});
router.delete("/notification-devices", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const input = z.union([
    z.object({ token: z.string().min(16).max(4096) }).strict(),
    z.object({ deviceId: z.string().uuid() }).strict(),
  ]).parse(req.body);
  await db
    .delete(notificationDevicesTable)
    .where(
      and(
        eq(notificationDevicesTable.profileId, profile.id),
        'deviceId' in input ? eq(notificationDevicesTable.id, input.deviceId) : eq(notificationDevicesTable.token, input.token),
      ),
    );
  res.status(204).end();
});
type DriverApprovalProfile = Pick<typeof profilesTable.$inferSelect,
  "id" | "clerkUserId" | "role" | "displayName" | "driverApproved" | "isActive">;
type DriverApprovalApplication = Pick<typeof driverApplicationsTable.$inferSelect,
  "status" | "licenseExpiresOn">;

function driverApprovalSummary(driver: DriverApprovalProfile, application: DriverApprovalApplication | null) {
  const ownerDriverAccess = isOwnerDriver(driver);
  return {
    id: driver.id,
    displayName: driver.displayName,
    isActive: driver.isActive,
    driverApproved: driver.driverApproved || ownerDriverAccess,
    ownerDriverAccess,
    dispatchAccess: hasDriverAccess(driver, application),
    applicationStatus: application?.status ?? null,
    licenseExpired: !!application && application.licenseExpiresOn < new Date().toISOString().slice(0, 10),
  };
}

router.get("/admin/drivers", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  const drivers = await db
    .select({
      driver: {
        id: profilesTable.id,
        clerkUserId: profilesTable.clerkUserId,
        role: profilesTable.role,
        displayName: profilesTable.displayName,
        driverApproved: profilesTable.driverApproved,
        isActive: profilesTable.isActive,
      },
      application: {
        status: driverApplicationsTable.status,
        licenseExpiresOn: driverApplicationsTable.licenseExpiresOn,
      },
    })
    .from(profilesTable)
    .leftJoin(driverApplicationsTable, eq(driverApplicationsTable.profileId, profilesTable.id))
    .where(inArray(profilesTable.role, ["driver", "admin"]))
    .limit(500);
  res.json(drivers.map(({ driver, application }) => driverApprovalSummary(driver, application)));
});
router.get(
  "/orders/:orderId/financial-operations",
  requireCustomerAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile) return;
    const orderId = uuid.parse(req.params.orderId);
    const [snapshot] = await db
      .select({
        customerId: ordersTable.customerProfileId,
        orderStatus: ordersTable.status,
        reservationOpen: sql<boolean>`${ordersTable.reservationExpiresAt} > clock_timestamp()`,
        viewerRole: profilesTable.role,
        viewerActive: profilesTable.isActive,
        operation: {
          id: financialOperationsTable.id,
          kind: financialOperationsTable.kind,
          state: financialOperationsTable.state,
          provider: financialOperationsTable.provider,
          resourceId: financialOperationsTable.resourceId,
          result: financialOperationsTable.result,
          createdAt: financialOperationsTable.createdAt,
        },
        payment: {
          id: paymentsTable.id,
          status: paymentsTable.status,
          provider: paymentsTable.provider,
          checkoutSessionId: paymentsTable.checkoutSessionId,
        },
      })
      .from(ordersTable)
      .innerJoin(profilesTable, eq(profilesTable.id, profile.id))
      .leftJoin(paymentsTable, eq(paymentsTable.orderId, ordersTable.id))
      .leftJoin(financialOperationsTable, and(
        eq(financialOperationsTable.orderId, ordersTable.id),
        eq(financialOperationsTable.kind, "checkout"),
      ))
      .where(eq(ordersTable.id, orderId))
      .orderBy(desc(financialOperationsTable.createdAt))
      .limit(1);
    if (!snapshot) throw new CommerceError(404, "Order not found");
    if (!snapshot.viewerActive ||
        (snapshot.customerId !== profile.id && snapshot.viewerRole !== "admin"))
      throw new CommerceError(403, "You cannot access this payment");

    const { operation, payment } = snapshot;
    if (!operation) {
      res.json([]);
      return;
    }
    const { id, kind, state, result, createdAt } = operation;
    const payable = orderingEnabled() && snapshot.orderStatus === "placed" && snapshot.reservationOpen;
    res.json([{
      id,
      kind,
      state,
      createdAt,
      result: result ? {
        status: result.status,
        amount: result.amount,
        currency: result.currency,
        url: payable ? boundCheckoutUrl(operation, payment) : null,
      } : null,
    }]);
  },
);
router.post(
  "/admin/financial-operations/:operationId/reconcile",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["admin"], res)) return;
    const id = z.string().min(1).max(200).parse(req.params.operationId);
    res.json(
      await (
        await import("../lib/financial-operations")
      ).reconcileFinancialOperation(id, profile),
    );
  },
);
router.get("/admin/financial-operations", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  const openOnly = req.query.openOnly === "true";
  const operations = financialOperationsTable;
  const held = alias(operations, "held_financial_operation");
  const blockedByReconciliation = exists(db.select({ id: held.id }).from(held)
    .where(and(eq(held.orderId, operations.orderId), eq(held.state, "reconciliation"))));
  res.setHeader("Cache-Control", "no-store");
  res.json(
    await db
      .select({
        id: operations.id,
        orderId: operations.orderId,
        kind: operations.kind,
        state: operations.state,
        attempts: operations.attempts,
        errorCode: operations.errorCode,
        firstAttemptAt: operations.firstAttemptAt,
        createdAt: operations.createdAt,
        blockedByReconciliation: sql<boolean>`${operations.state} in ('queued', 'pending', 'processing') and ${blockedByReconciliation}`,
      })
      .from(operations)
      .where(openOnly ? notInArray(operations.state, ["succeeded", "cancelled"]) : undefined)
      .orderBy(desc(operations.createdAt), desc(operations.id))
      .limit(200),
  );
});
router.get("/notifications", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  res.setHeader("Cache-Control", "no-store");
  res.json(
    await db
      .select()
      .from(notificationsTable)
      .where(eq(notificationsTable.profileId, profile.id))
      .orderBy(desc(notificationsTable.createdAt))
      .limit(100),
  );
});
router.post(
  "/notifications/:notificationId/read",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile) return;
    const [row] = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationsTable.id, uuid.parse(req.params.notificationId)),
          eq(notificationsTable.profileId, profile.id),
        ),
      )
      .returning();
    if (!row) throw new CommerceError(404, "Notification not found");
    res.json(row);
  },
);
router.get("/payouts/me", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["restaurant", "driver", "admin"], res))
    return;
  res.json(
    await db
      .select()
      .from(payoutsTable)
      .where(eq(payoutsTable.recipientProfileId, profile.id))
      .orderBy(desc(payoutsTable.createdAt))
      .limit(100),
  );
});
router.get("/payout-account", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["restaurant", "driver", "admin"], res))
    return;
  const [account] = await db
    .select()
    .from(connectedAccountsTable)
    .where(eq(connectedAccountsTable.profileId, profile.id))
    .limit(1);
  if (
    account &&
    account.provider === "stripe_test" &&
    paymentMode() === "stripe_test"
  ) {
    const remote = await stripeTest().accounts.retrieve(
      account.providerAccountId,
    );
    if (!remote.deleted) {
      account.ready = Boolean(
        remote.payouts_enabled && remote.capabilities?.transfers === "active",
      );
      await db
        .update(connectedAccountsTable)
        .set({ ready: account.ready })
        .where(eq(connectedAccountsTable.profileId, profile.id));
    }
  }
  const [provisioning] = await db
    .select({ state: payoutProvisioningTable.state })
    .from(payoutProvisioningTable)
    .where(eq(payoutProvisioningTable.profileId, profile.id))
    .limit(1);
  res.json({
    testMode: true,
    account: account ?? null,
    provisioningState: provisioning?.state ?? null,
  });
});
router.post("/payout-account/onboard", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["restaurant", "driver", "admin"], res))
    return;
  if (profile.role === "admin" && !profile.driverApproved)
    throw new CommerceError(
      403,
      "Complete driver approval before payout onboarding",
    );
  const mode = requirePaymentProvider();
  if (mode === "stripe_test") {
    const result = await (
      await import("../lib/payout-onboarding")
    ).requestPayoutOnboarding(profile);
    res.status(result.account ? 200 : 202).json(result);
    return;
  }
  // This path is unreachable outside NODE_ENV=test (enforced by paymentMode).
  await db
    .insert(connectedAccountsTable)
    .values({
      profileId: profile.id,
      provider: "sandbox",
      providerAccountId: `sandbox_account_${profile.id}`,
      ready: true,
    })
    .onConflictDoNothing();
  const [account] = await db
    .select()
    .from(connectedAccountsTable)
    .where(eq(connectedAccountsTable.profileId, profile.id))
    .limit(1);
  res.json({ account, url: null, testMode: true });
});
router.get("/admin/payouts", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  res.json(
    await db
      .select()
      .from(payoutsTable)
      .orderBy(desc(payoutsTable.createdAt))
      .limit(200),
  );
});
router.post(
  "/admin/payouts/:payoutId/transfer",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["admin"], res)) return;
    res
      .status(paymentMode() === "stripe_test" ? 202 : 200)
      .json(await settlePayout(uuid.parse(req.params.payoutId), profile));
  },
);
router.get("/admin/refunds", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  res.json(
    await db
      .select()
      .from(refundsTable)
      .orderBy(desc(refundsTable.createdAt))
      .limit(200),
  );
});
router.get("/admin/audit", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  res.json(
    await db
      .select()
      .from(auditLogsTable)
      .orderBy(desc(auditLogsTable.createdAt))
      .limit(200),
  );
});
router.put("/admin/pricing", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  const value = pricingSchema.parse(req.body);
  requireLaunchPostalCodes(value.allowedPostalCodes);
  await db.transaction(async (tx) => {
    await requireLockedAdministrator(tx, profile.id);
    await tx
      .insert(platformSettingsTable)
      .values({
        settingKey: "test_pricing",
        value,
        updatedByProfileId: profile.id,
      })
      .onConflictDoUpdate({
        target: platformSettingsTable.settingKey,
        set: { value, updatedByProfileId: profile.id },
      });
    await audit(tx, profile.id, "pricing.updated", "test_pricing", value);
  });
  res.json(value);
});
router.patch(
  "/admin/drivers/:profileId/approval",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["admin"], res)) return;
    const { approved } = z
      .object({ approved: z.boolean() })
      .strict()
      .parse(req.body);
    const id = uuid.parse(req.params.profileId);
    const result = await db.transaction(async (tx) => {
      const participants = await tx
        .select()
        .from(profilesTable)
        .where(inArray(profilesTable.id, [profile.id, id]))
        .orderBy(profilesTable.id)
        .for("no key update");
      const reviewer = participants.find(member => member.id === profile.id);
      if (!reviewer?.isActive || reviewer.role !== "admin")
        throw new CommerceError(403, "Active administrator access is required");
      const driver = participants.find(member => member.id === id);
      if (!driver || !["driver", "admin"].includes(driver.role))
        throw new CommerceError(404, "Driver not found");
      const [application] = await tx
        .select()
        .from(driverApplicationsTable)
        .where(eq(driverApplicationsTable.profileId, id));
      if (approved) {
        if (!driver.isActive) throw new CommerceError(409, "The driver account is inactive");
        if (application?.status !== "approved")
          throw new CommerceError(409, "Review and approve the driver application first");
        if (application.licenseExpiresOn < new Date().toISOString().slice(0, 10))
          throw new CommerceError(409, "The driver license has expired. Review an updated application.");
      }
      const [updated] = await tx
        .update(profilesTable)
        .set({ driverApproved: approved })
        .where(eq(profilesTable.id, id))
        .returning();
      if (!approved) {
        await tx
          .update(driverPresenceTable)
          .set({ available: false })
          .where(eq(driverPresenceTable.profileId, id));
        await tx
          .delete(driverDutyLocationsTable)
          .where(eq(driverDutyLocationsTable.profileId, id));
        await tx
          .delete(deliveryLocationsTable)
          .where(eq(deliveryLocationsTable.driverProfileId, id));
      }
      await audit(tx, profile.id, "driver.approval", id, { approved });
      return driverApprovalSummary(updated, application ?? null);
    });
    res.json(result);
  },
);
export default router;
