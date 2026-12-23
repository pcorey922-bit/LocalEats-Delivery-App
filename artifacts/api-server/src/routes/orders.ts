import { requireLaunchServiceArea } from '../lib/municipal-delivery';
import { telephoneConfirmationsTable, notificationsTable } from "@workspace/db";
import { guestSessionsTable } from "@workspace/db";
import type { GuestRequest } from "../lib/guest-access";
import { requireCustomerAuth } from "../lib/guest-access";
import { requireOrderingEnabled } from "../lib/commerce-policy";
import { readTimingPolicy } from "../lib/order-timing";
import { databaseNow } from "../lib/database-clock";
import { ensureInventory, inventoryQuantities } from "../lib/inventory";
import { customize } from "../../../../lib/api-zod/src/modifiers";
import {
  ensureAccepting,
  ensureCapacity,
} from "../lib/restaurant-availability";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  readPricing,
  notifyOrder,
  audit,
  cancelOrRefundOrder,
} from "../lib/commerce";
import {
  calculatePrice,
  CommerceError,
  paymentMode,
} from "../lib/commerce-policy";
import { requirePaymentProvider } from "../lib/payment-provider";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  CreateMyOrderBody,
  CreateMyOrderResponse,
  GetMyOrderParams,
  GetMyOrderResponse,
  ListMyOrdersResponse,
  UpdateOrderStatusBody,
  UpdateOrderStatusParams,
  UpdateOrderStatusResponse,
} from "@workspace/api-zod";
import {
  addressesTable,
  db,
  menuItemsTable,
  orderEventsTable,
  orderItemsTable,
  ordersTable,
  paymentsTable,
  profilesTable,
  platformSettingsTable,
  restaurantsTable,
  type Profile,
} from "@workspace/db";
import { getActiveProfile, requireRole } from "../lib/current-profile";
import { requireLockedActiveProfile } from "../lib/transaction-access";
import {
  canTransitionOrderStatus,
  type OrderStatus,
} from "../lib/order-lifecycle";
import { requireAuth } from "../middlewares/require-auth";

const router: IRouter = Router();

async function readOrders(orderIds: string[], viewer: Pick<Profile, "id" | "role">) {
  if (orderIds.length === 0) return [];

  const [rows, items, events, payments] = await Promise.all([
    db
      .select({
        order: ordersTable,
        restaurantName: restaurantsTable.name,
        customerName: profilesTable.displayName,
      })
      .from(ordersTable)
      .innerJoin(
        restaurantsTable,
        eq(ordersTable.restaurantId, restaurantsTable.id),
      )
      .innerJoin(
        profilesTable,
        eq(ordersTable.customerProfileId, profilesTable.id),
      )
      .where(inArray(ordersTable.id, orderIds))
      .orderBy(desc(ordersTable.placedAt)),
    db
      .select()
      .from(orderItemsTable)
      .where(inArray(orderItemsTable.orderId, orderIds))
      .orderBy(asc(orderItemsTable.createdAt)),
    db
      .select()
      .from(orderEventsTable)
      .where(inArray(orderEventsTable.orderId, orderIds))
      .orderBy(asc(orderEventsTable.createdAt)),
    db
      .select()
      .from(paymentsTable)
      .where(inArray(paymentsTable.orderId, orderIds)),
  ]);

  const itemsByOrder = new Map<string, typeof items>();
  for (const item of items) {
    const list = itemsByOrder.get(item.orderId) ?? [];
    list.push(item);
    itemsByOrder.set(item.orderId, list);
  }
  const eventsByOrder = new Map<string, typeof events>();
  for (const event of events) {
    const list = eventsByOrder.get(event.orderId) ?? [];
    list.push(event);
    eventsByOrder.set(event.orderId, list);
  }
  const paymentsByOrder = new Map(
    payments.map((payment) => [payment.orderId, payment]),
  );

  return rows.map(({ order, restaurantName, customerName }) => {
    if (!order.addressSnapshot) {
      throw new Error(`Order ${order.id} has no delivery-address snapshot`);
    }
    const payment = paymentsByOrder.get(order.id);
    return {
      id: order.id,
      restaurantId: order.restaurantId,
      restaurantName,
      customerProfileId: order.customerProfileId,
      customerName,
      status: order.status,
      subtotalCents: order.subtotalCents,
      deliveryFeeCents: order.deliveryFeeCents,
      serviceFeeCents: order.serviceFeeCents,
      taxCents: order.taxCents,
      tipCents: order.tipCents,
      totalCents: order.totalCents,
      paymentStatus: payment?.status ?? "none",
      paymentCollected: payment?.status === "succeeded",
      deliveryAddress: viewer.role === "admin" || viewer.id === order.customerProfileId
        ? order.addressSnapshot
        : null,
      items: (itemsByOrder.get(order.id) ?? []).map((item) => ({
        id: item.id,
        menuItemId: item.menuItemId,
        itemName: item.itemNameSnapshot,
        modifierSnapshot: item.modifierSnapshot,
        unitPriceCents: item.unitPriceCents,
        quantity: item.quantity,
        specialInstructions: item.specialInstructions,
      })),
      events: (eventsByOrder.get(order.id) ?? []).map((event) => ({
        id: event.id,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        note: event.note,
        createdAt: event.createdAt,
      })),
      placedAt: order.placedAt,
    };
  });
}

