import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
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
function Review({
  application: a,
  name,
  onSaved,
}: {
  application: Application;
  name: string;
  onSaved: () => void;
}) {
  const [checks, setChecks] = useState({
      identityChecked: false,
      screeningChecked: false,
      insuranceChecked: false,
    }),
    [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function review(approved: boolean) {
    setBusy(true);
    try {
      await customFetch(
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
      );
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Review failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="roco-card">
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
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
export function DriverApplicationReviews() {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ["admin-driver-applications"],
    queryFn: () =>
      customFetch<{ application: Application; displayName: string }[]>(
        "/api/admin/driver-applications",
      ),
  });
  return (
    <section>
      <h2>Driver applications</h2>
      {q.isLoading ? (
        <p>Loading applications…</p>
      ) : q.isError ? (
        <p>
          Unable to load applications.{" "}
          <button onClick={() => void q.refetch()}>Retry</button>
        </p>
      ) : !q.data?.length ? (
        <p>No driver applications submitted.</p>
      ) : (
        q.data.map((r) => (
          <Review
            key={`${r.application.profileId}:${r.application.version}:${r.application.status}`}
            application={r.application}
            name={r.displayName}
            onSaved={() => {
              void client.invalidateQueries({
                queryKey: ["admin-driver-applications"],
              });
              void client.invalidateQueries({
                queryKey: ["admin-driver-approvals"],
              });
            }}
          />
        ))
      )}
    </section>
  );
}
