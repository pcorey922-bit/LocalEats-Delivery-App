import { OwnerWorkspaceLinks, useOwnerAnchor } from '../components/owner-workspace-links';
import { PushPreferences } from './push-preferences';
import { useAccountProfile } from '../hooks/use-account-profile';
import { accountStatus } from "../lib/account-entry";
import { accountReadOptions, accountReadMessage, sessionRead } from "../lib/account-read";
import { TelephoneDispatch } from "./telephone-dispatch";
import { RestaurantConfirmation, useRestaurantConfirmation } from "./restaurant-confirmation";
import { GuestTestInvitation } from "./guest-test-invitation";
import { SupportDesk, AdminSupport } from "./support-desk";
import { DriverApplicationReviews, DriverDispatchAccess } from "./driver-onboarding";
import { OrderTracking, DispatchOperations } from "./delivery-tracking";
import { OrderIncidentConsole } from "./order-incidents";
import { PartialRefundControls } from "./partial-refunds";
import { PaymentSetupChecks } from "./payment-setup";
import { GeocodioPublicTest } from "./geocodio-public-test";
import {
  FinancialHoldConsole,
  PaymentReconciliation,
  SavedPaymentVerification,
} from "./financial-reconciliation";
import { LedgerReport } from "./ledger-report";
import { OperationalConsole } from "./operational-console";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import { appReturnScheme } from "../lib/app-audience";
import { notificationTarget } from "../lib/mobile-return";
import {
  getListMyOrdersQueryKey, getGetMyOrderQueryKey,
} from "@workspace/api-client-react";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
import type { Order } from "@workspace/api-client-react";
import { Capacitor } from "@capacitor/core";
import { useAuth } from '../lib/auth';
import { Browser } from "@capacitor/browser";
const money = (value: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    value / 100,
  );
export type Pricing = {
  deliveryFeeCents: number;
  serviceFeeBps: number;
  taxBps: number;
  taxDeliveryAndService: boolean;
  restaurantCommissionBps: number;
  driverShareBps: number;
  allowedPostalCodes: string[];
  testMode: true;
};
export type CommerceConfig = {
  mode: "sandbox" | "stripe_test" | "disabled";
  testMode: true;
  liveChargesEnabled: false;
  orderingEnabled: boolean;
  testPayoutsEnabled?: boolean;
  pricing: Pricing | null;
  taxNotice: string;
  launchArea?: { city: string; region: string; postalCode: string };
};
export function useCommerce() {
  return useQuery({
    queryKey: ["commerce-config"],
    queryFn: () => customFetch<CommerceConfig>("/api/commerce/config"),
    staleTime: 30000,
  });
}
export async function openExternal(url: string) {
  if (Capacitor.isNativePlatform()) await Browser.open({ url });
  else window.location.assign(url);
}
function ErrorText({ error }: { error: Error | null }) {
  return error ? (
    <p className="roco-alert" role="alert">
      {error.message}
    </p>
  ) : null;
}
export function CommerceBanner() {
  const config = useCommerce();
  return (
    <aside
      className="roco-notice"
      role="status"
      style={{ margin: "12px auto", maxWidth: 1120 }}
    >
      {!config.data?.orderingEnabled && (
        <strong>Ordering is not open yet. </strong>
      )}
      <strong>TEST MODE · Live charges disabled.</strong>{" "}
      {config.data?.mode === "sandbox"
        ? "Local simulator: no money moves."
        : config.data?.mode === "stripe_test"
          ? "Stripe test integration: use test payment details only."
          : "Payments are not configured."}{" "}
      Tax and pricing settings are illustrative.{" "}
      {config.data?.launchArea && <span>Initial delivery: {config.data.launchArea.city}, {config.data.launchArea.region} {config.data.launchArea.postalCode}. </span>}

    </aside>
  );
}
type OrderFinancialOperation = {
  id: string;
  kind: string;
  state: string;
  result: { url?: string | null } | null;
};
const checkoutIsPending = (operation: OrderFinancialOperation) =>
  ["queued", "processing", "pending"].includes(operation.state);

