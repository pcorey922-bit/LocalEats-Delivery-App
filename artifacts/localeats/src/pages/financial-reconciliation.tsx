import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";

type SavedPaymentEvidence = {
  orderId: string;
  payment: { paymentIntentId: string | null; amountCents: number; currency: string; status: string } | null;
  charges: Array<{
    chargeId: string;
    balanceTransactionId: string;
    amountCents: number;
    feeCents: number;
    netCents: number;
    currency: string;
    recordedAt: string;
    feeJournal: { id: string; amountCents: number | null; postedAt: string } | null;
  }>;
};
type ChargePreview = {
  orderId: string;
  paymentIntentId: string;
  chargeId: string;
  balanceTransactionId: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const savedPaymentKey = (orderId: string) => ["saved-payment-verification", orderId];

function matchesPayment(
  evidence: ChargePreview,
  orderId: string,
  payment: NonNullable<SavedPaymentEvidence["payment"]>,
) {
  return evidence.orderId === orderId && evidence.paymentIntentId === payment.paymentIntentId &&
    evidence.amountCents === payment.amountCents && evidence.currency?.toLowerCase() === payment.currency.toLowerCase();
}

export function SavedPaymentVerification({ orderId }: { orderId: string }) {
  const orderPath = `/api/admin/orders/${encodeURIComponent(orderId)}`;
  const result = useQuery({
    queryKey: savedPaymentKey(orderId),
    queryFn: async ({ signal }) => {
      const saved = await customFetch<SavedPaymentEvidence>(`${orderPath}/payment-verification`, { signal });
      if (saved.orderId !== orderId) throw new Error("Saved payment evidence did not confirm the selected order.");
      return saved;
    },
    gcTime: 0,
    retry: false,
  });
  const preview = useMutation({
    mutationFn: async (payment: NonNullable<SavedPaymentEvidence["payment"]>) => {
      const verified = await customFetch<ChargePreview>(`${orderPath}/payment-reconciliation-preview`);
      if (!matchesPayment(verified, orderId, payment)) {
        throw new Error("Stripe TEST evidence did not match the selected order and saved payment.");
      }
      return verified;
    },
  });
  if (result.isPending) return <p role="status">Loading saved payment evidence…</p>;
  if (result.isError) return <>
    <p role="alert">{result.error.message}</p>
    <button type="button" className="roco-button secondary" disabled={result.isFetching} onClick={() => void result.refetch()}>
      Retry saved payment evidence
    </button>
  </>;
  const { payment, charges } = result.data;
  if (!payment) return <p>No Stripe TEST payment is saved for this order.</p>;
  const verified = preview.data;
  const matchesSavedPayment = verified && matchesPayment(verified, orderId, payment);
  return (
    <div style={{ overflowWrap: "anywhere" }}>
      <dl>
        <dt>Stripe PaymentIntent</dt>
        <dd>{payment.paymentIntentId ? <code>{payment.paymentIntentId}</code> : "No PaymentIntent saved"}</dd>
        <dt>Order payment</dt>
        <dd>{usd.format(payment.amountCents / 100)} {payment.currency.toUpperCase()} · {payment.status}</dd>
      </dl>
      {charges.length === 0 && <p>No Stripe charge or balance transaction has been recorded for this order.</p>}
      {charges.map((charge) => (
        <dl key={charge.balanceTransactionId}>
          <dt>Stripe charge</dt><dd><code>{charge.chargeId}</code></dd>
          <dt>Stripe balance transaction</dt><dd><code>{charge.balanceTransactionId}</code></dd>
          <dt>Recorded gross, fee and net ({charge.currency.toUpperCase()})</dt>
          <dd>{usd.format(charge.amountCents / 100)} gross · {usd.format(charge.feeCents / 100)} fee · {usd.format(charge.netCents / 100)} net</dd>
          <dt>Evidence recorded</dt><dd>{new Date(charge.recordedAt).toLocaleString()}</dd>
          <dt>Fee journal</dt>
          <dd>{charge.feeJournal ? <>
            <code>{charge.feeJournal.id}</code> · {new Date(charge.feeJournal.postedAt).toLocaleString()}
            {charge.feeJournal.amountCents === null
              ? " · Fee line missing"
              : ` · ${usd.format(charge.feeJournal.amountCents / 100)} posted${charge.feeJournal.amountCents === charge.feeCents ? "" : " (differs from recorded fee)"}`}
          </> : charge.feeCents === 0 ? "No journal needed for a zero fee" : "No fee journal recorded"}</dd>
        </dl>
      ))}
      {payment.paymentIntentId && ["succeeded", "refunded"].includes(payment.status) && (
        <>
          <button type="button" className="roco-button secondary"
            disabled={preview.isPending} onClick={() => preview.mutate(payment)}>
            Verify Stripe TEST charge
          </button>
          {preview.isPending && <p role="status">Verifying the original charge in Stripe TEST…</p>}
          {preview.isError && <p role="alert">{preview.error.message}</p>}
          {verified && !matchesSavedPayment && <p role="alert">The saved payment changed. Verify the charge again before recording evidence.</p>}
          {matchesSavedPayment && (
            <div role="status">
              <p>Stripe confirmed the balance transaction source matches the paid charge. The balance is available.</p>
              <dl>
                <dt>Verified charge</dt><dd><code>{verified.chargeId}</code></dd>
                <dt>Verified balance transaction</dt><dd><code>{verified.balanceTransactionId}</code></dd>
                <dt>Stripe TEST amounts</dt>
                <dd>{usd.format(verified.amountCents / 100)} gross · {usd.format(verified.feeCents / 100)} fee · {usd.format(verified.netCents / 100)} net</dd>
              </dl>
              <p>Recording these amounts requires separate approval.</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function PaymentReconciliation({ orderId }: { orderId: string }) {
  const client = useQueryClient();
  const [reason, setReason] = useState("");
  const check = useMutation({
    mutationFn: () =>
      customFetch<{ feeCents: number; netCents: number }>(
        `/api/admin/orders/${orderId}/reconcile-payment`,
        { method: "POST", body: JSON.stringify({ reason }) },
      ),
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: savedPaymentKey(orderId) }),
      client.invalidateQueries({ queryKey: ["admin-ledger"] }),
    ]),
  });
  const evidence = (check.error as { data?: { code?: string; error?: string; availableOn?: string } } | null)?.data;
  const waiting = evidence?.code === 'STRIPE_BALANCE_PENDING' || evidence?.code === 'STRIPE_BALANCE_MISSING';
  const availableOn = evidence?.availableOn && Number.isFinite(Date.parse(evidence.availableOn)) ? new Date(evidence.availableOn).toLocaleString() : null;
  return (
    <section>
      <h4>Verify original charge and fees</h4>
      <p>
        Reads Stripe test evidence and records available balance entries. Pending funds stay unreconciled. This
        does not verify bank payouts or every refund fee.
      </p>
      <label className="roco-field">
        Review reason
        <input
          className="roco-input"
          value={reason}
          minLength={10}
          maxLength={1000}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <button
        className="roco-button"
        disabled={check.isPending || reason.trim().length < 10}
        onClick={() => check.mutate()}
      >
        Reconcile Stripe test charge
      </button>
      {check.error && (waiting ? <div role="status">
        <strong>Reconciliation pending</strong>
        <p>{evidence?.error}</p>
        {availableOn && <p>Stripe’s reported availability: {availableOn}. This is not confirmation that funds are available.</p>}
        <p>No fee or net evidence was recorded by this attempt. Keep this existing order; do not repeat its payment. Check Stripe and manually retry when the balance is available.</p>
      </div> : <p role="alert">{check.error.message} Review the saved payment evidence and ledger before retrying.</p>)}
      {check.data && (
        <p role="status">
          Verified charge fee ${(check.data.feeCents / 100).toFixed(2)}; net to
          provider balance ${(check.data.netCents / 100).toFixed(2)}.
        </p>
      )}
    </section>
  );
}
type Hold = {
  id: string;
  orderId: string;
  active: boolean;
  providerStatus: string;
  amountCents: number;
  version: number;
  note: string | null;
};
function HoldCard({ hold }: { hold: Hold }) {
  const [reason, setReason] = useState(""),
    client = useQueryClient();
  const check = useMutation({
    mutationFn: () =>
      customFetch<Hold>(
        `/api/admin/financial-holds/${encodeURIComponent(hold.id)}/reconcile`,
        { method: "POST", body: JSON.stringify({ reason }) },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["financial-holds"] });
    },
  });
  return (
    <article className="roco-card">
      <h3>Order {hold.orderId}</h3>
      <p>
        Dispute ${(hold.amountCents / 100).toFixed(2)} · {hold.providerStatus} ·{" "}
        {hold.active
          ? "outgoing funds held"
          : "provider evidence reconciled; hold released"}
      </p>
      {hold.note && <p>{hold.note}</p>}
      <label className="roco-field">
        Provider review note
        <input
          className="roco-input"
          value={reason}
          minLength={10}
          maxLength={1000}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <button
        className="roco-button"
        disabled={check.isPending || reason.trim().length < 10}
        onClick={() => check.mutate()}
      >
        Read Stripe test dispute and reconcile
      </button>
      {check.error && <p role="alert">{check.error.message}</p>}
      {check.isSuccess && (
        <p role="status">
          {check.data.active
            ? "Evidence recorded. Hold remains active."
            : "Provider evidence verified; hold released."}
        </p>
      )}
    </article>
  );
}
export function FinancialHoldConsole() {
  const holds = useQuery({
    queryKey: ["financial-holds"],
    queryFn: () => customFetch<Hold[]>("/api/admin/financial-holds"),
    refetchInterval: 15000,
  });
  return (
    <section>
      <h2>Financial dispute holds</h2>
      <p>
        Known disputes block new transfers and refund execution. Won disputes
        require verified settled withdrawal/reinstatement evidence before
        release. Lost disputes remain held for owner review. Reconciliation
        reads provider objects and records immutable evidence; it does not
        submit dispute evidence or move new funds.
      </p>
      {holds.error && <p role="alert">{holds.error.message}</p>}
      {holds.data?.map((h) => (
        <HoldCard key={h.id} hold={h} />
      ))}
      {holds.data?.length === 0 && <p>No recorded dispute holds.</p>}
    </section>
  );
}
