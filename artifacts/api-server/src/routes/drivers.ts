import { requireCustomerAuth } from "../lib/guest-access";
import {
  randomInt,
  randomUUID,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { CommerceError } from "../lib/commerce-policy";
import { hasDriverAccess } from "../lib/owner-access";
import { notifyOrder, createEarnings, audit } from "../lib/commerce";
import { driverDispatchState } from "./dispatch";
import { databaseNow } from "../lib/database-clock";
import { requireFreshDutyFix } from "../lib/duty-location";
import { presenceIsFresh } from "../lib/driver-presence";
import { requireLockedDriverAccess } from "../lib/driver-access";
import { requireLockedActiveProfile } from "../lib/transaction-access";
import { and, eq, isNull, isNotNull, desc, inArray, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { Router, type IRouter } from "express";
import {
  db,
  deliveriesTable,
  ordersTable,
  orderEventsTable,
  paymentsTable,
  restaurantsTable,
  profilesTable,
  driverPresenceTable,
  deliveryLocationsTable,
  driverApplicationsTable,
  notificationsTable,
  driverOfferDeclinesTable,
} from "@workspace/db";
import { getActiveProfile, requireRole } from "../lib/current-profile";
import { requireAuth } from "../middlewares/require-auth";

const router: IRouter = Router();

// Codes are returned only to the order's customer, never to drivers or notifications.
const handoffDigest = (orderId: string, salt: string, code: string) =>
  createHash("sha256").update(`${orderId}:${salt}:${code}`).digest("hex");
router.post("/orders/:orderId/delivery-code", requireCustomerAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["customer"], res)) return;
  const orderId = String(req.params.orderId);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId,
    )
  )
    throw new CommerceError(400, "Invalid order");
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const salt = randomUUID();
  const expiresAt = await db.transaction(async (tx) => {
    const customer = await requireLockedActiveProfile(tx, profile.id);
    if (customer.role !== "customer")
      throw new CommerceError(403, "Customer access is required");
    const [order] = await tx
      .select()
      .from(ordersTable)
      .where(
        and(
          eq(ordersTable.id, orderId),
          eq(ordersTable.customerProfileId, profile.id),
        ),
      )
      .for("update");
    if (!order) throw new CommerceError(404, "Order not found");
    const [delivery] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.orderId, orderId));
    if (order.status !== "out_for_delivery" || delivery?.status !== "picked_up")
      throw new CommerceError(
        409,
        "A handoff code is available after driver pickup",
      );
    const expiresAt = new Date((await databaseNow(tx)).getTime() + 15 * 60 * 1000);
    await tx
      .update(deliveriesTable)
      .set({
        handoffHash: salt + ":" + handoffDigest(orderId, salt, code),
        handoffExpiresAt: expiresAt,
        handoffAttempts: 0,
      })
      .where(eq(deliveriesTable.id, delivery.id));
    await audit(tx, profile.id, "delivery.handoff_code.issued", orderId);
    return expiresAt;
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ code, expiresAt });
});
router.get("/orders/:orderId/delivery-proof", requireCustomerAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const orderId = String(req.params.orderId);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId,
    )
  )
    throw new CommerceError(400, "Invalid order");
  const [record] = await db
    .select({
      customerId: ordersTable.customerProfileId,
      driverId: deliveriesTable.driverProfileId,
      confirmedAt: deliveriesTable.proofConfirmedAt,
    })
    .from(ordersTable)
    .innerJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .where(eq(ordersTable.id, orderId));
  if (
    !record ||
    (profile.role !== "admin" &&
      record.customerId !== profile.id &&
      record.driverId !== profile.id)
  )
    throw new CommerceError(404, "Delivery proof not found");
  res.setHeader("Cache-Control", "no-store");
  res.json(
    record.confirmedAt
      ? { method: "customer_code", confirmedAt: record.confirmedAt }
      : null,
  );
});

