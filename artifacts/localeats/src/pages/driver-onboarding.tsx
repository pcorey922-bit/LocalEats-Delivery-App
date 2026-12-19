import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
import { useAuth } from "../lib/auth";
import { z } from "zod";
import { accountReadMessage, accountReadOptions, sessionRead } from "../lib/account-read";
import { accountStatus } from "../lib/account-entry";

const applicationResponse = z.object({
  profileId: z.string(),
  phone: z.string(),
  vehicleMake: z.string(),
  vehicleModel: z.string(),
  vehicleYear: z.number().int(),
  licenseState: z.string(),
  licenseExpiresOn: z.string(),
  status: z.enum(["pending", "approved", "rejected"]),
  version: z.number().int().positive(),
  reviewNote: z.string().nullable(),
});
type Application = z.infer<typeof applicationResponse>;

const applicationFields = [
  { name: "phone", label: "Contact phone", type: "tel", autoComplete: "tel", maxLength: 25 },
  { name: "vehicleMake", label: "Vehicle make", type: "text", maxLength: 80 },
  { name: "vehicleModel", label: "Vehicle model", type: "text", maxLength: 80 },
  { name: "vehicleYear", label: "Vehicle year", type: "number", min: 1980, max: new Date().getUTCFullYear() + 1 },
  { name: "licenseState", label: "License issuing state (two letters)", type: "text", maxLength: 2, autoCapitalize: "characters", pattern: "[A-Za-z]{2}" },
  { name: "licenseExpiresOn", label: "License expiry", type: "date", min: new Date().toISOString().slice(0, 10) },
] as const;

type Draft = Record<typeof applicationFields[number]["name"], string> & {
  eligibility: boolean;
  insurance: boolean;
  expectedVersion: number;
};

function applicationDraft(a: Application | null): Draft {
  return {
    phone: a?.phone ?? "",
    vehicleMake: a?.vehicleMake ?? "",
    vehicleModel: a?.vehicleModel ?? "",
    vehicleYear: a ? String(a.vehicleYear) : "",
    licenseState: a?.licenseState ?? "",
    licenseExpiresOn: a?.licenseExpiresOn ?? "",
    eligibility: false,
    insurance: false,
    expectedVersion: a?.version ?? 0,
  };
}

