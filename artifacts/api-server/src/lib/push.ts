import { notificationPushDeadline, pushLifetime, PushExpiredError } from './push-expiry';
import { databaseNow } from "./database-clock";
import { sign, randomUUID } from "node:crypto";
import { connect } from "node:http2";
import { sendFcm, fcmCredentialStatus } from "./fcm";
import {
  and,
  eq,
  lt,
  gte,
  lte,
  or,
  inArray,
  isNull,
  ne,
  asc,
  sql,
} from "drizzle-orm";
import {
  db,
  notificationsTable,
  notificationDevicesTable,
  profilesTable,
  pushDeliveriesTable as deliveries,
} from "@workspace/db";
import { logger } from "./logger";
import { nativePushTopic } from './native-push-app';
import { apnsCredentials } from "./apns-credentials";

function pushDeliveryPolicy() {
  const privateStaging = process.env.ROCOEATS_PRIVATE_STAGING === "true";
  const requested = process.env.ROCOEATS_PRIVATE_TEST_PUSH_DELIVERY_ID;
  const testDeliveryId = privateStaging && requested &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requested)
    ? requested.toLowerCase()
    : undefined;
  return {
    testDeliveryId,
    deliveryEnabled: process.env.ROCOEATS_PUSH_DELIVERY_ENABLED === "true" &&
      (!privateStaging || !!testDeliveryId),
  };
}

