import { requireCustomerAuth } from "../lib/guest-access";
import { randomUUID } from "node:crypto";
import { hasDriverAccess, isOwnerDriver } from "../lib/owner-access";
import { audit, notifyOrder } from "../lib/commerce";
import {
  driverDutyLocationsTable,
  driverApplicationsTable,
  driverOfferDeclinesTable,
} from "@workspace/db";
import { and, desc, eq, inArray, lt, gt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Router, type IRouter } from "express";
import { z } from "zod";
import {
  db,
  profilesTable,
  driverPresenceTable,
  deliveriesTable,
  deliveryLocationsTable,
  ordersTable,
  restaurantsTable,
  paymentsTable,
  notificationsTable,
} from "@workspace/db";
import { getActiveProfile, requireRole } from "../lib/current-profile";
import { lockAdministratorAndTarget } from "../lib/transaction-access";
import { requireAuth } from "../middlewares/require-auth";
import { CommerceError } from "../lib/commerce-policy";
import { databaseNow } from "../lib/database-clock";
import { dutyGpsStatus, foregroundRecoveryMs, gpsFreshMs, gpsFutureToleranceMs, presenceIsFresh } from "../lib/driver-presence";
import { requireFreshDutyFix } from "../lib/duty-location";
export { presenceFreshMs } from "../lib/driver-presence";
const router: IRouter = Router();
const uuid = z.string().uuid();
const dutyPosition = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
  accuracyMeters: z.number().finite().min(0).max(10000),
  observedAt: z.coerce.date(),
}).strict();

function requireCurrentPosition(position: z.infer<typeof dutyPosition>, now: Date) {
  const age = now.getTime() - position.observedAt.getTime();
  if (age >= gpsFreshMs || age < -gpsFutureToleranceMs)
    throw new CommerceError(400, "Location timestamp is stale or in the future");
}

export async function driverDispatchState(profileId: string) {
  const [presence] = await db
    .select()
    .from(driverPresenceTable)
    .where(eq(driverPresenceTable.profileId, profileId))
    .limit(1);
  const [active] = await db
    .select({ orderId: deliveriesTable.orderId })
    .from(deliveriesTable)
    .where(
      and(
        eq(deliveriesTable.driverProfileId, profileId),
        inArray(deliveriesTable.status, ["assigned", "picked_up"]),
      ),
    )
    .limit(1);
  const [fix] = await db.select().from(driverDutyLocationsTable)
    .where(eq(driverDutyLocationsTable.profileId, profileId));
  const now = await databaseNow();
  const online = presenceIsFresh(presence, now);
  const gpsStatus = dutyGpsStatus(fix, now);
  return {
    available: presence?.available ?? false,
    online,
    gpsStatus,
    readyForOffers: online && gpsStatus === "fresh" && !active,
    activeOrderId: active?.orderId ?? null,
  };
}
router.get("/driver/availability", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  const state = await driverDispatchState(profile.id);
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ...state,
    approved: profile.driverApproved,
    ownerDriverAccess: isOwnerDriver(profile),
    readyForOffers: profile.driverApproved && state.readyForOffers,
  });
});
router.put("/driver/availability", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  const { available, position, dutySessionId: expectedSession } = z.discriminatedUnion("available", [
    z.object({ available: z.literal(true), position: dutyPosition.optional(), dutySessionId: z.undefined().optional() }).strict(),
    z.object({ available: z.literal(false), dutySessionId: uuid.optional(), position: z.undefined().optional() }).strict(),
  ]).parse(req.body);
  const dutySessionId = available ? randomUUID() : null;
  if (available && !profile.driverApproved)
    throw new CommerceError(
      403,
      "Driver approval and an unexpired license are required",
    );
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(profilesTable)
      .where(eq(profilesTable.id, profile.id))
      .for("update")
      .limit(1);
    const [application] = await tx.select().from(driverApplicationsTable).where(eq(driverApplicationsTable.profileId, profile.id));
    if (available && !hasDriverAccess(current, application))
      throw new CommerceError(403, "Driver approval is required to go online");
    const [previous] = await tx
      .select()
      .from(driverPresenceTable)
      .where(eq(driverPresenceTable.profileId, profile.id));
    if (expectedSession && (previous?.dutySessionId !== expectedSession || !previous.available))
      throw new CommerceError(409, "This duty session has ended");
    const now = await databaseNow(tx);
    if (position) requireCurrentPosition(position, now);
    // Every explicit start begins a new session. Old coordinates and browser
    // recovery requests cannot make the new session eligible.
    await tx.delete(driverDutyLocationsTable).where(eq(driverDutyLocationsTable.profileId, profile.id));
    if (!available)
      await tx.delete(deliveryLocationsTable).where(eq(deliveryLocationsTable.driverProfileId, profile.id));
    if (position)
      await tx.insert(driverDutyLocationsTable).values({ ...position, profileId: profile.id, receivedAt: now });
    if (previous?.available !== available)
      await audit(tx, profile.id, "driver.availability.updated", profile.id, {
        available,
      });
    await tx
      .insert(driverPresenceTable)
      .values({ profileId: profile.id, available, dutySessionId, heartbeatAt: now })
      .onConflictDoUpdate({
        target: driverPresenceTable.profileId,
        set: { available, dutySessionId, heartbeatAt: now },
      });
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ ...(await driverDispatchState(profile.id)), dutySessionId });
});
router.post("/driver/heartbeat", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  if (!profile.driverApproved)
    throw new CommerceError(403, "Driver approval is required");
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(profilesTable)
      .where(eq(profilesTable.id, profile.id))
      .for("update");
    const [presence] = await tx
      .select()
      .from(driverPresenceTable)
      .where(eq(driverPresenceTable.profileId, profile.id));
    const [application] = await tx.select().from(driverApplicationsTable).where(eq(driverApplicationsTable.profileId, profile.id));
    const now = await databaseNow(tx);
    if (!hasDriverAccess(current, application) || !presenceIsFresh(presence, now))
      throw new CommerceError(
        409,
        "Reconnect explicitly before returning on duty",
      );
    await tx
      .update(driverPresenceTable)
      .set({ heartbeatAt: now })
      .where(eq(driverPresenceTable.profileId, profile.id));
  });
  res.json({ online: true });
});