export function DriverApplication({ principal, ownerDriverAccess }: { principal: string; ownerDriverAccess: boolean }) {
  const { isLoaded, userId, getToken } = useAuth();
  const queryKey = ["driver-application", principal];
  const q = useQuery({
    queryKey,
    queryFn: ({ signal }) => sessionRead(async (headers, requestSignal) =>
      applicationResponse.nullable().parse(await customFetch("/api/driver/application", {
        headers, signal: requestSignal, responseType: "json",
      })), getToken, { signal }),
    ...accountReadOptions,
    enabled: !!isLoaded && userId === principal,
    refetchInterval: ({ state }) => state.data?.status === "pending" ? 15000 : false,
  });
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef<AbortController | null>(null);
  useEffect(() => () => submitting.current?.abort(), []);
  const a = q.data;
  const form = draft ?? (a === null && !ownerDriverAccess ? applicationDraft(null) : null);
  const serverChanged = draft && a !== undefined && draft.expectedVersion !== (a?.version ?? 0);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function update<K extends keyof Draft>(field: K, value: Draft[K]) {
    if (!form || submitting.current) return;
    setDraft(previous => ({ ...(previous ?? form), [field]: value }));
    setDirty(true);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting.current || !form || !isLoaded || userId !== principal) return;
    const request = new AbortController();
    submitting.current = request;
    setDraft(form);
    setBusy(true);
    setError("");
    try {
      const saved = applicationResponse.parse(await customFetch("/api/driver/application", {
        method: "PUT",
        signal: request.signal,
        body: JSON.stringify({
          phone: form.phone,
          vehicleMake: form.vehicleMake,
          vehicleModel: form.vehicleModel,
          vehicleYear: Number(form.vehicleYear),
          licenseState: form.licenseState.toUpperCase(),
          licenseExpiresOn: form.licenseExpiresOn,
          eligibilityAttested: form.eligibility,
          insuranceAttested: form.insurance,
          expectedVersion: form.expectedVersion,
        }),
      }));
      await client.cancelQueries({ queryKey, exact: true });
      if (request.signal.aborted) return;
      client.setQueryData(queryKey, saved);
      setDraft(null);
      setDirty(false);
      void client.invalidateQueries({ queryKey: ["driver-availability", principal] });
    } catch (e) {
      const status = accountStatus(e);
      if (status === 409) void q.refetch();
      setError(status === 401 || status === 403
        ? "Your application is still here. Reconnect your account and try again."
        : status === 400 || status === 409
          ? e instanceof Error ? e.message : "Review the application and try again."
          : "Submission could not be confirmed. Your entries are still here. Try submitting again.");
    } finally {
      submitting.current = null;
      setBusy(false);
    }
  }

  return (
    <section className="roco-card roco-driver-application">
      <h2>Driver application</h2>
      {ownerDriverAccess && (
        <p className="roco-notice">
          Your server-configured owner account can drive without submitting or
          approving its own application. Vehicle details are optional here. A
          recorded expired license must be updated before going on duty; valid
          licensing and insurance remain your responsibility. Owner access is
          separate from screening or insurance verification.
        </p>
      )}
      {q.isPending && <p role="status">Loading application…</p>}
      {q.isError && <div className="roco-notice">
        <p role="status">{form ? "Application status could not refresh. Your entries are still here." : "Application could not be loaded."}</p>
        <button className="roco-button" onClick={() => void q.refetch()}>Retry application status</button>
      </div>}
      {a !== undefined && !q.isError && <>
        <p role="status">{a ? `Application status: ${a.status}` : "Tell us about your vehicle and delivery eligibility."}</p>
        {a?.reviewNote && <p>Review: {a.reviewNote}</p>}
        {!form && <button className="roco-button" onClick={() => setDraft(applicationDraft(a))}>
          {a ? "Update application" : "Add optional vehicle details"}
        </button>}
      </>}
      {form && (
        <form onSubmit={submit}>
          <p>
            Do not enter a Social Security number, license number, bank details
            or identity documents here. Identity and screening checks are
            reviewed separately by operations.
          </p>
          <fieldset className="roco-application-fields" disabled={busy} aria-label="Vehicle and license details">
            {applicationFields.map(({ name, label, ...input }) => (
              <label key={name}>
                {label}
                <input className="roco-input" name={name} required {...input}
                  value={form[name]} onChange={(e) => update(name, e.target.value)} />
              </label>
            ))}
            <label className="roco-application-check">
              <input type="checkbox" required checked={form.eligibility} onChange={(e) => update("eligibility", e.target.checked)} />
              I hold a valid license and am eligible to perform deliveries.
            </label>
            <label className="roco-application-check">
              <input type="checkbox" required checked={form.insurance} onChange={(e) => update("insurance", e.target.checked)} />
              I maintain insurance appropriate for my delivery activity.
            </label>
          </fieldset>
          <p>
            {ownerDriverAccess
              ? "Updating details does not require self-approval. Reconnect explicitly afterward to resume sharing your location."
              : "Submitting changes pauses dispatch access until the updated application is approved."}
          </p>
          {error && <p role="alert">{error}</p>}
          {serverChanged && !q.isError && <p>
            A newer application was saved. You can update it with the details above after confirming.
            <button type="button" className="roco-button" disabled={busy} onClick={() => {
              update("expectedVersion", a?.version ?? 0);
              setError("");
            }}>Keep my edits for the newer application</button>
          </p>}
          <button className="roco-button primary" disabled={busy}>
            {busy ? "Submitting…" : ownerDriverAccess ? "Save vehicle details" : "Submit for review"}
          </button>
        </form>
      )}
    </section>
  );
}
const dispatchApprovalKey = ["admin-driver-approvals"] as const;
const applicationReviewKey = ["admin-driver-applications"] as const;
const dispatchApprovalResponse = z.object({
  id: z.string(),
  displayName: z.string(),
  isActive: z.boolean(),
  driverApproved: z.boolean(),
  ownerDriverAccess: z.boolean(),
  dispatchAccess: z.boolean(),
  applicationStatus: z.enum(["pending", "approved", "rejected"]).nullable(),
  licenseExpired: z.boolean(),
});
type DispatchApproval = z.infer<typeof dispatchApprovalResponse>;