export function CheckoutPanel({
  orderId,
}: {
  orderId: string;
  onDone?: () => void;
}) {
  const config = useCommerce();
  const confirmation = useRestaurantConfirmation(orderId);
  const client = useQueryClient();
  const operationsKey = ["financial-operations", orderId];
  const checkoutAvailable = config.isSuccess && config.data.orderingEnabled && confirmation.isSuccess &&
    (confirmation.data.mode !== "telephone" || confirmation.data.status === "accepted");
  const reservation = useQuery({
    queryKey: ["reservation", orderId],
    queryFn: () =>
      customFetch<{ reservationExpiresAt: string }>(
        `/api/orders/${orderId}/payment`,
      ),
  });
  const checkout = useMutation({
    mutationFn: () =>
      customFetch<{ mode: string; operationId: string; url: string | null }>(
        `/api/orders/${orderId}/checkout`,
        { method: "POST" },
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: operationsKey }),
  });
  const operations = useQuery({
    queryKey: operationsKey,
    queryFn: ({ signal }) => customFetch<OrderFinancialOperation[]>(`/api/orders/${orderId}/financial-operations`, { signal }),
    enabled: checkoutAvailable,
    retry: false,
    refetchInterval: (query) => {
      const latest = query.state.data?.find((op) => op.kind === "checkout");
      return latest && (checkoutIsPending(latest) || (latest.state === "succeeded" && latest.result?.url)) ? 2000 : false;
    },
  });
  const hasVerifiedOperations = operations.isSuccess && operations.isFetchedAfterMount;
  const operation = hasVerifiedOperations
    ? operations.data.find((op) => op.kind === "checkout") : undefined;
  const url = checkoutAvailable && operation?.state === "succeeded" ? operation.result?.url : null;
  const waiting = !!operation && checkoutIsPending(operation);
  const reviewRequired = operation?.state === "failed" || operation?.state === "reconciliation";
  return (
    <section aria-label="Secure payment">
      {confirmation.data?.mode==="telephone"&&confirmation.data.status!=="accepted"&&<p>Waiting for genuine restaurant confirmation. No payment can be requested yet.</p>}
      <p>
        Unpaid reservations release their stock at expiry
        {reservation.data
          ? ` (${new Date(reservation.data.reservationExpiresAt).toLocaleString()})`
          : ""}
        . An expired order cannot resume; start a new order. Late payments
        require refund recovery.
      </p>
      <button
        className="roco-button primary"
        disabled={
          !checkoutAvailable || !hasVerifiedOperations || checkout.isPending || waiting || reviewRequired || !!url
        }
        onClick={() => checkout.mutate()}
      >
        {waiting ? "Preparing secure checkout…" : "Prepare secure test payment"}
      </button>
      <ErrorText error={checkout.error} />
      <ErrorText error={operations.error} />
      {checkoutAvailable && operations.isError && (
        <button className="roco-button" type="button" disabled={operations.isFetching}
          onClick={() => void operations.refetch()}>
          Retry checkout status
        </button>
      )}
      {waiting && (
        <p role="status">
          Your checkout request is saved. You can safely refresh if the
          connection drops.
        </p>
      )}
      {url && (
        <button
          className="roco-button primary"
          onClick={() => void openExternal(url)}
        >
          Open Stripe test checkout
        </button>
      )}
      {operation && reviewRequired && (
        <p className="roco-alert" role="alert">
          Payment setup needs support review. Reference: {operation.id}. No
          payment confirmation has been received.
        </p>
      )}
    </section>
  );
}
export function OrderActions({ order }: { order: Order }) {
  const client = useQueryClient();
  const profile = useAccountProfile();
  const [expanded, setExpanded] = useState(false);
  const details = useQuery({
    queryKey: ["payment", order.id],
    queryFn: () =>
      customFetch<{
        refund: { status: string; amountCents: number } | null;
        partialRefunds: { id: string; status: string; amountCents: number }[];
      }>(`/api/orders/${order.id}/payment`),
    enabled: expanded,
    refetchInterval: 10000,
  });
  const cancel = useMutation({
    mutationFn: () =>
      customFetch(`/api/orders/${order.id}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "Cancellation requested in app" }),
      }),
    onSettled: async () => {
      // A request can commit even when the response never reaches the customer.
      await Promise.all([
        getListMyOrdersQueryKey(), getGetMyOrderQueryKey(order.id),
        ["guest-order", order.id], ["order-confirmation", order.id],
        ["tracking", order.id], ["payment", order.id], ["financial-operations", order.id],
      ].map(queryKey => client.invalidateQueries({ queryKey })));
    },
  });
  const mayCancel =
    profile.data?.role === "admin" ||
    ["placed", "restaurant_received", "pending"].includes(order.status);
  return (
    <div style={{ marginTop: 12 }}>
      <RestaurantConfirmation orderId={order.id}/>
      {order.status === "placed" &&
        !order.paymentCollected &&
        !cancel.isPending &&
        ["pending", "failed"].includes(order.paymentStatus) && (
          <CheckoutPanel orderId={order.id} />
        )}
      {mayCancel && order.status !== "cancelled" && (
        <button
          className="roco-button danger"
          disabled={cancel.isPending}
          onClick={() => {
            if (
              window.confirm(
                "Cancel this order and request a full test refund if paid?",
              )
            )
              cancel.mutate();
          }}
        >
          Cancel / full test refund
        </button>
      )}
      <button className="roco-button" onClick={() => setExpanded(!expanded)}>
        {expanded ? "Hide" : "View"} details
      </button>
      {cancel.isPending && <p role="status">Checking the cancellation result…</p>}
      {cancel.isError && order.status !== "cancelled" && <ErrorText error={cancel.error} />}
      <SupportDesk orderId={order.id} />
      {expanded && (
        <section>
          {details.data?.partialRefunds?.map((r) => (
            <p key={r.id}>
              Partial refund {money(r.amountCents)} · {r.status}
            </p>
          ))}
          <p>
            Food {money(order.subtotalCents)} · delivery{" "}
            {money(order.deliveryFeeCents)} · service{" "}
            {money(order.serviceFeeCents)} · test tax {money(order.taxCents)} ·
            tip {money(order.tipCents)}
          </p>
          {order.deliveryAddress && <p>
            {order.deliveryAddress.street1}, {order.deliveryAddress.city}
          </p>}
          {[
            "accepted",
            "preparing",
            "ready_for_pickup",
            "out_for_delivery",
            "delivered",
            "cancelled",
          ].includes(order.status) && <OrderTracking orderId={order.id} />}
          <ol>
            {order.events.map((event) => (
              <li key={event.id}>
                {new Date(event.createdAt).toLocaleString()} ·{" "}
                {event.toStatus.replaceAll("_", " ")} {event.note}
              </li>
            ))}
          </ol>
          {details.data?.refund && (
            <p>
              Full test refund: {details.data.refund.status} ·{" "}
              {money(details.data.refund.amountCents)}
            </p>
          )}
          <ErrorText error={details.error} />
        </section>
      )}
    </div>
  );
}
export function NotificationsPage() {
  const { userId } = useAuth();
  const target = notificationTarget(new URLSearchParams(useSearch()).get("notice"));
  const client = useQueryClient();
  const inbox = useQuery({
    queryKey: ["notifications", userId],
    queryFn: ({ signal }) =>
      customFetch<
        Array<{
          id: string;
          title: string;
          body: string;
          readAt: string | null;
          createdAt: string;
        }>
      >("/api/notifications", { signal }),
    enabled: !!userId,
    refetchInterval: 10000,
  });
  const notices = inbox.isError ? [] : inbox.data ?? [];
  const selected = notices.find((notice) => notice.id === target);
  const selectedId = selected?.id;
  const displayed = selected ? [selected, ...notices.filter((notice) => notice !== selected)] : notices;
  useEffect(() => {
    if (selectedId) document.getElementById(`notice-${selectedId}`)?.focus();
  }, [selectedId]);
  const mark = useMutation({
    mutationFn: (id: string) =>
      customFetch(`/api/notifications/${id}/read`, { method: "POST" }),
    onSuccess: () =>
      void client.invalidateQueries({ queryKey: ["notifications", userId] }),
  });
  return (
    <main className="roco-main">
      <Link href="/">← RoCoEats</Link>
      <h1>Notifications</h1>
      <p>Order, delivery, refund, and earnings updates are saved here.</p>
      <PushPreferences />
      <ErrorText error={inbox.error} />
      <ErrorText error={mark.error} />
      {inbox.isPending ? (
        <p>Loading…</p>
      ) : displayed.length ? (
        displayed.map((n) => (
          <article className="roco-card" key={n.id} id={`notice-${n.id}`}
            tabIndex={n.id === selectedId ? -1 : undefined} aria-current={n.id === selectedId ? "true" : undefined}>
            <h2>{n.title}</h2>
            <p>{n.body}</p>
            <p>{new Date(n.createdAt).toLocaleString()}</p>
            {!n.readAt && (
              <button
                className="roco-button"
                disabled={mark.isPending}
                onClick={() => mark.mutate(n.id)}
              >
                Mark read
              </button>
            )}
          </article>
        ))
      ) : !inbox.isError && (
        <p>No notifications yet.</p>
      )}
    </main>
  );
}
export function EarningsPage() {
  const client = useQueryClient();
  const profile = useAccountProfile();
  const role = profile.isSuccess ? profile.data.role : undefined;
  const returnAudience = role === 'driver' || (role === 'admin' && import.meta.env.VITE_APP_AUDIENCE === 'driver')
    ? 'driver'
    : role === 'restaurant' || role === 'admin' ? 'customer' : undefined;
  const payouts = useQuery({
    queryKey: ["my-payouts"],
    queryFn: () => customFetch<Payout[]>("/api/payouts/me"),
    refetchInterval: 15000,
  });
  const account = useQuery({
    queryKey: ["payout-account"],
    refetchInterval: 5000,
    queryFn: () =>
      customFetch<{ account: { ready: boolean } | null }>(
        "/api/payout-account",
      ),
  });
  const onboard = useMutation({
    mutationFn: () =>
      customFetch<{ url: string | null }>("/api/payout-account/onboard", {
        method: "POST",
      }),
    onSuccess: async (result) => {
      if (result.url) await openExternal(result.url);
      void client.invalidateQueries({ queryKey: ["payout-account"] });
    },
  });
  return (
    <main className="roco-main">
      <Link href="/">← RoCoEats</Link>
      {!Capacitor.isNativePlatform() && returnAudience && (
        <p>
          <a href={`${appReturnScheme(returnAudience)}://earnings`}>Return to mobile app</a>
        </p>
      )}
      <h1>Test earnings</h1>
      <CommerceBanner />
      <p>
        Available to restaurant owners and approved drivers. Transfers move test
        funds to a connected balance; bank payout timing is controlled by the
        provider.
      </p>
      <p>
        Payout account:{" "}
        {account.data?.account?.ready ? "ready" : "onboarding required"}
      </p>
      <button
        className="roco-button primary"
        disabled={onboard.isPending}
        onClick={() => onboard.mutate()}
      >
        Set up test payout account
      </button>
      <button className="roco-button" onClick={() => void account.refetch()}>
        Refresh account status
      </button>
      <ErrorText error={onboard.error} />
      <ErrorText error={account.error} />
      <ErrorText error={payouts.error} />
      {payouts.data?.map((p) => (
        <article className="roco-card" key={p.id}>
          <strong>{money(p.amountCents)}</strong>
          <p>
            {p.kind} ·{" "}
            {p.providerReversalId
              ? "reversed"
              : p.status === "paid"
                ? "transferred to test balance"
                : p.status}
          </p>
          <p>Order {p.orderId}</p>
        </article>
      ))}
    </main>
  );
}
type Payout = {
  id: string;
  orderId: string;
  kind: string;
  amountCents: number;
  status: string;
  providerReversalId: string | null;
};
export function OperationsCommerce({ principal }: { principal?: string | null }) {
  const profile = useAccountProfile(principal ?? undefined);
  const client = useQueryClient();
  const enabled = profile.data?.role === "admin";
  useOwnerAnchor(enabled && !profile.isError);
  const config = useCommerce();
  const ownerAccess = useQuery({
    queryKey: ["payment-verification-owner"],
    queryFn: () => customFetch<{ superAdministrator: boolean }>("/api/session/access"),
    enabled,
    retry: false,
  });
  const canVerifyPayment = !ownerAccess.isError && ownerAccess.data?.superAdministrator === true;
  const [paymentLookup, setPaymentLookup] = useState("");
  const [inspectionOrderId, setInspectionOrderId] = useState<string | null>(null);
  const [ledgerDraft, setLedgerDraft] = useState("");
  const [ledgerOrder, setLedgerOrder] = useState("");
  function inspectPayment(orderId: string) {
    setPaymentLookup(orderId);
    setInspectionOrderId(orderId);
  }
  const orders = useQuery({
    queryKey: getListMyOrdersQueryKey(),
    queryFn: () => customFetch<Order[]>("/api/orders/me"),
    enabled,
    refetchInterval: 10000,
  });
  const payouts = useQuery({
    queryKey: ["admin-payouts"],
    queryFn: () => customFetch<Payout[]>("/api/admin/payouts"),
    enabled,
    refetchInterval: 15000,
  });
  const refunds = useQuery({
    queryKey: ["admin-refunds"],
    queryFn: () =>
      customFetch<
        Array<{ id: string; orderId: string; status: string; reason: string }>
      >("/api/admin/refunds"),
    enabled,
    refetchInterval: 15000,
  });
  const [error, setError] = useState("");
  const change = useMutation({
    mutationFn: ({
      path,
      method = "POST",
      data,
    }: {
      path: string;
      method?: string;
      data?: unknown;
    }) =>
      customFetch(path, {
        method,
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    onSuccess: () => {
      setError("");
      void client.invalidateQueries();
    },
    onError: (e) => setError(e.message),
  });
  if (profile.isLoading) return <main className="roco-main roco-owner"><p role="status">Checking administrator access…</p></main>;
  if (profile.isError) return <main className="roco-main roco-owner"><h1>Operations could not load</h1><p role="alert">Your account access could not be checked. No management action has been performed.</p><button className="roco-button" onClick={() => void profile.refetch()}>Try again</button><Link href="/account/access">Check account access</Link></main>;
  if (!enabled)
    return (
      <main className="roco-main">
        <Link href="/">← Home</Link>
        <h1>Administrator access required</h1>
      </main>
    );
  return (
    <main className="roco-main roco-owner">
      <Link className="roco-button secondary" href="/admin">← Business dashboard</Link>
      <header className="roco-owner-intro"><p className="roco-kicker">Protected staging workspace</p><h1 className="roco-title">Manage your operations.</h1><p>Check deliveries, support and system readiness. TEST mode and all existing approval requirements still apply.</p></header>
      <OwnerWorkspaceLinks compact />
      <CommerceBanner />
      {error && (
        <p role="alert" className="roco-alert">
          {error}
        </p>
      )}
      <ErrorText error={orders.error} />
      <ErrorText error={payouts.error} />
      <ErrorText error={refunds.error} />
      <section className="roco-owner-section" id="system" aria-labelledby="system-heading"><h2 id="system-heading">System Operations</h2><p>Read the latest results before choosing a diagnostic. Provider checks still require separate approval.</p><OperationalConsole /><details className="roco-owner-details"><summary>Payment setup, delivery-area checks and guest test access</summary><PaymentSetupChecks /><GeocodioPublicTest /><GuestTestInvitation /></details></section>
      <section className="roco-owner-section" id="dispatch" aria-labelledby="dispatch-heading"><h2 id="dispatch-heading">Dispatch &amp; delivery map</h2><DispatchOperations /><TelephoneDispatch /><OrderIncidentConsole /></section>
      <section className="roco-owner-section" id="drivers" aria-labelledby="drivers-heading">
        <h2 id="drivers-heading">Manage Drivers</h2>
        <DriverApplicationReviews />
        <DriverDispatchAccess />
      </section>
      <section className="roco-owner-section" id="orders" aria-labelledby="orders-heading"><h2 id="orders-heading">Manage Orders</h2><p>Review each order before using its existing delivery, cancellation or refund controls.</p>
      {canVerifyPayment && (
        <section className="roco-card" id="order-payment-verification" aria-labelledby="order-payment-verification-heading">
          <h3 id="order-payment-verification-heading">Inspect saved Stripe TEST payment</h3>
          <p>Read saved evidence for an order, including older orders. This review leaves settlement unchanged.</p>
          <form onSubmit={(event) => {
            event.preventDefault();
            if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(paymentLookup.trim())) return;
            inspectPayment(paymentLookup.trim().toLowerCase());
          }}>
            <label className="roco-field">
              Payment verification order ID
              <input value={paymentLookup} onChange={(event) => setPaymentLookup(event.target.value)}
                required pattern="[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
                title="Use the order ID from the receipt or order card" autoCapitalize="none" spellCheck={false} />
            </label>
            <button className="roco-button" type="submit">Inspect saved payment</button>
            {inspectionOrderId && <button className="roco-button" type="button" onClick={() => setInspectionOrderId(null)}>Close inspection</button>}
          </form>
          {inspectionOrderId && <section aria-label="Saved payment evidence">
            <p>Order <span style={{ overflowWrap: "anywhere" }}>{inspectionOrderId}</span></p>
            <SavedPaymentVerification key={inspectionOrderId} orderId={inspectionOrderId} />
          </section>}
        </section>
      )}
      {orders.data?.length === 0 && <p>No orders to display.</p>}
      {orders.data?.map((o) => (
        <article className="roco-card" key={o.id}>
          <h3>
            {o.restaurantName} · {o.status}
          </h3>
          <p>
            {o.id} · {money(o.totalCents)} · test payment {o.paymentStatus}
          </p>
          {canVerifyPayment && (o.paymentCollected || o.paymentStatus === "refunded") && (
            <a href="#order-payment-verification" onClick={() => inspectPayment(o.id)}>Inspect saved payment</a>
          )}
          <OrderActions order={o} />
          {o.paymentCollected && <PaymentReconciliation orderId={o.id} />}
          {o.status === "delivered" && o.paymentStatus === "succeeded" && (
            <PartialRefundControls orderId={o.id} />
          )}
        </article>
      ))}
      </section>
      <section className="roco-owner-section" id="payments" aria-labelledby="payments-heading"><h2 id="payments-heading">Payments and Earnings</h2><p>TEST funds only. Reviewing records does not initiate a refund, transfer or reconciliation.</p><LedgerReport draft={ledgerDraft} filter={ledgerOrder} onDraftChange={setLedgerDraft} onApply={setLedgerOrder} /><FinancialOperations /><FinancialHoldConsole />
      <h3>Refund requests</h3>
      {refunds.data?.map((r) => (
        <article className="roco-card" key={r.id}>
          <p>
            {r.orderId} · {r.status} · {r.reason}
          </p>
          {r.status !== "succeeded" && (
            <button
              className="roco-button"
              disabled={change.isPending}
              onClick={() =>
                change.mutate({
                  path: `/api/orders/${r.orderId}/cancel`,
                  data: { reason: r.reason },
                })
              }
            >
              Process / reconcile full test refund
            </button>
          )}
        </article>
      ))}
      <h3>Earnings awaiting settlement</h3>
      {config.data?.testPayoutsEnabled !== true && <p role="status">Test payouts are disabled. Earnings remain recorded; no transfers can be started.</p>}
      {payouts.data?.map((p) => (
        <article className="roco-card" key={p.id}>
          <p>
            {p.kind} · {money(p.amountCents)} ·{" "}
            {p.providerReversalId
              ? "reversed"
              : p.status === "paid"
                ? "transferred"
                : p.status}
          </p>
          {p.status === "pending" && (
            <button
              className="roco-button"
              disabled={change.isPending || config.data?.testPayoutsEnabled !== true}
              onClick={() =>
                change.mutate({ path: `/api/admin/payouts/${p.id}/transfer` })
              }
            >
              Transfer test earnings
            </button>
          )}
        </article>
      ))}
      <details className="roco-owner-details"><summary>Pricing settings</summary><PricingSettings current={config.data?.pricing ?? null} /></details></section>
      <section className="roco-owner-section" id="support" aria-labelledby="support-heading"><h2 id="support-heading">Customer Support</h2><AdminSupport /></section>
    </main>
  );
}
export function RestaurantAvailability() {
  const client = useQueryClient();
  const { userId, getToken } = useAuth();
  const settingsKey = ["restaurant-availability", userId];
  const submitting = useRef(false);
  const endpoint = "/api/restaurants/me/availability/settings";
  type Hour = {
    weekday: number;
    isClosed: boolean;
    openTime: string;
    closeTime: string;
  };
  type Settings = {
    acceptingOrders: boolean;
    maxOpenOrders: number | null;
    openOrders: number;
    hours: Hour[];
  };
  const settings = useQuery({
    ...accountReadOptions,
    queryKey: settingsKey,
    enabled: !!userId,
    queryFn: ({ signal }) => sessionRead(
      (headers, requestSignal) => customFetch<Settings>(endpoint, { headers, signal: requestSignal }),
      getToken,
      { signal },
    ),
  });
  const save = useMutation({
    mutationFn: (value: {
      acceptingOrders: boolean;
      maxOpenOrders: number | null;
      hours: Hour[];
    }) =>
      customFetch(endpoint, {
        method: "PUT",
        body: JSON.stringify(value),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKey }),
    onError: error => {
      const status = accountStatus(error);
      if (status === 401 || status === 403) void settings.refetch();
    },
    onSettled: () => { submitting.current = false; },
  });
  const denied = [401, 403, 404].includes(accountStatus(settings.error) ?? 0);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!settings.data || settings.isError || submitting.current) return;
    const form = new FormData(e.currentTarget);
    submitting.current = true;
    save.mutate({
      acceptingOrders: form.get("accepting") === "on",
      maxOpenOrders: String(form.get("capacity")).trim()
        ? Number(form.get("capacity"))
        : null,
      hours: Array.from({ length: 7 }, (_, weekday) => ({
        weekday,
        isClosed: form.get(`closed${weekday}`) === "on",
        openTime: String(form.get(`open${weekday}`)),
        closeTime: String(form.get(`close${weekday}`)),
      })),
    });
  };
  return (
    <section className="roco-card">
      <h2>Ordering and opening hours</h2>
      <p>
        Times use America/New_York. Use 24:00 to close at midnight; overnight
        shifts must be split across days. Unconfigured and paused restaurants
        cannot receive new checkouts.
      </p>
      {settings.isLoading && <p role="status">Loading opening hours…</p>}
      {settings.isError && <>
        <p role="alert" className="roco-alert">{accountReadMessage(settings.error)}</p>
        <button type="button" className="roco-button" disabled={settings.isFetching} onClick={() => void settings.refetch()}>
          Retry opening hours
        </button>
      </>}
      {settings.data && !denied && (
        <form onSubmit={submit} onChange={() => { if (save.isSuccess || save.isError) save.reset(); }}>
          <label>
            <input
              type="checkbox"
              name="accepting"
              defaultChecked={settings.data.acceptingOrders}
            />{" "}
            Accept test orders during opening hours
          </label>
          <label className="roco-field">
            Maximum open orders (blank for unlimited)
            <input
              className="roco-input"
              name="capacity"
              type="number"
              min={1}
              max={1000}
              step={1}
              defaultValue={settings.data.maxOpenOrders ?? ""}
            />
          </label>
          <p>
            Current open orders: {settings.data.openOrders}. Pending payments
            reserve capacity. Pickup or cancellation frees a slot; lowering the
            limit does not cancel existing orders.
          </p>
          {[
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
          ].map((name, weekday) => {
            const hour = settings.data!.hours.find(
              (h) => h.weekday === weekday,
            );
            return (
              <div className="roco-row" key={name}>
                <span>{name}</span>
                <label>
                  <input
                    type="checkbox"
                    name={`closed${weekday}`}
                    defaultChecked={hour?.isClosed ?? true}
                  />{" "}
                  Closed
                </label>
                <input
                  aria-label={`${name} opens`}
                  className="roco-input"
                  name={`open${weekday}`}
                  placeholder="09:00"
                  defaultValue={hour?.openTime?.slice(0, 5) ?? "09:00"}
                  pattern="[0-2][0-9]:[0-5][0-9]"
                  required
                />
                <input
                  aria-label={`${name} closes`}
                  className="roco-input"
                  name={`close${weekday}`}
                  placeholder="21:00"
                  defaultValue={hour?.closeTime?.slice(0, 5) ?? "21:00"}
                  pattern="[0-2][0-9]:[0-5][0-9]"
                  required
                />
              </div>
            );
          })}
          <button className="roco-button primary" disabled={save.isPending || settings.isError}>
            Save opening hours
          </button>
          {save.isPending && <p role="status">Saving opening hours…</p>}
          {save.isSuccess && <p role="status">Opening hours saved.</p>}
        </form>
      )}
      <ErrorText error={save.error} />
    </section>
  );
}
export function DeletionRequest() {
  const request = useMutation({
    mutationFn: () =>
      customFetch<{ message: string }>("/api/account/deletion-request", {
        method: "POST",
      }),
  });
  return (
    <section className="roco-card">
      <h2>Account deletion</h2>
      <p>
        Request account removal. Active orders and financial record retention
        must be resolved by operations.
      </p>
      <button
        className="roco-button danger"
        disabled={request.isPending || request.isSuccess}
        onClick={() => {
          if (window.confirm("Request deletion of your RoCoEats account?"))
            request.mutate();
        }}
      >
        Request account deletion
      </button>
      <ErrorText error={request.error} />
      {request.isSuccess && <p>{request.data.message}</p>}
    </section>
  );
}