// Drivers can see orders ready for pickup without seeing customer addresses
// until they have successfully claimed a delivery.
router.get("/driver/offers", requireAuth, async (req, res): Promise<void> => {
  res.setHeader("Cache-Control","no-store");
  const showDeclined=z.enum(["true"]).optional().parse(req.query.declined)==="true";
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  if (!profile.driverApproved)
    throw new CommerceError(
      403,
      "Driver approval is required before accessing deliveries",
    );
  const state = await driverDispatchState(profile.id);
  if (!state.online)
    throw new CommerceError(409, "Go online to receive delivery offers");
  if (state.activeOrderId) {
    res.json([]);
    return;
  }
  if (!state.readyForOffers)
    throw new CommerceError(409, "A fresh, server-accepted GPS position is required for new deliveries");
  const offers = await db
    .select({
      orderId: ordersTable.id,
      restaurantId: ordersTable.restaurantId,
      status: ordersTable.status,
      restaurantName: restaurantsTable.name,
      pickupStreet: restaurantsTable.street1,
      pickupCity: restaurantsTable.city,
      pickupRegion: restaurantsTable.region,
      pickupPostalCode: restaurantsTable.postalCode,
      deliveryFeeCents: ordersTable.deliveryFeeCents,
      tipCents: ordersTable.tipCents,
      declineId:driverOfferDeclinesTable.id,
      declinedUntil:driverOfferDeclinesTable.expiresAt,
    })
    .from(ordersTable)
    .innerJoin(
      restaurantsTable,
      eq(restaurantsTable.id, ordersTable.restaurantId),
    )
    .innerJoin(
      paymentsTable,
      and(
        eq(paymentsTable.orderId, ordersTable.id),
        eq(paymentsTable.status, "succeeded"),
      ),
    )
    .leftJoin(deliveriesTable, eq(deliveriesTable.orderId, ordersTable.id))
    .leftJoin(driverOfferDeclinesTable,and(eq(driverOfferDeclinesTable.orderId,ordersTable.id),eq(driverOfferDeclinesTable.driverProfileId,profile.id),gt(driverOfferDeclinesTable.expiresAt,sql`now()`)))
    .where(
      and(
        eq(ordersTable.status, "ready_for_pickup"),
        isNull(deliveriesTable.driverProfileId),
        showDeclined?isNotNull(driverOfferDeclinesTable.id):isNull(driverOfferDeclinesTable.id),
      ),
    )
    .limit(50);
  res.json(offers);
});

router.get(
  "/driver/deliveries",
  requireAuth,
  async (req, res): Promise<void> => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
    if (!profile.driverApproved)
      throw new CommerceError(
        403,
        "Driver approval is required before accessing deliveries",
      );
    res.setHeader("Cache-Control", "no-store");
    const deliveries = await db
      .select({
        orderId: ordersTable.id,
        status: deliveriesTable.status,
        orderStatus: ordersTable.status,
        arrivedAt: deliveriesTable.arrivedAt,
        restaurantName: restaurantsTable.name,
        pickupStreet: restaurantsTable.street1,
        pickupCity: restaurantsTable.city,
        pickupRegion: restaurantsTable.region,
        pickupPostalCode: restaurantsTable.postalCode,
        deliveryAddress: sql<(typeof ordersTable.$inferSelect)["addressSnapshot"] | null>`
          case when (${deliveriesTable.status} = 'assigned' and ${ordersTable.status} = 'ready_for_pickup')
                 or (${deliveriesTable.status} = 'picked_up' and ${ordersTable.status} = 'out_for_delivery')
            then ${ordersTable.addressSnapshot}
            else null
          end`,
      })
      .from(deliveriesTable)
      .innerJoin(ordersTable, eq(ordersTable.id, deliveriesTable.orderId))
      .innerJoin(
        restaurantsTable,
        eq(restaurantsTable.id, ordersTable.restaurantId),
      )
      .where(eq(deliveriesTable.driverProfileId, profile.id))
      .orderBy(desc(deliveriesTable.createdAt))
      .limit(100);
    res.json(deliveries);
  },
);