export function pushConfiguration() {
  const androidCredentialStatus = fcmCredentialStatus(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const iosCredentialStatus = apnsCredentials().status;
  return {
    android: androidCredentialStatus === 'locally_valid',
    androidCredentialStatus,
    ios: iosCredentialStatus === "locally_valid",
    iosCredentialStatus,
    testMode: true,
    deliveryEnabled: pushDeliveryPolicy().deliveryEnabled,
  };
}
async function sendApns(token: string, notificationId: string, appId: string, expiresAt?: Date) {
  const lifetime = pushLifetime(expiresAt);
  const topic = nativePushTopic(appId);
  const credentials = apnsCredentials();
  if (credentials.status !== "locally_valid") throw new Error("APNs credentials are unavailable");
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: credentials.keyId }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iss: credentials.teamId, iat: now }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(data), {
    key: credentials.key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  // Only APNs sandbox is allowed in this branch. Release APNs remains disabled.
  await new Promise<void>((resolve, reject) => {
    const client = connect("https://api.sandbox.push.apple.com");
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("APNs timeout"));
    }, 10000);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      client.close();
      error ? reject(error) : resolve();
    };
    client.on("error", () => finish(new Error("APNs connection failed")));
    const request = client.request({
      ":method": "POST",
      ":path": `/3/device/${token}`,
      authorization: `bearer ${data}.${signature}`,
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-expiration": String(lifetime.expiresAtSeconds),
      "apns-collapse-id": notificationId,
    });
    let status = 0;
    request.on("response", (headers) => {
      status = Number(headers[":status"]);
    });
    request.on("data", () => {});
    request.on("error", () => finish(new Error("APNs request failed")));
    request.on("end", () =>
      finish(status === 200 ? undefined : new Error(`APNs status ${status}`)),
    );
    request.end(
      JSON.stringify({
        aps: {
          alert: {
            title: "RoCoEats test update",
            body: "Open RoCoEats to view your notification.",
          },
          sound: "default",
        },
        notificationId,
      }),
    );
  });
}
async function sendPush(
  platform: string,
  token: string,
  notificationId: string,
  appId = 'com.rocoeats.app',
  expiresAt?: Date,
) {
  if (platform === "ios") return sendApns(token, notificationId, appId, expiresAt);
  await sendFcm(token, notificationId, expiresAt);
}
// A provider acknowledgement is not proof that a device displayed a message.
// Push is at-least-once; the durable in-app inbox remains the source of truth.
export async function fanOutPushNotifications() {
  return db.transaction(async (tx) => {
    const batch = await tx
      .select()
      .from(notificationsTable)
      .where(
        and(
          inArray(notificationsTable.pushState, ["pending", "processing"]),
          lte(notificationsTable.pushNextAttemptAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(asc(notificationsTable.createdAt), asc(notificationsTable.id))
      .for("update", { skipLocked: true })
      .limit(25);
    for (const notification of batch) {
      const devices = await tx
        .select()
        .from(notificationDevicesTable)
        .where(eq(notificationDevicesTable.profileId, notification.profileId));
      if (devices.length)
        await tx
          .insert(deliveries)
          .values(
            devices.map((device) => ({
              notificationId: notification.id,
              deviceId: device.id,
            })),
          )
          .onConflictDoNothing();
      await tx
        .update(notificationsTable)
        .set({ pushState: devices.length ? "queued" : "not_registered" })
        .where(eq(notificationsTable.id, notification.id));
    }
    return batch.length;
  });
}
type PushConfiguration = Pick<ReturnType<typeof pushConfiguration>, 'android' | 'ios' | 'deliveryEnabled' | 'testMode'> & {
  testDeliveryId?: string;
};
type PushSender = (
  platform: string,
  token: string,
  notificationId: string,
  appId?: string,
  expiresAt?: Date,
) => Promise<void>;
function invalidToken(error: unknown) {
  const code = (error as { code?: string })?.code;
  return (
    code === "messaging/registration-token-not-registered" ||
    code === "messaging/invalid-registration-token" ||
    (error instanceof Error && error.message === "APNs status 410")
  );
}
async function summarize(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  notificationId: string,
) {
  const rows = await tx
    .select({ state: deliveries.state })
    .from(deliveries)
    .where(eq(deliveries.notificationId, notificationId));
  const pending = rows.some((row) =>
    ["pending", "processing"].includes(row.state),
  );
  const accepted = rows.some((row) => row.state === "provider_accepted");
  const failed = rows.some((row) => row.state !== "provider_accepted");
  await tx
    .update(notificationsTable)
    .set({
      pushState: pending
        ? "queued"
        : accepted
          ? failed
            ? "partial_failure"
            : "provider_accepted"
          : "failed",
    })
    .where(eq(notificationsTable.id, notificationId));
}

async function recoverExhaustedClaim(attemptLimit: number, testDeliveryId?: string) {
  return db.transaction(async (tx) => {
    const expired = and(
      testDeliveryId ? eq(deliveries.id, testDeliveryId) : undefined,
      gte(deliveries.attempts, attemptLimit),
      or(
        and(eq(deliveries.state, "processing"), lte(deliveries.leaseExpiresAt, sql`clock_timestamp()`)),
        // An earlier build may already have queued a retry for this test row.
        testDeliveryId ? eq(deliveries.state, "pending") : undefined,
      ),
    );
    // Match completion/admin-retry lock order: notification BEFORE delivery.
    // Never take a live lease or hold this lock across provider I/O.
    const [row] = await tx
      .select({ id: deliveries.id, notificationId: deliveries.notificationId })
      .from(deliveries)
      .innerJoin(
        notificationsTable,
        eq(notificationsTable.id, deliveries.notificationId),
      )
      .where(expired)
      .orderBy(asc(deliveries.leaseExpiresAt), asc(deliveries.id))
      .for("update", { of: notificationsTable, skipLocked: true })
      .limit(1);
    if (!row) return false;
    const [updated] = await tx
      .update(deliveries)
      .set({
        state: "failed",
        errorCode: "PROVIDER_ACKNOWLEDGEMENT_UNCONFIRMED",
        leaseToken: null,
        leaseExpiresAt: null,
        acceptedAt: null,
      })
      .where(and(eq(deliveries.id, row.id), expired))
      .returning({ id: deliveries.id });
    if (!updated) return false;
    await summarize(tx, row.notificationId);
    return true;
  });
}
export async function processPushDelivery(
  send: PushSender = sendPush,
  config: PushConfiguration = { ...pushConfiguration(), ...pushDeliveryPolicy() },
) {
  // An exact private staging scope authorizes one attempt. The normal worker
  // keeps its existing five-attempt budget. Neither retries an exhausted claim.
  const attemptLimit = config.testDeliveryId ? 1 : 5;
  // Clearing the lease token fences a delayed acknowledgement from the old worker.
  if (await recoverExhaustedClaim(attemptLimit, config.testDeliveryId)) return true;
  // Credentials describe capability, never consent to contact a device. Keep
  // pending attempts intact while disabled; an already-sent ACK still commits.
  if (config.deliveryEnabled !== true) return false;
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        delivery: deliveries,
        device: notificationDevicesTable,
        notification: notificationsTable,
      })
      .from(deliveries)
      .innerJoin(
        notificationsTable,
        eq(notificationsTable.id, deliveries.notificationId),
      )
      .leftJoin(
        notificationDevicesTable,
        eq(notificationDevicesTable.id, deliveries.deviceId),
      )
      .where(
        and(
          config.testDeliveryId ? eq(deliveries.id, config.testDeliveryId) : undefined,
          inArray(deliveries.state, ["pending", "processing"]),
          lt(deliveries.attempts, attemptLimit),
          lte(deliveries.nextAttemptAt, sql`clock_timestamp()`),
          or(
            isNull(deliveries.leaseExpiresAt),
            lte(deliveries.leaseExpiresAt, sql`clock_timestamp()`),
          ),
          or(
            isNull(notificationDevicesTable.id),
            ne(
              notificationDevicesTable.profileId,
              notificationsTable.profileId,
            ),
            config.android
              ? eq(notificationDevicesTable.platform, "android")
              : undefined,
            config.ios
              ? eq(notificationDevicesTable.platform, "ios")
              : undefined,
          ),
        ),
      )
      .orderBy(asc(deliveries.nextAttemptAt), asc(deliveries.id))
      .for("update", { of: deliveries, skipLocked: true })
      .limit(1);
    if (!row) return null;
    const token = randomUUID();
    await tx
      .update(deliveries)
      .set({
        state: "processing",
        attempts: row.delivery.attempts + 1,
        leaseToken: token,
        leaseExpiresAt: sql`clock_timestamp() + interval '120 seconds'`,
      })
      .where(eq(deliveries.id, row.delivery.id));
    return { ...row, token };
  });
  if (!claimed) return false;
  let state = "provider_accepted",
    errorCode: string | null = null;
  let attemptedToken:string|null=null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exhausted = claimed.delivery.attempts + 1 >= attemptLimit;
  try {
    // Recheck that the enrollment still belongs to an active recipient
    // before calling the provider. Payloads carry no order/customer data.
    const [current] = await db
      .select({
        platform: notificationDevicesTable.platform,
        token: notificationDevicesTable.token,
        appId: notificationDevicesTable.appId,
      })
      .from(notificationDevicesTable)
      .innerJoin(profilesTable, eq(profilesTable.id, notificationDevicesTable.profileId))
      .where(
        and(
          eq(notificationDevicesTable.id, claimed.delivery.deviceId),
          eq(notificationDevicesTable.profileId, claimed.notification.profileId),
          eq(profilesTable.isActive, true),
        ),
      )
      .limit(1);
    if (!current) {
      state = "unregistered";
      errorCode = "DEVICE_UNREGISTERED";
    } else {
      const expiresAt = notificationPushDeadline(claimed.notification.createdAt);
      pushLifetime(expiresAt, (await databaseNow()).getTime());
      attemptedToken=current.token;
      await Promise.race([
        send(current.platform, current.token, claimed.notification.id, current.appId, expiresAt),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Push acknowledgement timed out")),
            20000,
          );
        }),
      ]);
    }
  } catch (error) {
    const expired = error instanceof PushExpiredError;
    const permanent = invalidToken(error);
    state = expired ? 'failed' : permanent
      ? "invalid_token"
      : exhausted
        ? "failed"
        : "pending";
    errorCode = expired ? 'NOTIFICATION_EXPIRED' : permanent
      ? "INVALID_DEVICE_TOKEN"
      : "PROVIDER_ACKNOWLEDGEMENT_UNCONFIRMED";
  } finally {
    if (timer) clearTimeout(timer);
  }
  await db.transaction(async (tx) => {
    await tx
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(eq(notificationsTable.id, claimed.notification.id))
      .for("update");
    if(state==='invalid_token'&&attemptedToken){
      const [latest]=await tx.select({token:notificationDevicesTable.token}).from(notificationDevicesTable).where(and(eq(notificationDevicesTable.id,claimed.delivery.deviceId),eq(notificationDevicesTable.profileId,claimed.notification.profileId))).for('update').limit(1);
      if(latest&&latest.token!==attemptedToken){state=exhausted?'failed':'pending';errorCode='DEVICE_TOKEN_REFRESHED';}
    }
    const [updated] = await tx
      .update(deliveries)
      .set({
        state,
        errorCode,
        leaseToken: null,
        leaseExpiresAt: null,
        acceptedAt: state === "provider_accepted" ? new Date() : null,
        nextAttemptAt: new Date(
          (await databaseNow(tx)).getTime() +
            Math.min(3600000, 30000 * 2 ** claimed.delivery.attempts),
        ),
      })
      .where(
        and(
          eq(deliveries.id, claimed.delivery.id),
          eq(deliveries.leaseToken, claimed.token),
        ),
      )
      .returning({ id: deliveries.id });
    if (!updated) return;
    if (state === "invalid_token")
      await tx
        .delete(notificationDevicesTable)
        .where(
          and(
            eq(notificationDevicesTable.id, claimed.delivery.deviceId),
            eq(notificationDevicesTable.token, attemptedToken!),
            eq(
              notificationDevicesTable.profileId,
              claimed.notification.profileId,
            ),
          ),
        );
    await summarize(tx, claimed.notification.id);
  });
  if (errorCode)
    logger.warn(
      { notificationId: claimed.notification.id, errorCode },
      "Push acknowledgement unavailable; notification remains in app",
    );
  return true;
}
export async function drainPushBatch(
  stopping: () => boolean = () => false,
  progress: () => Promise<void> = async () => {},
) {
  await fanOutPushNotifications();
  for (let i = 0; i < 25 && !stopping(); i++) {
    if (!(await processPushDelivery())) break;
    await progress();
  }
}