function FinancialOperations() {
  const client = useQueryClient();
  const reconcile = useMutation({
    mutationFn: (id: string) =>
      customFetch(
        `/api/admin/financial-operations/${encodeURIComponent(id)}/reconcile`,
        { method: "POST" },
      ),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ["admin-financial-operations"],
      });
      void client.invalidateQueries({ queryKey: ["admin-ledger"] });
    },
  });
  const query = useQuery({
    queryKey: ["admin-financial-operations"],
    queryFn: ({ signal }) =>
      customFetch<
        Array<{
          id: string;
          orderId: string;
          kind: string;
          state: string;
          attempts: number;
          errorCode: string | null;
          blockedByReconciliation?: boolean;
        }>
      >("/api/admin/financial-operations?openOnly=true", { signal }),
    refetchInterval: 5000,
    retry: false,
  });
  const readStatus = (query.error as { status?: number } | null)?.status;
  const visibleOperations = readStatus === 401 || readStatus === 403 ? [] : query.data;
  return (
    <section>
      <h2>Financial recovery queue</h2>
      <p>
        Provider outcomes are confirmed separately from requests. Reconciliation
        items require review before another monetary operation is attempted.
      </p>
      <ErrorText error={query.error} />
      <ErrorText error={reconcile.error} />
      {reconcile.isSuccess && (
        <p role="status">
          Provider reconciliation completed. Review the updated operation state.
        </p>
      )}
      {visibleOperations
        ?.filter((op) => !["succeeded", "cancelled"].includes(op.state))
        .map((op) => (
          <article key={op.id} className="roco-card">
            <h3>
              {op.kind} · {op.state}
            </h3>
            <p>{op.id}</p>
            <p>
              Attempts: {op.attempts} ·{" "}
              {op.errorCode ?? (op.blockedByReconciliation
                ? "Blocked by another operation in reconciliation for this order"
                : op.state === "queued" && op.attempts === 0
                  ? "Waiting for the first worker attempt"
                  : "Awaiting provider confirmation")}
            </p>
            {["reconciliation", "failed"].includes(op.state) && (
              <button
                className="roco-button"
                disabled={reconcile.isPending || query.isError}
                onClick={() => reconcile.mutate(op.id)}
              >
                Check saved request against provider records
              </button>
            )}
          </article>
        ))}
    </section>
  );
}