router.post(
  "/driver/orders/:orderId/claim",
  requireAuth,
  async (req, res): Promise<void> => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
    if (!profile.driverApproved)
      throw new CommerceError(
        403,
        "Driver approval is required before accessing deliveries",
      );
    const { orderId } = req.params;
    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId,
      )
    ) {
      res.status(400).json({ error: "Invalid order ID" });
      return;
    }
    const claimed = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(profilesTable)
        .where(eq(profilesTable.id, profile.id))
        .for("update")
        .limit(1);
      if (!hasDriverAccess(current))
        throw new CommerceError(403, "Driver approval is required");
      const [application] = await tx
        .select()
        .from(driverApplicationsTable)
        .where(eq(driverApplicationsTable.profileId, profile.id));
      if (!hasDriverAccess(current, application))
        throw new CommerceError(
          403,
          "An approved, unexpired driver application is required",
        );
      const [presence] = await tx
        .select()
        .from(driverPresenceTable)
        .where(eq(driverPresenceTable.profileId, profile.id))
        .limit(1);
      const [active] = await tx
        .select()
        .from(deliveriesTable)
        .where(
          and(
            eq(deliveriesTable.driverProfileId, profile.id),
            inArray(deliveriesTable.status, ["assigned", "picked_up"]),
          ),
        )
        .limit(1);
      if (active) {
        if (active.orderId === orderId && active.status === "assigned")
          return true;
        throw new CommerceError(
          409,
          "Finish or release the current delivery before claiming another",
        );
      }

      await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .for("update");

      const now = await databaseNow(tx);
      if (!presenceIsFresh(presence, now))
        throw new CommerceError(409, "Go online before claiming a delivery");
      await requireFreshDutyFix(tx, profile.id, now);
      const [order] = await tx
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .innerJoin(
          paymentsTable,
          and(
            eq(paymentsTable.orderId, ordersTable.id),
            eq(paymentsTable.status, "succeeded"),
          ),
        )
        .where(
          and(
            eq(ordersTable.id, orderId),
            eq(ordersTable.status, "ready_for_pickup"),
          ),
        )
        .limit(1);
      if (!order) return false;
      const [decline]=await tx.select({id:driverOfferDeclinesTable.id}).from(driverOfferDeclinesTable).where(and(eq(driverOfferDeclinesTable.driverProfileId,profile.id),eq(driverOfferDeclinesTable.orderId,orderId),gt(driverOfferDeclinesTable.expiresAt,sql`now()`))).limit(1);
      if(decline)throw new CommerceError(409,"Reconsider your declined offer before claiming this delivery");
      await tx
        .insert(deliveriesTable)
        .values({ orderId, status: "unassigned" })
        .onConflictDoNothing({ target: deliveriesTable.orderId });
      const [updated] = await tx
        .update(deliveriesTable)
        .set({
          driverProfileId: profile.id,
          status: "assigned",
          assignedAt: await databaseNow(tx),
        })
        .where(
          and(
            eq(deliveriesTable.orderId, orderId),
            eq(deliveriesTable.status, "unassigned"),
            isNull(deliveriesTable.driverProfileId),
          ),
        )
        .returning({ id: deliveriesTable.id });
      if (updated) {
        await notifyOrder(
          tx,
          orderId,
          "driver.assigned",
          "Driver assigned (test)",
          "A driver claimed this delivery.",
        );
        await audit(tx, profile.id, "delivery.claimed", orderId);
      }
      return Boolean(updated);
    });
    if (!claimed) {
      res
        .status(409)
        .json({ error: "Delivery unavailable or already claimed" });
      return;
    }
    res.status(201).json({ orderId, status: "assigned" });
  },
);

