import { Router } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  financialHoldsTable,
  ledgerLinesTable,
  ledgerTransactionsTable,
  ordersTable,
  paymentsTable,
  profilesTable,
  providerBalanceEntriesTable,
} from "@workspace/db";
import { getActiveProfile, requireRole } from "../lib/current-profile";
import { getAuthenticatedUserId, requireAuth } from "../middlewares/require-auth";
import { inspectOriginalTestCharge, reconcileDispute, reconcilePayment } from "../lib/financial-holds";
import { CommerceError } from "../lib/commerce-policy";
import { isConfiguredOwner } from "../lib/owner-access";
const router = Router(),
  body = z.object({ reason: z.string().trim().min(10).max(1000) }).strict();
router.get("/admin/financial-holds", requireAuth, async (req, res) => {
  const p = await getActiveProfile(req, res);
  if (!p || !requireRole(p, ["admin"], res)) return;
  res.setHeader("Cache-Control", "no-store");
  res.json(
    await db
      .select()
      .from(financialHoldsTable)
      .orderBy(desc(financialHoldsTable.openedAt))
      .limit(100),
  );
});
router.post(
  "/admin/financial-holds/:id/reconcile",
  requireAuth,
  async (req, res) => {
    const p = await getActiveProfile(req, res);
    if (!p || !requireRole(p, ["admin"], res)) return;
    const id = z.string().max(200).parse(req.params.id),
      { reason } = body.parse(req.body);
    res.json(await reconcileDispute(id, p, reason));
  },
);
router.post(
  "/admin/orders/:id/reconcile-payment",
  requireAuth,
  async (req, res) => {
    const p = await getActiveProfile(req, res);
    if (!p || !requireRole(p, ["admin"], res)) return;
    const id = z.string().uuid().parse(req.params.id),
      { reason } = body.parse(req.body);
    res.json(await reconcilePayment(id, p, reason));
  },
);
router.get(
  "/admin/orders/:id/payment-reconciliation-preview",
  requireAuth,
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const orderId = z.string().uuid().parse(req.params.id);
    res.json(await inspectOriginalTestCharge(orderId, getAuthenticatedUserId(req)));
  },
);
router.get(
  "/admin/orders/:id/payment-verification",
  requireAuth,
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const clerkUserId = getAuthenticatedUserId(req);
    if (!isConfiguredOwner(clerkUserId))
      throw new CommerceError(403, "Platform owner access is required");
    const orderId = z.string().uuid().parse(req.params.id);
    const report = await db.transaction(async (tx) => {
      // Inspection requires an existing active administrator and cannot bootstrap one.
      const [owner] = await tx.select({ id: profilesTable.id }).from(profilesTable)
        .where(and(eq(profilesTable.clerkUserId, clerkUserId), eq(profilesTable.role, "admin"), eq(profilesTable.isActive, true)));
      if (!owner) throw new CommerceError(403, "Active platform owner access is required");

      const [order] = await tx.select({
        orderId: ordersTable.id,
        payment: {
          provider: paymentsTable.provider,
          paymentIntentId: paymentsTable.providerPaymentId,
          amountCents: paymentsTable.amountCents,
          currency: paymentsTable.currency,
          status: paymentsTable.status,
        },
      }).from(ordersTable)
        .leftJoin(paymentsTable, and(eq(paymentsTable.orderId, ordersTable.id), eq(paymentsTable.provider, "stripe_test")))
        .where(eq(ordersTable.id, orderId));
      if (!order) throw new CommerceError(404, "Order not found");

      const balances = providerBalanceEntriesTable;
      const journals = ledgerTransactionsTable;
      const lines = ledgerLinesTable;
      const charges = order.payment ? await tx.select({
        balanceTransactionId: balances.id,
        chargeId: balances.sourceId,
        amountCents: balances.amountCents,
        feeCents: balances.feeCents,
        netCents: balances.netCents,
        currency: balances.currency,
        recordedAt: balances.recordedAt,
        journalId: journals.id,
        journalPostedAt: journals.createdAt,
        journalFeeCents: lines.amountCents,
      }).from(balances)
        .leftJoin(journals, and(eq(journals.orderId, balances.orderId), eq(journals.kind, "provider_fee"), eq(journals.id, sql`'provider_fee:' || ${balances.id}`)))
        .leftJoin(lines, and(eq(lines.transactionId, journals.id), eq(lines.account, "provider_fee")))
        .where(and(eq(balances.orderId, orderId), inArray(balances.kind, ["charge", "payment"])))
        .orderBy(desc(balances.recordedAt), balances.id) : [];
      return {
        ...order,
        charges: charges.map(({ journalId, journalPostedAt, journalFeeCents, ...charge }) => ({
          ...charge,
          feeJournal: journalId ? { id: journalId, postedAt: journalPostedAt, amountCents: journalFeeCents } : null,
        })),
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    res.json(report);
  },
);
router.get(
  "/admin/orders/:id/provider-balances",
  requireAuth,
  async (req, res) => {
    const p = await getActiveProfile(req, res);
    if (!p || !requireRole(p, ["admin"], res)) return;
    const id = z.string().uuid().parse(req.params.id);
    res.json(
      await db
        .select()
        .from(providerBalanceEntriesTable)
        .where(eq(providerBalanceEntriesTable.orderId, id)),
    );
  },
);
export default router;