router.post("/driver/location", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  if (!profile.driverApproved)
    throw new CommerceError(403, "Driver approval is required");
  const { dutySessionId, ...position } = dutyPosition.extend({ dutySessionId: uuid.optional() }).parse(req.body);
  const accepted = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(profilesTable)
      .where(eq(profilesTable.id, profile.id))
      .for("update");
    const [presence] = await tx
      .select()
      .from(driverPresenceTable)
      .where(eq(driverPresenceTable.profileId, profile.id));
    const [application] = await tx.select().from(driverApplicationsTable).where(eq(driverApplicationsTable.profileId, profile.id));
    const now = await databaseNow(tx);
    if (!hasDriverAccess(current, application))
      throw new CommerceError(403, "Driver approval is required");
    const leaseAge = presence ? now.getTime() - presence.heartbeatAt.getTime() : Infinity;
    const sameSession = dutySessionId && presence?.available && presence.dutySessionId === dutySessionId &&
      leaseAge >= 0 && leaseAge < foregroundRecoveryMs;
    if (dutySessionId ? !sameSession : !presenceIsFresh(presence, now))
      throw new CommerceError(409, "Go online before sharing duty location");
    requireCurrentPosition(position, now);
    const [previous] = await tx
      .select()
      .from(driverDutyLocationsTable)
      .where(eq(driverDutyLocationsTable.profileId, profile.id));
    if (previous && position.observedAt <= previous.observedAt) return false;
    await tx
      .insert(driverDutyLocationsTable)
      .values({ profileId: profile.id, ...position, receivedAt: now })
      .onConflictDoUpdate({
        target: driverDutyLocationsTable.profileId,
        set: { ...position, receivedAt: now },
      });
    if (sameSession)
      await tx.update(driverPresenceTable).set({ heartbeatAt: now })
        .where(eq(driverPresenceTable.profileId, profile.id));
    return true;
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ accepted });
});