router.post(
  "/driver/orders/:orderId/release",
  requireAuth,
  async (req, res) => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
    if (!profile.driverApproved)
      throw new CommerceError(403, "Driver approval is required");
    const orderId = req.params.orderId;
    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId,
      )
    )
      throw new CommerceError(400, "Invalid order ID");
    await db.transaction(async (tx) => {
      await requireLockedDriverAccess(tx, profile.id);
      const [order] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .for("update")
        .limit(1);
      if (order?.status !== "ready_for_pickup")
        throw new CommerceError(
          409,
          "Only unpicked deliveries may be released",
        );
      const [delivery] = await tx
        .update(deliveriesTable)
        .set({
          driverProfileId: null,
          status: "unassigned",
          assignedAt: null,
          arrivedAt: null,
        })
        .where(
          and(
            eq(deliveriesTable.orderId, orderId),
            eq(deliveriesTable.driverProfileId, profile.id),
            eq(deliveriesTable.status, "assigned"),
          ),
        )
        .returning();
      if (!delivery)
        throw new CommerceError(
          409,
          "Delivery cannot be released by this driver",
        );
      await tx
        .delete(deliveryLocationsTable)
        .where(eq(deliveryLocationsTable.deliveryId, delivery.id));
      const eventKey = `released:${randomUUID()}`;
      await tx.insert(notificationsTable).values({
        profileId: profile.id,
        orderId,
        eventKey: `${orderId}:${eventKey}`,
        title: "Delivery released (test)",
        body: "You released this delivery before pickup.",
      });
      await audit(tx, profile.id, "delivery.released", orderId);
      await notifyOrder(
        tx,
        orderId,
        eventKey,
        "Finding another driver (test)",
        "The driver released this delivery before pickup.",
      );
    });
    res.json({ orderId, status: "unassigned" });
  },
);

router.post("/driver/orders/:orderId/arrive", requireAuth, async (req, res) => {
  const profile = await getActiveProfile(req, res);
  if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
  if (!profile.driverApproved)
    throw new CommerceError(403, "Driver approval is required");
  // Arrival is an explicit attestation, never a client-supplied GPS verification.
  z.object({}).strict().parse(req.body ?? {});
  const orderId = String(req.params.orderId);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      orderId,
    )
  )
    throw new CommerceError(400, "Invalid order ID");
  const result = await db.transaction(async (tx) => {
    await requireLockedDriverAccess(tx, profile.id);
    const [order] = await tx
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .for("update");
    const [delivery] = await tx
      .select()
      .from(deliveriesTable)
      .where(
        and(
          eq(deliveriesTable.orderId, orderId),
          eq(deliveriesTable.driverProfileId, profile.id),
        ),
      );
    if (
      !order ||
      order.status !== "ready_for_pickup" ||
      delivery?.status !== "assigned"
    )
      throw new CommerceError(
        409,
        "Only the assigned driver can confirm arrival before pickup",
      );
    if (delivery.arrivedAt) return { orderId, arrivedAt: delivery.arrivedAt, verification: "driver_reported" };
    const arrivedAt = await databaseNow(tx);
    await tx
      .update(deliveriesTable)
      .set({ arrivedAt })
      .where(eq(deliveriesTable.id, delivery.id));
    await notifyOrder(
      tx,
      orderId,
      `arrival:${randomUUID()}`,
      "Driver at restaurant (test)",
      "The assigned driver reported arrival at the restaurant. Coordinate pickup in the order.",
    );
    await audit(tx, profile.id, "delivery.arrived", orderId, {
      assignedAt: delivery.assignedAt,
      method: "driver_attestation",
      gpsVerified: false,
    });
    return { orderId, arrivedAt, verification: "driver_reported" };
  });
  res.json(result);
});