router.post(
  ["/orders", "/orders/quote"],
  requireCustomerAuth,
  async (req, res): Promise<void> => {
    const profile = await getActiveProfile(req, res);
    if (!profile || !requireRole(profile, ["customer"], res)) return;

    const parsed = CreateMyOrderBody.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: "Review the restaurant, address, and order items" });
      return;
    }

    const isQuote = req.path.endsWith("/quote");
    const mode = isQuote ? paymentMode() : requirePaymentProvider();
    const requestKey = isQuote
      ? null
      : `${profile.id}:${z.string().uuid().parse(req.header("Idempotency-Key"))}`;
    const requestHash = createHash("sha256")
      .update(JSON.stringify(parsed.data))
      .digest("hex");
    if (requestKey) {
      const [existing] = await db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.requestKey, requestKey))
        .limit(1);
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw new CommerceError(
            409,
            "Idempotency key was already used for a different order",
          );
        const [view] = await readOrders([existing.id], profile);
        res.status(200).json(CreateMyOrderResponse.parse(view));
        return;
      }
    }

    if (!isQuote) requireOrderingEnabled();

    const [restaurant] = await db
      .select()
      .from(restaurantsTable)
      .where(
        and(
          eq(restaurantsTable.id, parsed.data.restaurantId),
          eq(restaurantsTable.status, "approved"),
        ),
      )
      .limit(1);
    if (!restaurant) {
      res
        .status(409)
        .json({ error: "This restaurant is not currently accepting orders" });
      return;
    }

    await ensureAccepting(restaurant);

    const [address] = await db
      .select()
      .from(addressesTable)
      .where(
        and(
          eq(addressesTable.id, parsed.data.addressId),
          eq(addressesTable.profileId, profile.id),
        ),
      )
      .limit(1);
    if (!address) {
      res.status(404).json({ error: "Saved delivery address not found" });
      return;
    }

    const itemIds = [
      ...new Set(parsed.data.items.map((item) => item.menuItemId)),
    ];
    const availableItems = await db
      .select()
      .from(menuItemsTable)
      .where(
        and(
          eq(menuItemsTable.restaurantId, restaurant.id),
          eq(menuItemsTable.isAvailable, true),
          inArray(menuItemsTable.id, itemIds),
        ),
      );
    if (availableItems.length !== itemIds.length) {
      res.status(409).json({ error: "One or more menu items are unavailable" });
      return;
    }

    const itemsById = new Map(availableItems.map((item) => [item.id, item]));
    if (isQuote) ensureInventory(availableItems, parsed.data.items);
    const customizations = parsed.data.items.map((line) => {
      try {
        return customize(
          itemsById.get(line.menuItemId)!.modifierGroups,
          line.modifiers,
        );
      } catch (error) {
        throw new CommerceError(
          400,
          error instanceof Error ? error.message : "Invalid modifiers",
        );
      }
    });
    const subtotalCents = parsed.data.items.reduce((sum, line, index) => {
      const menuItem = itemsById.get(line.menuItemId);
      return (
        sum +
        ((menuItem?.priceCents ?? 0) + customizations[index].extraCents) *
          line.quantity
      );
    }, 0);
    if (!Number.isSafeInteger(subtotalCents) || subtotalCents > 2_147_483_647) {
      res
        .status(400)
        .json({ error: "Order total exceeds the supported limit" });
      return;
    }

    const pricing = await readPricing();
    await requireLaunchServiceArea(restaurant, address, pricing.allowedPostalCodes);
    const price = calculatePrice(
      subtotalCents,
      parsed.data.tipCents ?? 0,
      pricing,
    );
    if (isQuote) {
      await ensureCapacity(restaurant);
      res.json({
        ...price,
        testMode: true,
        taxNotice:
          "Illustrative test tax configuration; not a production tax determination.",
      });
      return;
    }
    if (parsed.data.expectedTotalCents !== price.totalCents)
      throw new CommerceError(
        409,
        "Pricing changed. Review a fresh quote before placing the order",
      );

    const addressSnapshot = {
      label: address.label,
      street1: address.street1,
      street2: address.street2,
      city: address.city,
      region: address.region,
      postalCode: address.postalCode,
      deliveryInstructions: address.deliveryInstructions,
    };

    let createdNewOrder = true;
    const createdOrderId = await db.transaction(async (tx) => {
      requireOrderingEnabled();
      const guest=(req as GuestRequest).guestSession;
      if(guest){
        const [locked]=await tx.select().from(guestSessionsTable).where(eq(guestSessionsTable.id,guest.id)).for("update");
        if(locked.revokedAt || locked.expiresAt<=await databaseNow(tx)) throw new CommerceError(401,"Guest access expired");
        if(locked.orderId){
          const [existing]=await tx.select().from(ordersTable).where(eq(ordersTable.id,locked.orderId));
          if(existing.requestKey!==requestKey || existing.requestHash!==requestHash) throw new CommerceError(409,"This guest access already has an order. Retrieve it before starting another checkout.");
          createdNewOrder=false; return existing.id;
        }
      }
      // Lock checkout inputs until the immutable order snapshot is committed.
      // Availability/menu/address/settings may have changed since the quote read.
      const [lockedCustomer] = await tx
        .select()
        .from(profilesTable)
        .where(eq(profilesTable.id, profile.id))
        .for("share");
      if (!lockedCustomer?.isActive || lockedCustomer.role !== "customer")
        throw new CommerceError(403, "Customer account is no longer active");
      const [lockedOwner] = await tx
        .select()
        .from(profilesTable)
        .where(eq(profilesTable.id, restaurant.ownerProfileId))
        .for("share");
      if (!lockedOwner?.isActive || lockedOwner.role !== "restaurant")
        throw new CommerceError(
          409,
          "Restaurant account is not available for ordering",
        );
      const [lockedRestaurant] = await tx
        .select()
        .from(restaurantsTable)
        .where(eq(restaurantsTable.id, restaurant.id))
        .for("update");
      // Creation is serialized per restaurant. A retry must acknowledge its
      // existing order before checking a now-full capacity or changed menu.
      const [retry] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.requestKey, requestKey!))
        .limit(1);
      if (retry) {
        if (retry.requestHash !== requestHash)
          throw new CommerceError(
            409,
            "Idempotency key conflicts with another order",
          );
        createdNewOrder = false;
        return retry.id;
      }
      const [lockedAddress] = await tx
        .select()
        .from(addressesTable)
        .where(
          and(
            eq(addressesTable.id, address.id),
            eq(addressesTable.profileId, profile.id),
          ),
        )
        .for("share");
      const lockedItems = await tx
        .select()
        .from(menuItemsTable)
        .where(
          and(
            eq(menuItemsTable.restaurantId, restaurant.id),
            inArray(menuItemsTable.id, itemIds),
          ),
        )
        .orderBy(asc(menuItemsTable.id))
        .for("update");
      await tx
        .select()
        .from(platformSettingsTable)
        .where(eq(platformSettingsTable.settingKey, "test_pricing"))
        .for("share");
      const lockedPricing = await readPricing(tx);
      if (
        !lockedRestaurant ||
        lockedRestaurant.status !== "approved" ||
        !lockedAddress ||
        JSON.stringify(lockedRestaurant) !== JSON.stringify(restaurant) ||
        JSON.stringify(lockedAddress) !== JSON.stringify(address) ||
        JSON.stringify(lockedPricing) !== JSON.stringify(pricing) ||
        lockedItems.length !== itemIds.length ||
        lockedItems.some(
          (item) =>
            !item.isAvailable ||
            JSON.stringify(item) !== JSON.stringify(itemsById.get(item.id)),
        )
      )
        throw new CommerceError(
          409,
          "Checkout details changed. Review your address, menu and a fresh quote before ordering",
        );
      await requireLaunchServiceArea(lockedRestaurant, lockedAddress, lockedPricing.allowedPostalCodes);
      await ensureAccepting(lockedRestaurant, tx);
      await ensureCapacity(lockedRestaurant, tx);
      ensureInventory(lockedItems, parsed.data.items);

      const timingPolicy = await readTimingPolicy(tx);
      const now = await databaseNow(tx);
      requireOrderingEnabled();
      const [order] = await tx
        .insert(ordersTable)
        .values({
          requestKey,
          requestHash,
          timingPolicy,
          reservationExpiresAt: new Date(
            now.getTime() + timingPolicy.reservationMinutes * 60000,
          ),
          pricingSnapshot: { ...pricing },
          customerProfileId: profile.id,
          restaurantId: restaurant.id,
          confirmationMode: lockedRestaurant.receiptMode,
          deliveryAddressId: address.id,
          addressSnapshot,
          status: "placed",
          ...price,
        })
        .onConflictDoNothing({ target: ordersTable.requestKey })
        .returning({ id: ordersTable.id });
      if (!order) {
        createdNewOrder = false;
        const [existing] = await tx
          .select()
          .from(ordersTable)
          .where(eq(ordersTable.requestKey, requestKey!))
          .limit(1);
        if (!existing || existing.requestHash !== requestHash)
          throw new CommerceError(
            409,
            "Idempotency key conflicts with another order",
          );
        return existing.id;
      }

      if(lockedRestaurant.receiptMode==="telephone"){
        await tx.insert(telephoneConfirmationsTable).values({orderId:order.id});
        const admins=await tx.select({id:profilesTable.id}).from(profilesTable).where(and(eq(profilesTable.role,"admin"),eq(profilesTable.isActive,true)));
        for(const admin of admins) await tx.insert(notificationsTable).values({profileId:admin.id,orderId:order.id,eventKey:`telephone:${order.id}:pending`,title:"Call restaurant to confirm order",body:"An unpaid telephone-managed order needs confirmation. Open the telephone dispatch queue."}).onConflictDoNothing();
      }
      if(guest) await tx.update(guestSessionsTable).set({orderId:order.id}).where(eq(guestSessionsTable.id,guest.id));
      const quantities = inventoryQuantities(parsed.data.items);
      for (const item of lockedItems) {
        if (item.stockOnHand === null) continue;
        await tx
          .update(menuItemsTable)
          .set({
            stockOnHand: item.stockOnHand - quantities.get(item.id)!,
            stockRevision: sql`${menuItemsTable.stockRevision}+1`,
          })
          .where(eq(menuItemsTable.id, item.id));
      }
      await tx.insert(orderItemsTable).values(
        parsed.data.items.map((line, index) => {
          const menuItem = itemsById.get(line.menuItemId)!;
          return {
            orderId: order.id,
            menuItemId: menuItem.id,
            itemNameSnapshot: menuItem.name,
            itemDescriptionSnapshot: menuItem.description,
            unitPriceCents:
              menuItem.priceCents + customizations[index].extraCents,
            modifierSnapshot: customizations[index].snapshot,
            quantity: line.quantity,
            inventoryDeducted:
              menuItem.stockOnHand === null ? 0 : line.quantity,
            specialInstructions: line.specialInstructions?.trim() || null,
          };
        }),
      );
      await tx.insert(paymentsTable).values({
        orderId: order.id,
        amountCents: price.totalCents,
        currency: "USD",
        status: "pending",
        provider: mode,
      });
      await tx.insert(orderEventsTable).values({
        orderId: order.id,
        actorProfileId: profile.id,
        fromStatus: null,
        toStatus: "placed",
        note: "Test order created; awaiting test payment confirmation.",
      });
      await audit(tx, profile.id, "order.created", order.id, price);
      requireOrderingEnabled();
      return order.id;
    });

    const [orderView] = await readOrders([createdOrderId], profile);
    res
      .status(createdNewOrder ? 201 : 200)
      .json(CreateMyOrderResponse.parse(orderView));
  },
);