router.post(
  "/driver/orders/:orderId/location",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
    const orderId = uuid.parse(req.params.orderId);
    if (!profile.driverApproved)
      throw new CommerceError(403, "Driver access is required");
    const position = z
      .object({
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
        accuracyMeters: z.number().finite().min(0).max(10000),
        observedAt: z.coerce.date(),
      })
      .strict()
      .parse(req.body);
    const result = await db.transaction(async (tx) => {
      // Keep the same profile-before-order lock order used by driver claim.
      const [current] = await tx.select().from(profilesTable)
        .where(eq(profilesTable.id, profile.id)).for("update");
      const [application] = await tx.select().from(driverApplicationsTable)
        .where(eq(driverApplicationsTable.profileId, profile.id));
      if (!hasDriverAccess(current, application))
        throw new CommerceError(403, "Driver access is required");
      const [presence] = await tx.select().from(driverPresenceTable)
        .where(eq(driverPresenceTable.profileId, profile.id));
      if (!presence?.available) throw new CommerceError(409, "Go online before sharing delivery location");
      const [order] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .for("update")
        .limit(1);
      const now = await databaseNow(tx);
      const age = now.getTime() - position.observedAt.getTime();
      if (age > 120000 || age < -30000) throw new CommerceError(400, "Location timestamp is stale or in the future");
      const [delivery] = await tx
        .select()
        .from(deliveriesTable)
        .where(
          and(
            eq(deliveriesTable.orderId, orderId),
            eq(deliveriesTable.driverProfileId, profile.id),
            inArray(deliveriesTable.status, ["assigned", "picked_up"]),
          ),
        )
        .limit(1);
      if (
        !order ||
        !["ready_for_pickup", "out_for_delivery"].includes(order.status) ||
        !delivery
      )
        throw new CommerceError(
          403,
          "Only the assigned driver can share an active delivery location",
        );
      // A driver may reclaim the same order after release. A queued fix from
      // the earlier assignment must not repopulate the customer's tracking.
      if (delivery.assignedAt && position.observedAt < delivery.assignedAt)
        return { accepted: false, reason: "before_assignment" };
      const [previous] = await tx
        .select()
        .from(deliveryLocationsTable)
        .where(eq(deliveryLocationsTable.deliveryId, delivery.id))
        .limit(1);
      if (previous && previous.observedAt >= position.observedAt)
        return { accepted: false, reason: "older_position" };
      if (previous && now.getTime() - previous.receivedAt.getTime() < 5000)
        throw new CommerceError(
          429,
          "Location updates are limited to one every five seconds",
        );
      await tx
        .insert(deliveryLocationsTable)
        .values({
          ...position,
          deliveryId: delivery.id,
          driverProfileId: profile.id,
          receivedAt: now,
        })
        .onConflictDoUpdate({
          target: deliveryLocationsTable.deliveryId,
          set: {
            ...position,
            driverProfileId: profile.id,
            receivedAt: now,
          },
        });
      return { accepted: true };
    });
    res.status(202).json(result);
  },
);
router.get("/orders/:orderId/tracking", requireCustomerAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const orderId = uuid.parse(req.params.orderId);
  const courier = alias(profilesTable, "tracking_courier");
  const [snapshot] = await db
    .select({
      customerId: ordersTable.customerProfileId,
      restaurantOwnerId: restaurantsTable.ownerProfileId,
      status: ordersTable.status,
      viewer: {
        role: profilesTable.role,
        clerkUserId: profilesTable.clerkUserId,
        isActive: profilesTable.isActive,
        driverApproved: profilesTable.driverApproved,
      },
      application: {
        status: driverApplicationsTable.status,
        licenseExpiresOn: driverApplicationsTable.licenseExpiresOn,
      },
      delivery: {
        driverProfileId: deliveriesTable.driverProfileId,
        status: deliveriesTable.status,
        arrivedAt: deliveriesTable.arrivedAt,
        pickedUpAt: deliveriesTable.pickedUpAt,
        deliveredAt: deliveriesTable.deliveredAt,
      },
      assignedDriver: { displayName: courier.displayName },
      location: {
        latitude: deliveryLocationsTable.latitude,
        longitude: deliveryLocationsTable.longitude,
        accuracyMeters: deliveryLocationsTable.accuracyMeters,
        observedAt: deliveryLocationsTable.observedAt,
      },
    })
    .from(ordersTable)
    .innerJoin(profilesTable, eq(profilesTable.id, profile.id))
    .leftJoin(driverApplicationsTable, eq(driverApplicationsTable.profileId, profilesTable.id))
    .leftJoin(restaurantsTable, eq(restaurantsTable.id, ordersTable.restaurantId))
    .leftJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .leftJoin(courier, eq(courier.id, deliveriesTable.driverProfileId))
    .leftJoin(deliveryLocationsTable, and(
      eq(deliveryLocationsTable.deliveryId, deliveriesTable.id),
      eq(deliveryLocationsTable.driverProfileId, deliveriesTable.driverProfileId),
    ))
    .where(eq(ordersTable.id, orderId))
    .limit(1);
  if (!snapshot) throw new CommerceError(404, "Order not found");
  const { viewer, application, delivery, assignedDriver, location, status } = snapshot;
  if (!viewer.isActive || (
    viewer.role !== "admin" &&
    snapshot.customerId !== profile.id &&
    snapshot.restaurantOwnerId !== profile.id &&
    !(delivery?.driverProfileId === profile.id && hasDriverAccess(viewer, application))
  ))
    throw new CommerceError(403, "You cannot view this delivery");

  const active = status === "ready_for_pickup" || status === "out_for_delivery";
  const now = await databaseNow();
  const age = location ? now.getTime() - location.observedAt.getTime() : null;
  const fresh = age !== null && age <= 120000 && age >= -30000;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    orderId,
    status,
    driverAssigned: Boolean(delivery?.driverProfileId),
    assignedDriver,
    deliveryStatus: delivery?.status ?? "unassigned",
    arrivedAt: delivery?.arrivedAt ?? null,
    arrivalVerification: delivery?.arrivedAt ? "driver_reported" : null,
    pickedUpAt: delivery?.pickedUpAt ?? null,
    deliveredAt: delivery?.deliveredAt ?? null,
    location: active && fresh ? location : null,
    locationStatus: !active
      ? "not_active"
      : !location
        ? "not_shared"
        : fresh
          ? "current"
          : "stale",
  });
});
// Lock the administrator and destination driver in profile ID order before the order.
// An observed assignment token prevents stale operator actions from replacing newer work.
router.post(
  "/admin/orders/:orderId/assignment",
  requireAuth,
  async (req, res) => {
    const actor = await getActiveProfile(req, res);
    if (!actor || !requireRole(actor, ["admin"], res)) return;
    const orderId = uuid.parse(req.params.orderId);
    const input = z
      .object({
        driverProfileId: uuid.nullable(),
        expectedDriverProfileId: uuid.nullable(),
        expectedAssignedAt: z.string().datetime().nullable(),
        reason: z.string().trim().min(5).max(500),
      })
      .strict()
      .parse(req.body);
    const result = await db.transaction(async (tx) => {
      const driver = await lockAdministratorAndTarget(tx, actor.id, input.driverProfileId ?? actor.id);
      const [order] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .for("update");
      if (!order || order.status !== "ready_for_pickup")
        throw new CommerceError(
          409,
          "Only ready, unpicked orders can be assigned or released",
        );
      if (input.driverProfileId) {
        const [application] = await tx
          .select()
          .from(driverApplicationsTable)
          .where(eq(driverApplicationsTable.profileId, input.driverProfileId));
        const [presence] = await tx
          .select()
          .from(driverPresenceTable)
          .where(eq(driverPresenceTable.profileId, input.driverProfileId));
        if (!driver || !hasDriverAccess(driver, application))
          throw new CommerceError(
            409,
            "Select an active, approved driver with an unexpired application",
          );
        const now = await databaseNow(tx);
        if (input.driverProfileId !== input.expectedDriverProfileId) {
          if (!presenceIsFresh(presence, now))
            throw new CommerceError(409, "The selected driver must be online");
          await requireFreshDutyFix(tx, driver.id, now);
        }
        const [decline] = await tx
          .select({ id: driverOfferDeclinesTable.id })
          .from(driverOfferDeclinesTable)
          .where(and(
            eq(driverOfferDeclinesTable.driverProfileId, driver.id),
            eq(driverOfferDeclinesTable.orderId, orderId),
            gt(driverOfferDeclinesTable.expiresAt, now),
          ))
          .limit(1);
        if (decline)
          throw new CommerceError(409, "This driver declined the offer. Choose another driver or ask them to reconsider.");
        const [busy] = await tx
          .select()
          .from(deliveriesTable)
          .where(
            and(
              eq(deliveriesTable.driverProfileId, driver.id),
              inArray(deliveriesTable.status, ["assigned", "picked_up"]),
            ),
          )
          .limit(1);
        if (busy && busy.orderId !== orderId)
          throw new CommerceError(
            409,
            "The selected driver already has an active delivery",
          );
      }
      const [payment] = await tx
        .select()
        .from(paymentsTable)
        .where(
          and(
            eq(paymentsTable.orderId, orderId),
            eq(paymentsTable.status, "succeeded"),
          ),
        );
      if (!payment)
        throw new CommerceError(409, "A confirmed payment is required");
      const [previous] = await tx
        .select()
        .from(deliveriesTable)
        .where(eq(deliveriesTable.orderId, orderId));
      if (
        (previous?.driverProfileId ?? null) !== input.expectedDriverProfileId ||
        (previous?.assignedAt?.toISOString() ?? null) !==
          input.expectedAssignedAt
      )
        throw new CommerceError(
          409,
          "Assignment changed. Refresh dispatch before trying again",
        );
      if (previous && !["unassigned", "assigned"].includes(previous.status))
        throw new CommerceError(409, "This delivery cannot be reassigned");
      if ((previous?.driverProfileId ?? null) === input.driverProfileId)
        return {
          orderId,
          status: previous?.status ?? "unassigned",
          driverProfileId: previous?.driverProfileId ?? null,
          assignedAt: previous?.assignedAt ?? null,
        };
      const status = input.driverProfileId ? "assigned" : "unassigned";
      const assignedAt = input.driverProfileId
        ? new Date(
            Math.max((await databaseNow(tx)).getTime(), (previous?.assignedAt?.getTime() ?? 0) + 1),
          )
        : null;
      const [delivery] = await tx
        .insert(deliveriesTable)
        .values({
          orderId,
          driverProfileId: input.driverProfileId,
          status,
          assignedAt,
        })
        .onConflictDoUpdate({
          target: deliveriesTable.orderId,
          set: {
            driverProfileId: input.driverProfileId,
            status,
            assignedAt,
            arrivedAt: null,
            handoffHash: null,
            handoffExpiresAt: null,
            handoffAttempts: 0,
          },
        })
        .returning();
      await tx
        .delete(deliveryLocationsTable)
        .where(eq(deliveryLocationsTable.deliveryId, delivery.id));
      const event = `assignment:${randomUUID()}`;
      await notifyOrder(
        tx,
        orderId,
        event,
        input.driverProfileId
          ? "Driver assigned (test)"
          : "Finding another driver (test)",
        "Dispatch updated the delivery assignment. Open the order for current instructions.",
      );
      if (previous?.driverProfileId)
        await tx
          .insert(notificationsTable)
          .values({
            profileId: previous.driverProfileId,
            orderId,
            eventKey: `${orderId}:${event}`,
            title: "Assignment removed (test)",
            body: "Dispatch removed this assignment. Do not pick up this order.",
          })
          .onConflictDoNothing();
      await audit(tx, actor.id, "delivery.assignment.updated", orderId, {
        previousDriverProfileId: previous?.driverProfileId ?? null,
        driverProfileId: input.driverProfileId,
        reason: input.reason,
        previousAssignedAt: input.expectedAssignedAt,
        assignedAt,
      });
      return {
        orderId,
        status,
        driverProfileId: input.driverProfileId,
        assignedAt,
      };
    });
    res.json(result);
  },
);