function decisionError(error: unknown, fallback: string) {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 &&
      error.data && typeof error.data === "object" && "error" in error.data &&
      typeof error.data.error === "string") return error.data.error;
  return fallback;
}

function DispatchAccessRow({ driver }: { driver: DispatchApproval }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: async (approved: boolean) => {
      const updated = dispatchApprovalResponse.parse(await customFetch(
        `/api/admin/drivers/${driver.id}/approval`,
        { method: "PATCH", body: JSON.stringify({ approved }) },
      ));
      if (updated.id !== driver.id || approved !== updated.dispatchAccess)
        throw new Error("Unexpected dispatch access response");
      return updated;
    },
    onSuccess: async updated => {
      await client.cancelQueries({ queryKey: dispatchApprovalKey });
      client.setQueryData<DispatchApproval[]>(dispatchApprovalKey,
        previous => previous?.map(row => row.id === updated.id ? updated : row));
      void client.invalidateQueries({ queryKey: ["admin-dispatch"] });
    },
  });
  const canRestore = driver.isActive && !driver.licenseExpired && driver.applicationStatus === "approved";
  const needsReview = driver.applicationStatus === "pending";
  return <article className="roco-card">
    <strong>{driver.displayName}</strong>
    <p>{driver.ownerDriverAccess
      ? (driver.licenseExpired ? "Owner dispatch access is paused until the license is updated." : "Owner dispatch access is managed by server configuration.")
      : !driver.isActive ? "The account is inactive."
      : driver.licenseExpired ? "The driver needs to submit an updated license for review."
      : needsReview ? "Application pending review. Complete the required checks in Driver applications to grant dispatch access."
      : driver.dispatchAccess ? "Dispatch access is active."
      : driver.applicationStatus === "rejected" ? "The driver must submit an updated application for review."
      : canRestore ? "The application was approved. Dispatch access is revoked."
      : "Waiting for a driver application."}</p>
    {!driver.ownerDriverAccess && needsReview &&
      <a className="roco-button" href={`#driver-application-${driver.id}`}>Review application</a>}
    {!driver.ownerDriverAccess && (driver.driverApproved || canRestore) &&
      <button type="button" className="roco-button" disabled={change.isPending}
        onClick={() => change.mutate(!driver.driverApproved)}>
        {driver.driverApproved ? "Revoke dispatch access" : "Restore dispatch access"}
      </button>}
    {change.isPending && <p role="status">Saving dispatch access…</p>}
    {change.isSuccess && <p role="status">{change.variables ? "Dispatch access restored." : "Dispatch access revoked."}</p>}
    {change.isError && <p className="roco-alert" role="alert">
      {decisionError(change.error, "Dispatch access could not be confirmed. Refresh dispatch access before retrying.")}
    </p>}
  </article>;
}

export function DriverDispatchAccess() {
  const { getToken } = useAuth();
  const list = useQuery({
    queryKey: dispatchApprovalKey,
    queryFn: ({ signal }) => sessionRead(async (headers, requestSignal) =>
      z.array(dispatchApprovalResponse).parse(await customFetch("/api/admin/drivers", {
        headers, signal: requestSignal, responseType: "json",
      })), getToken, { signal }),
    ...accountReadOptions,
  });
  return <section aria-labelledby="driver-dispatch-access-heading">
    <h3 id="driver-dispatch-access-heading">Driver dispatch access</h3>
    <button type="button" className="roco-button" disabled={list.isFetching} onClick={() => void list.refetch()}>
      Refresh dispatch access
    </button>
    {list.isPending && <p role="status">Loading driver dispatch access…</p>}
    {list.isError && <p className="roco-alert" role="alert">
      {decisionError(list.error, "Driver dispatch access could not be loaded. Refresh to try again.")}
    </p>}
    {list.isSuccess && (list.data.length ? list.data.map(driver =>
      <DispatchAccessRow key={driver.id} driver={driver}/>) : <p>No driver accounts found.</p>)}
  </section>;
}

