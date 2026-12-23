import { z } from "zod";
export class CommerceError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function privateTestOrderingDeadline(env = process.env): number | null {
  const value = env.ROCOEATS_PRIVATE_TEST_ORDERING_EXPIRES_AT;
  if (env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED !== "true" ||
      !value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))
    return null;
  const deadline = Date.parse(value);
  if (!Number.isFinite(deadline)) return null;
  const canonical = value.length === 20 ? value.replace("Z", ".000Z") : value;
  return new Date(deadline).toISOString() === canonical ? deadline : null;
}

export function privateTestOrderingEnabled(env = process.env, now = Date.now()) {
  const deadline = privateTestOrderingDeadline(env);
  return (
    deadline !== null && deadline > now &&
    env.ROCOEATS_ORDERING_ENABLED === "false" &&
    env.ROCOEATS_PRIVATE_STAGING === "true" &&
    env.PAYMENT_PROVIDER === "stripe_test" &&
    /^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY || "") &&
    /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET || "")
  );
}

// The private path still passes through the existing tester admission middleware.
export function orderingEnabled(env = process.env, now = Date.now()) {
  if (env.ROCOEATS_PRIVATE_TEST_ORDERING_ENABLED === "true")
    return privateTestOrderingEnabled(env, now);
  return env.ROCOEATS_ORDERING_ENABLED === "true";
}
export function requireOrderingEnabled() {
  if (!orderingEnabled())
    throw new CommerceError(
      503,
      "RoCoEats ordering is not open yet. You can still browse and manage your account.",
    );
}
export const pricingSchema = z
  .object({
    deliveryFeeCents: z.number().int().min(0).max(10000),
    serviceFeeBps: z.number().int().min(0).max(3000),
    taxBps: z.number().int().min(0).max(3000),
    taxDeliveryAndService: z.boolean(),
    restaurantCommissionBps: z.number().int().min(0).max(3000),
    driverShareBps: z.number().int().min(0).max(10000),
    allowedPostalCodes: z
      .array(z.string().regex(/^\d{5}$/))
      .min(1)
      .max(100),
    testMode: z.literal(true),
  })
  .strict();
export type Pricing = z.infer<typeof pricingSchema>;
export function calculatePrice(
  subtotalCents: number,
  tipCents: number,
  pricing: Pricing,
) {
  pricingSchema.parse(pricing);
  if (
    !Number.isSafeInteger(subtotalCents) ||
    subtotalCents < 1 ||
    subtotalCents > 1000000 ||
    !Number.isSafeInteger(tipCents) ||
    tipCents < 0 ||
    tipCents > 100000
  )
    throw new CommerceError(400, "Invalid subtotal or tip");
  const deliveryFeeCents = pricing.deliveryFeeCents;
  const serviceFeeCents = Math.round(
    (subtotalCents * pricing.serviceFeeBps) / 10000,
  );
  const taxBase =
    subtotalCents +
    (pricing.taxDeliveryAndService ? deliveryFeeCents + serviceFeeCents : 0);
  const taxCents = Math.round((taxBase * pricing.taxBps) / 10000);
  return {
    subtotalCents,
    deliveryFeeCents,
    serviceFeeCents,
    taxCents,
    tipCents,
    totalCents:
      subtotalCents + deliveryFeeCents + serviceFeeCents + taxCents + tipCents,
  };
}
export function allocateEarnings(order: {
  subtotalCents: number;
  deliveryFeeCents: number;
  tipCents: number;
  pricingSnapshot: {
    restaurantCommissionBps: number;
    driverShareBps: number;
  } | null;
}) {
  if (!order.pricingSnapshot)
    throw new CommerceError(
      409,
      "Legacy order has no settlement pricing snapshot",
    );
  const restaurantCents =
    order.subtotalCents -
    Math.round(
      (order.subtotalCents * order.pricingSnapshot.restaurantCommissionBps) /
        10000,
    );
  const driverCents =
    Math.round(
      (order.deliveryFeeCents * order.pricingSnapshot.driverShareBps) / 10000,
    ) + order.tipCents;
  return { restaurantCents, driverCents };
}
export function paymentMode(
  env = process.env,
): "sandbox" | "stripe_test" | "disabled" {
  if (
    env.STRIPE_SECRET_KEY &&
    !/^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY)
  )
    throw new CommerceError(
      503,
      "Only Stripe test secret keys are permitted. Live charges are disabled.",
    );
  if (env.PAYMENT_PROVIDER === "stripe_test") {
    if (!env.STRIPE_SECRET_KEY)
      throw new CommerceError(503, "Stripe test credentials are required");
    return "stripe_test";
  }
  if (env.PAYMENT_PROVIDER === "sandbox") {
    if (env.NODE_ENV !== "test")
      throw new CommerceError(
        503,
        "The local payment simulator is restricted to automated tests",
      );
    return "sandbox";
  }
  return "disabled";
}
// Separate from order intake: pausing ordering must never authorize transfers.
// This branch supports TEST connected-balance transfers only, never bank payouts.
export function testPayoutsEnabled(env = process.env): boolean {
  if (env.ROCOEATS_TEST_PAYOUTS_ENABLED !== 'true') return false;
  if (env.NODE_ENV !== 'test' && env.ROCOEATS_PRIVATE_STAGING !== 'true') return false;
  try {
    const mode = paymentMode(env);
    return mode === 'stripe_test' || (env.NODE_ENV === 'test' && mode === 'sandbox');
  } catch { return false; }
}
export function requireTestPayoutsEnabled() {
  if (!testPayoutsEnabled()) throw new CommerceError(503, 'Test payouts are disabled. Existing earnings and financial records remain available.');
}

export function checkoutOrigin() {
  const url = new URL(process.env.PUBLIC_APP_URL || "http://localhost:5173");
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        process.env.NODE_ENV !== "production" &&
        url.hostname === "localhost" &&
        url.protocol === "http:"
      ))
  )
    throw new CommerceError(
      503,
      "Configure PUBLIC_APP_URL as a trusted HTTPS origin",
    );
  return url.origin;
}