router.get("/admin/dispatch", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["admin"], res)) return;
  const orders = await db
    .select({
      orderId: ordersTable.id,
      status: ordersTable.status,
      placedAt: ordersTable.placedAt,
      restaurantName: restaurantsTable.name,
      pickupStreet: restaurantsTable.street1,
      pickupCity: restaurantsTable.city,
      pickupRegion: restaurantsTable.region,
      pickupPostalCode: restaurantsTable.postalCode,
      deliveryAddress: ordersTable.addressSnapshot,
      driverProfileId: deliveriesTable.driverProfileId,
      assignedAt: deliveriesTable.assignedAt,
      arrivedAt: deliveriesTable.arrivedAt,
      trackingLocation: { observedAt: deliveryLocationsTable.observedAt, receivedAt: deliveryLocationsTable.receivedAt },
    })
    .from(ordersTable)
    .innerJoin(
      restaurantsTable,
      eq(restaurantsTable.id, ordersTable.restaurantId),
    )
    .leftJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .leftJoin(deliveryLocationsTable, and(eq(deliveryLocationsTable.deliveryId, deliveriesTable.id), eq(deliveryLocationsTable.driverProfileId, deliveriesTable.driverProfileId)))
    .where(
      inArray(ordersTable.status, [
        "accepted",
        "preparing",
        "ready_for_pickup",
        "out_for_delivery",
      ]),
    )
    .orderBy(ordersTable.placedAt)
    .limit(200);
  const drivers = await db
    .select({
      profileId: profilesTable.id,
      clerkUserId: profilesTable.clerkUserId,
      role: profilesTable.role,
      displayName: profilesTable.displayName,
      approved: profilesTable.driverApproved,
      isActive: profilesTable.isActive,
      available: driverPresenceTable.available,
      heartbeatAt: driverPresenceTable.heartbeatAt,
      dutyLocation: driverDutyLocationsTable,
      applicationStatus: driverApplicationsTable.status,
      licenseExpiresOn: driverApplicationsTable.licenseExpiresOn,
    })
    .from(profilesTable)
    .leftJoin(
      driverPresenceTable,
      eq(driverPresenceTable.profileId, profilesTable.id),
    )
    .leftJoin(
      driverDutyLocationsTable,
      eq(driverDutyLocationsTable.profileId, profilesTable.id),
    )
    .leftJoin(
      driverApplicationsTable,
      eq(driverApplicationsTable.profileId, profilesTable.id),
    )
    .where(inArray(profilesTable.role, ["driver", "admin"]))
    .limit(200);
  const activeAssignments = drivers.length
    ? await db
        .select({
          driverProfileId: deliveriesTable.driverProfileId,
          orderId: deliveriesTable.orderId,
        })
        .from(deliveriesTable)
        .where(
          and(
            inArray(
              deliveriesTable.driverProfileId,
              drivers.map((d) => d.profileId),
            ),
            inArray(deliveriesTable.status, ["assigned", "picked_up"]),
          ),
        )
    : [];
  const mapKey = process.env.ROCOEATS_GOOGLE_MAPS_BROWSER_KEY?.trim();
  const mapId = process.env.ROCOEATS_GOOGLE_MAPS_MAP_ID?.trim();
  // Only the browser-restricted key and map ID belong in this admin response.
  // Omit when unset so previously configured web bundles keep working.
  const mapConfig =
    mapKey === undefined && mapId === undefined
      ? undefined
      : mapKey && mapId && mapId !== "DEMO_MAP_ID"
        ? { browserKey: mapKey, mapId }
        : null;
  res.setHeader("Cache-Control", "no-store");
  const now = await databaseNow();
  res.json({
    mapConfig,
    orders: orders.map(({ trackingLocation, ...o }) => ({
      ...o,
      trackingLocationStatus: dutyGpsStatus(trackingLocation, now),
      waitingMinutes: Math.max(0, Math.floor((now.getTime() - o.placedAt.getTime()) / 60000)),
    })),
    drivers: drivers.map(
      ({
        dutyLocation,
        applicationStatus,
        licenseExpiresOn,
        clerkUserId,
        role,
        ...d
      }) => {
        const approved = hasDriverAccess(
          {
            clerkUserId,
            role,
            isActive: d.isActive,
            driverApproved: d.approved,
          },
          applicationStatus
            ? {
                status: applicationStatus,
                licenseExpiresOn: licenseExpiresOn ?? "",
              }
            : null,
        );
        const online = Boolean(
          d.isActive &&
          approved &&
          presenceIsFresh(d, now),
        );
        const activeOrder = activeAssignments.find(
          (o) => o.driverProfileId === d.profileId,
        );
        const location =
          online &&
          dutyLocation &&
          now.getTime() - dutyLocation.receivedAt.getTime() >= 0 && now.getTime() - dutyLocation.receivedAt.getTime() < 15 * 60 * 1000
            ? {
                latitude: dutyLocation.latitude,
                longitude: dutyLocation.longitude,
                accuracyMeters: dutyLocation.accuracyMeters,
                observedAt: dutyLocation.observedAt,
                receivedAt: dutyLocation.receivedAt,
              }
            : null;
        const gpsStatus = dutyGpsStatus(dutyLocation, now);
        return {
          ...d,
          approved,
          online,
          readyForOffers: online && gpsStatus === "fresh" && !activeOrder,
          activeOrderId: activeOrder?.orderId ?? null,
          status: !d.isActive
            ? "suspended"
            : !approved
              ? "unapproved"
              : !d.available
                ? "offline"
                : !online
                  ? "disconnected"
                  : activeOrder
                    ? "delivering"
                    : gpsStatus === "fresh" ? "available" : "waiting_for_gps",
          location,
          locationStatus: online ? gpsStatus : "not_sharing",
        };
      },
    ),
  });
});
export default router;