function Review({
  application: a,
  name,
  confirmed,
  onSaved,
}: {
  application: Application;
  name: string;
  confirmed: boolean;
  onSaved: (application: Application) => Promise<void>;
}) {
  const [checks, setChecks] = useState({
      identityChecked: false,
      screeningChecked: false,
      insuranceChecked: false,
    }),
    [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const submitting = useRef(false);
  async function review(approved: boolean) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const saved = applicationResponse.parse(await customFetch(
        `/api/admin/driver-applications/${a.profileId}/review`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...checks,
            version: a.version,
            approved,
            note,
          }),
        },
      ));
      if (saved.profileId !== a.profileId || saved.version !== a.version ||
          saved.status !== (approved ? "approved" : "rejected"))
        throw new Error("Unexpected application review response");
      await onSaved(saved);
    } catch (e) {
      setError(decisionError(e, "The review could not be confirmed. Refresh applications before retrying."));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <article className="roco-card" id={`driver-application-${a.profileId}`} tabIndex={-1}>
      <h3>
        {name} · {a.status}
      </h3>
      <p>
        {a.vehicleYear} {a.vehicleMake} {a.vehicleModel} · Contact: {a.phone}
      </p>
      <p>
        License state: {a.licenseState} · Expires: {a.licenseExpiresOn}
      </p>
      {a.status === "pending" ? (
        <>
          <p>
            Complete the external checks before approving. Attestations do not
            perform identity or background screening automatically.
          </p>
          {(Object.keys(checks) as (keyof typeof checks)[]).map((k) => (
            <label key={k} style={{ display: "block" }}>
              <input
                type="checkbox"
                disabled={busy}
                checked={checks[k]}
                onChange={(e) =>
                  setChecks((c) => ({ ...c, [k]: e.target.checked }))
                }
              />
              {k === "identityChecked"
                ? "Identity and license verified"
                : k === "screeningChecked"
                  ? "Required screening completed"
                  : "Insurance reviewed"}
            </label>
          ))}
          <label>
            Review evidence reference and decision note (no sensitive
            identifiers)
            <textarea
              className="roco-input"
              value={note}
              disabled={busy}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <div className="roco-row">
            <button
              className="roco-button primary"
              disabled={
                busy ||
                note.trim().length < 10 ||
                !Object.values(checks).every(Boolean)
              }
              onClick={() => void review(true)}
            >
              Approve driver
            </button>
            <button
              className="roco-button danger"
              disabled={busy || note.trim().length < 10}
              onClick={() => void review(false)}
            >
              Reject application
            </button>
          </div>
        </>
      ) : (
        <p>{a.reviewNote}</p>
      )}
      {busy && <p role="status">Saving application review…</p>}
      {confirmed && <p role="status">{a.status === "approved"
        ? "Application approved. Dispatch access granted."
        : "Application rejected."}</p>}
      {error && <p className="roco-alert" role="alert">{error}</p>}
    </article>
  );
}
export function DriverApplicationReviews() {
  const client = useQueryClient();
  const [confirmed, setConfirmed] = useState<Application | null>(null);
  const q = useQuery({
    queryKey: applicationReviewKey,
    queryFn: () =>
      customFetch<{ application: Application; displayName: string }[]>(
        "/api/admin/driver-applications",
      ),
  });
  return (
    <section aria-labelledby="driver-applications-heading">
      <h2 id="driver-applications-heading">Driver applications</h2>
      <button type="button" className="roco-button" disabled={q.isFetching} onClick={() => void q.refetch()}>
        Refresh applications
      </button>
      {q.isLoading ? (
        <p role="status">Loading applications…</p>
      ) : q.isError ? (
        <p role="alert">Unable to load applications. Refresh to try again.</p>
      ) : !q.data?.length ? (
        <p>No driver applications submitted.</p>
      ) : (
        q.data.map((r) => (
          <Review
            key={`${r.application.profileId}:${r.application.version}:${r.application.status}`}
            application={r.application}
            name={r.displayName}
            confirmed={confirmed?.profileId === r.application.profileId &&
              confirmed.version === r.application.version && confirmed.status === r.application.status}
            onSaved={async saved => {
              await client.cancelQueries({ queryKey: applicationReviewKey });
              setConfirmed(saved);
              client.setQueryData<{ application: Application; displayName: string }[]>(applicationReviewKey,
                previous => previous?.map(row => row.application.profileId === saved.profileId
                  ? { ...row, application: saved } : row));
              void client.invalidateQueries({ queryKey: dispatchApprovalKey });
              void client.invalidateQueries({ queryKey: ["admin-dispatch"] });
            }}
          />
        ))
      )}
    </section>
  );
}
