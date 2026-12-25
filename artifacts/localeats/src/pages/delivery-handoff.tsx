import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
import { retryAccountRead, sessionRead } from "../lib/account-read";
import { useAuth } from "../lib/auth";
export function CustomerHandoff({
  orderId,
  delivered = false,
}: {
  orderId: string;
  delivered?: boolean;
}) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const code = useMutation({
    mutationFn: () =>
      customFetch<{ code: string; expiresAt: string }>(
        `/api/orders/${orderId}/delivery-code`,
        { method: "POST" },
      ),
  });
  const receipt = code.data;
  const [expiredReceipt, setExpiredReceipt] = useState<typeof receipt>();
  const expiresAt = Date.parse(receipt?.expiresAt ?? "");
  const isExpired = expiredReceipt === receipt || !Number.isFinite(expiresAt) || expiresAt <= Date.now();
  useEffect(() => {
    if (delivered || !receipt || !Number.isFinite(expiresAt)) return;
    const expire = () => setExpiredReceipt(receipt);
    const expireOnResume = () => {
      if (expiresAt <= Date.now()) expire();
    };
    const timer = window.setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    document.addEventListener("visibilitychange", expireOnResume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expireOnResume);
    };
  }, [delivered, expiresAt, receipt]);
  const proof = useQuery({
    queryKey: ["delivery-proof", orderId, userId],
    queryFn: ({ signal }) => {
      const read = (headers?: HeadersInit, requestSignal?: AbortSignal) =>
        customFetch<{ method: string; confirmedAt: string } | null>(
          `/api/orders/${orderId}/delivery-proof`, { headers, signal: requestSignal },
        );
      return isSignedIn ? sessionRead(read, getToken, { signal }) : read(undefined, signal);
    },
    enabled: delivered && isLoaded,
    retry: retryAccountRead,
  });
  return (
    <section className="roco-card">
      <h3>{delivered ? "Delivery receipt" : "Your secure handoff"}</h3>
      {delivered ? (
        proof.isError ? (
          <>
            <p role="alert">Unable to load delivery receipt.</p>
            <button type="button" className="roco-button" disabled={proof.isFetching}
              onClick={() => void proof.refetch()}>
              Retry delivery receipt
            </button>
          </>
        ) : (
          <p>
            {!isLoaded || proof.isPending ? "Loading delivery receipt…" : proof.data
              ? `Delivery confirmed by customer code at ${new Date(proof.data.confirmedAt).toLocaleString()}`
              : "No handoff-code receipt is recorded for this delivery."}
          </p>
        )
      ) : (
        <>
          <p>
            Generate a code when your driver arrives. Share it only after you
            receive your order. A new code replaces the old one.
          </p>
          <button
            className="roco-button"
            disabled={code.isPending}
            onClick={() => code.mutate()}
          >
            Generate handoff code
          </button>
          {receipt && (isExpired ? (
            <p role="status">This handoff code has expired. Generate a new code when your driver arrives.</p>
          ) : (
            <p role="status">
              <strong style={{ fontSize: 28, letterSpacing: 5 }}>
                {receipt.code}
              </strong>
              <br />
              Expires {new Date(expiresAt).toLocaleTimeString()}
            </p>
          ))}
          {code.isError && <p role="alert">{code.error.message}</p>}
        </>
      )}
    </section>
  );
}
export function DriverHandoff({
  orderId,
  refreshDelivery,
}: {
  orderId: string;
  refreshDelivery: () => Promise<unknown>;
}) {
  const [code, setCode] = useState("");
  const complete = useMutation({
    mutationFn: () =>
      customFetch(`/api/driver/orders/${orderId}/deliver`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      }),
    onSettled: refreshDelivery,
  });
  function submit(e: FormEvent) {
    e.preventDefault();
    if (!complete.isPending && code.length === 6) complete.mutate();
  }
  return (
    <form className="roco-card" onSubmit={submit}>
      <h3>Confirm customer handoff</h3>
      <p>
        Ask the customer to open their order and generate a code after receiving
        the food. If delivery cannot be completed, contact operations; do not
        mark it delivered.
      </p>
      <label>
        Customer handoff code
        <input
          className="roco-input"
          value={code}
          onChange={(e) =>
            setCode(e.target.value.replace(/\D/g, "").slice(0, 6))
          }
          inputMode="numeric"
          autoComplete="off"
          pattern="[0-9]{6}"
          required
          maxLength={6}
        />
      </label>
      <button
        className="roco-button primary"
        disabled={complete.isPending || code.length !== 6}
      >
        {complete.isPending ? "Confirming…" : "Confirm delivery with code"}
      </button>
      {complete.isError && (
        <p role="alert">
          {complete.error.message} Check the current delivery status before retrying.
        </p>
      )}
    </form>
  );
}