export function PricingSettings({ current }: { current: Pricing | null }) {
  const client = useQueryClient();
  const [draftBaseline, setDraftBaseline] = useState<Pricing | null>();
  const editRevision = useRef(0);
  const formPricing = draftBaseline === undefined ? current : draftBaseline;
  const savedPricingChanged = JSON.stringify(formPricing) !== JSON.stringify(current);
  const save = useMutation({
    mutationFn: (policy: Pricing) =>
      customFetch("/api/admin/pricing", {
        method: "PUT",
        body: JSON.stringify(policy),
      }),
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["commerce-config"] }),
        client.invalidateQueries({ queryKey: ["payment-setup"] }),
      ]),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savedPricingChanged || save.isPending) return;
    const form = new FormData(event.currentTarget);
    const rate = (key: string) => Math.round(Number(form.get(key)) * 100);
    const submittedRevision = editRevision.current;
    save.mutate({
      deliveryFeeCents: rate("delivery"),
      serviceFeeBps: rate("service"),
      taxBps: rate("tax"),
      restaurantCommissionBps: rate("commission"),
      driverShareBps: rate("driver"),
      taxDeliveryAndService: form.get("taxBase") === "all",
      allowedPostalCodes: String(form.get("zips"))
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
      testMode: true,
    }, {
      onSuccess: () => {
        if (editRevision.current === submittedRevision) setDraftBaseline(undefined);
      },
    });
  };
  return (
    <section className="roco-card">
      <h2>Pricing and service policy</h2>
      <p>
        Initial launch: Rockwood, Tennessee, ZIP 37854 only. Other ZIP codes cannot be enabled through pricing. No orders can be quoted until these settings are saved. Tax entries must
        come from your approved tax configuration; test mode does not establish
        the correct tax rate.
      </p>
      <form
        onSubmit={submit}
        onChange={() => {
          editRevision.current++;
          if (draftBaseline === undefined) setDraftBaseline(current);
        }}
        onReset={() => {
          editRevision.current++;
          setDraftBaseline(undefined);
        }}
        key={JSON.stringify(formPricing)}
        className="roco-form-grid"
      >
        {(
          [
            ["delivery", "Delivery fee ($)", formPricing?.deliveryFeeCents, 100],
            ["service", "Service fee (%)", formPricing?.serviceFeeBps, 30],
            ["tax", "Configured tax rate (%)", formPricing?.taxBps, 30],
            [
              "commission",
              "Restaurant commission (%)",
              formPricing?.restaurantCommissionBps,
              30,
            ],
            [
              "driver",
              "Driver share of delivery fee (%)",
              formPricing?.driverShareBps,
              100,
            ],
          ] as const
        ).map(([name, label, value, max]) => (
          <label className="roco-field" key={name}>
            {label}
            <input
              className="roco-input"
              type="number"
              name={name}
              min="0"
              max={max}
              step="0.01"
              required
              defaultValue={value === undefined ? "" : value / 100}
            />
          </label>
        ))}
        <label className="roco-field">
          Taxable charges
          <select
            className="roco-select"
            name="taxBase"
            required
            defaultValue={
              formPricing ? (formPricing.taxDeliveryAndService ? "all" : "food") : ""
            }
          >
            <option value="">Choose the approved tax base</option>
            <option value="food">Food subtotal</option>
            <option value="all">Food, delivery and service fees</option>
          </select>
        </label>
        <label className="roco-field full">
          Delivery ZIP codes, separated by commas
          <input
            className="roco-input"
            name="zips"
            required
            defaultValue={formPricing?.allowedPostalCodes.join(", ") ?? ""}
          />
        </label>
        <button className="roco-button primary" disabled={save.isPending || savedPricingChanged}>
          Save pricing policy for provider testing
        </button>
        {savedPricingChanged && (
          <div className="roco-field full">
            <p role="status">Saved pricing changed while you were editing. Your draft is still here. Review the latest pricing before saving a new change.</p>
            <button type="reset" className="roco-button secondary">Discard draft and load saved pricing</button>
          </div>
        )}
      </form>
      <ErrorText error={save.error} />
      {save.isSuccess && (
        <p role="status">
          Policy saved. Existing orders retain their original pricing.
        </p>
      )}
    </section>
  );
}