router.get("/orders/me", requireCustomerAuth, async (req, res): Promise<void> => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;

  let matchingOrders: { id: string }[] = [];
  if (profile.role === "customer") {
    matchingOrders = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(eq(ordersTable.customerProfileId, profile.id))
      .orderBy(desc(ordersTable.placedAt))
      .limit(100);
  } else if (profile.role === "restaurant") {
    const [restaurant] = await db
      .select({ id: restaurantsTable.id })
      .from(restaurantsTable)
      .where(eq(restaurantsTable.ownerProfileId, profile.id))
      .limit(1);
    if (restaurant) {
      matchingOrders = await db
        .select({ id: ordersTable.id })
        .from(ordersTable)
        .where(eq(ordersTable.restaurantId, restaurant.id))
        .orderBy(desc(ordersTable.placedAt))
        .limit(100);
    }
  } else if (profile.role === "admin") {
    matchingOrders = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .orderBy(desc(ordersTable.placedAt))
      .limit(100);
  } else {
    res.status(403).json({ error: "This role cannot access orders" });
    return;
  }

  const views = await readOrders(matchingOrders.map((order) => order.id), profile);
  res.json(ListMyOrdersResponse.parse(views));
});

router.get("/orders/:orderId", requireCustomerAuth, async (req, res): Promise<void> => {
  const profile = await getActiveProfile(req, res);
  if (!profile) return;
  const params = GetMyOrderParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid order id" });
    return;
  }

  const [order] = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.id, params.data.orderId))
    .limit(1);
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  let allowed = false;
  if (profile.role === "admin" || order.customerProfileId === profile.id) {
    allowed = true;
  } else if (profile.role === "restaurant") {
    const [restaurant] = await db
      .select({ id: restaurantsTable.id })
      .from(restaurantsTable)
      .where(eq(restaurantsTable.ownerProfileId, profile.id))
      .limit(1);
    allowed = restaurant?.id === order.restaurantId;
  }

  if (!allowed) {
    res.status(403).json({ error: "You cannot access this order" });
    return;
  }
  const [view] = await readOrders([order.id], profile);
  res.json(GetMyOrderResponse.parse(view));
});