router.post(
  "/driver/orders/:orderId/:action",
  requireAuth,
  async (req, res): Promise<void> => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["driver", "admin"], res)) return;
    if (!profile.driverApproved)
      throw new CommerceError(
        403,
        "Driver approval is required before accessing deliveries",
      );
    const { orderId, action } = req.params;
    if (
      typeof orderId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderId,
      ) ||
      typeof action !== "string" ||
      !["pickup", "deliver"].includes(action)
    ) {
      res.status(400).json({ error: "Invalid delivery action" });
      return;
    }
    const fromDelivery = action === "pickup" ? "assigned" : "picked_up";
    const toDelivery = action === "pickup" ? "picked_up" : "delivered";
    const fromOrder =
      action === "pickup" ? "ready_for_pickup" : "out_for_delivery";
    const toOrder = action === "pickup" ? "out_for_delivery" : "delivered";
    const result = await db.transaction(async (tx) => {
      await requireLockedDriverAccess(tx, profile.id);
      await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, orderId))
        .for("update");
      const [delivery] = await tx
        .select()
        .from(deliveriesTable)
        .where(
          and(
            eq(deliveriesTable.orderId, orderId),
            eq(deliveriesTable.driverProfileId, profile.id),
          ),
        )
        .limit(1);
      if (!delivery) return false;
      // Committed proof remains valid after a refund. Replaying the result
      // only reads the assigned driver's existing delivery.
      if (delivery.status === "delivered" && delivery.proofConfirmedAt)
        return "delivered";
      const [payment] = await tx
        .select({ id: paymentsTable.id })
        .from(paymentsTable)
        .where(
          and(
            eq(paymentsTable.orderId, orderId),
            eq(paymentsTable.status, "succeeded"),
          ),
        )
        .limit(1);
      if (!payment) return false;
      if (action === "pickup" && delivery.status === "picked_up")
        return "picked_up";
      if (delivery.status !== fromDelivery) return false;
      const now = await databaseNow(tx);
      if (action === "deliver") {
        const code = req.body?.code;
        if (typeof code !== "string" || !/^\d{6}$/.test(code))
          return "invalid_proof";
        if (
          !delivery.handoffHash ||
          !delivery.handoffExpiresAt ||
          delivery.handoffExpiresAt.getTime() <= now.getTime() ||
          delivery.handoffAttempts >= 5
        )
          return "invalid_proof";
        const [salt, digest] = delivery.handoffHash.split(":");
        const valid =
          digest &&
          timingSafeEqual(
            Buffer.from(handoffDigest(orderId, salt, code), "hex"),
            Buffer.from(digest, "hex"),
          );
        if (!valid) {
          await tx
            .update(deliveriesTable)
            .set({ handoffAttempts: delivery.handoffAttempts + 1 })
            .where(eq(deliveriesTable.id, delivery.id));
          return "invalid_proof";
        }
      }
      const [order] = await tx
        .update(ordersTable)
        .set({ status: toOrder, updatedAt: now })
        .where(
          and(eq(ordersTable.id, orderId), eq(ordersTable.status, fromOrder)),
        )
        .returning({ id: ordersTable.id });
      if (!order) return false;
      const [updated] = await tx
        .update(deliveriesTable)
        .set({
          status: toDelivery,
          ...(action === "pickup"
            ? { pickedUpAt: now }
            : {
                deliveredAt: now,
                proofConfirmedAt: now,
                handoffHash: null,
                handoffExpiresAt: null,
              }),
        })
        .where(
          and(
            eq(deliveriesTable.id, delivery.id),
            eq(deliveriesTable.status, fromDelivery),
            eq(deliveriesTable.driverProfileId, profile.id),
          ),
        )
        .returning({ id: deliveriesTable.id });
      if (!updated)
        throw new Error("Concurrent delivery update; transaction rolled back");
      await tx.insert(orderEventsTable).values({
        orderId,
        actorProfileId: profile.id,
        fromStatus: fromOrder,
        toStatus: toOrder,
        note: "Driver delivery update",
      });
      if (action === "deliver") {
        await createEarnings(tx, orderId);
        await tx
          .delete(deliveryLocationsTable)
          .where(eq(deliveryLocationsTable.deliveryId, delivery.id));
      }
      await notifyOrder(
        tx,
        orderId,
        toOrder,
        `Order ${toOrder.replaceAll("_", " ")} (test)`,
        "Your delivery status has changed.",
      );
      await audit(tx, profile.id, `delivery.${action}`, orderId);
      return toDelivery;
    });
    if (result === "invalid_proof") {
      res.status(400).json({
        error:
          "Enter the customer’s valid handoff code. After five failed attempts or expiry, ask the customer to generate a new code.",
      });
      return;
    }
    if (!result) {
      res.status(409).json({ error: "Delivery cannot be updated" });
      return;
    }
    res.json({ orderId, status: result });
  },
);

export default router;
