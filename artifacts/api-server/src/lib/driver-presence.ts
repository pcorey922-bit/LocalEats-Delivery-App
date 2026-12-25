export const gpsFreshMs = 120000;
export const gpsFutureToleranceMs = 30000;

type DutyFix = { observedAt: Date; receivedAt: Date };

export function dutyGpsStatus(fix: DutyFix | null | undefined, now: Date) {
  if (!fix) return "missing";
  const observedAge = now.getTime() - fix.observedAt.getTime();
  const receivedAge = now.getTime() - fix.receivedAt.getTime();
  return Number.isFinite(observedAge) && Number.isFinite(receivedAge) &&
    observedAge >= -gpsFutureToleranceMs && observedAge < gpsFreshMs &&
    receivedAge >= 0 && receivedAge < gpsFreshMs ? "fresh" : "stale";
}

export const presenceFreshMs = 90000;
export const foregroundRecoveryMs = 15 * 60 * 1000;

// All callers supply database time: host clock skew must not admit disconnected
// drivers or reject fresh heartbeats. Future/corrupt timestamps fail closed.
export function presenceIsFresh(
  presence:
    { available: boolean | null; heartbeatAt: Date | null } | null | undefined,
  now: Date,
) {
  if (!presence?.available || !presence.heartbeatAt) return false;
  const age = now.getTime() - presence.heartbeatAt.getTime();
  return Number.isFinite(age) && age >= 0 && age < presenceFreshMs;
}