router.patch(
  "/orders/:orderId",
  requireAuth,
  async (req, res): Promise<void> => {
    const profile = await getActiveProfile(req, res);
    if (!profile) return;
    const params = UpdateOrderStatusParams.safeParse(req.params);
    const parsed = UpdateOrderStatusBody.safeParse(req.body);
    if (!params.success || !parsed.success) {
      res.status(400).json({ error: "Invalid order status update" });
      return;
    }
    const nextStatus = parsed.data.status as OrderStatus;
    if (["out_for_delivery", "delivered"].includes(nextStatus)) {
      res.status(403).json({
        error: "Only the assigned driver can record pickup and delivery",
      });
      return;
    }

    if (nextStatus === "cart" || nextStatus === "pending") {
      res
        .status(400)
        .json({ error: "This order status cannot be set manually" });
      return;
    }

    const [order] = await db
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, params.data.orderId))
      .limit(1);
    if (!order) {
      res.status(404).json({ error: "Order not found" });
      return;
    }

    let allowed = profile.role === "admin";
    if (profile.role === "restaurant") {
      const [restaurant] = await db
        .select({ id: restaurantsTable.id })
        .from(restaurantsTable)
        .where(eq(restaurantsTable.ownerProfileId, profile.id))
        .limit(1);
      allowed = restaurant?.id === order.restaurantId;
    }
    const customerMayCancel =
      profile.role === "customer" &&
      order.customerProfileId === profile.id &&
      nextStatus === "cancelled" &&
      (order.status === "placed" ||
        order.status === "restaurant_received" ||
        order.status === "pending");

    if (!allowed && !customerMayCancel) {
      res.status(403).json({ error: "You cannot update this order" });
      return;
    }
    if (nextStatus === "cancelled") {
      await cancelOrRefundOrder(
        order.id,
        profile,
        "Order cancelled from order management",
      );
      const [view] = await readOrders([order.id], profile);
      res.json(UpdateOrderStatusResponse.parse(view));
      return;
    }
    if (!canTransitionOrderStatus(order.status as OrderStatus, nextStatus)) {
      res.status(400).json({
        error: `Order cannot move from ${order.status} to ${nextStatus}`,
      });
      return;
    }

    const updated = await db.transaction(async (tx) => {
      const actor = await requireLockedActiveProfile(tx, profile.id);
      // Serialize payment/refund/driver/order transitions on the same order row.
      const [locked] = await tx
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.id, order.id))
        .for("update")
        .limit(1);
      if (!locked) throw new CommerceError(404, "Order not found");
      if (actor.role !== "admin") {
        if (actor.role !== "restaurant") throw new CommerceError(403, "You cannot update this order");
        const [restaurant] = await tx.select({ ownerId: restaurantsTable.ownerProfileId })
          .from(restaurantsTable).where(eq(restaurantsTable.id, locked.restaurantId)).for("share");
        if (restaurant?.ownerId !== actor.id) throw new CommerceError(403, "You cannot update this order");
      }
      if (locked.status !== order.status) return false;
      if(locked.confirmationMode==="telephone" && ["accepted","restaurant_received"].includes(nextStatus)) throw new CommerceError(409,"Use audited telephone confirmation before payment; fulfillment starts only after verified payment");
      const [payment] = await tx
        .select()
        .from(paymentsTable)
        .where(
          and(
            eq(paymentsTable.orderId, order.id),
            eq(paymentsTable.status, "succeeded"),
          ),
        )
        .limit(1);
      if (!payment)
        throw new CommerceError(
          409,
          "Test payment must be confirmed before fulfillment",
        );

      const [changed] = await tx
        .update(ordersTable)
        .set({ status: nextStatus })
        .where(
          and(
            eq(ordersTable.id, order.id),
            eq(ordersTable.status, order.status),
          ),
        )
        .returning({ id: ordersTable.id });
      if (!changed) return false;
      await tx.insert(orderEventsTable).values({
        orderId: order.id,
        actorProfileId: profile.id,
        fromStatus: order.status,
        toStatus: nextStatus,
        note: null,
      });
      await notifyOrder(
        tx,
        order.id,
        nextStatus,
        `Order ${nextStatus.replaceAll("_", " ")} (test)`,
        "Your order status has changed.",
      );
      await audit(tx, profile.id, "order.status", order.id, {
        from: order.status,
        to: nextStatus,
      });
      return true;
    });
    if (!updated) {
      res
        .status(409)
        .json({ error: "Order changed while you were updating it" });
      return;
    }

    const [view] = await readOrders([order.id], profile);
    res.json(UpdateOrderStatusResponse.parse(view));
  },
);

export default router;
