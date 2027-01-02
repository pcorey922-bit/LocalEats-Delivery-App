import { db, workerHeartbeatsTable } from "@workspace/db";
import { and, lt, lte, sql } from "drizzle-orm";

export const orderWorkerComponents = {
  reservations: "order-reservations",
  timing: "order-timing",
} as const;
export const maintenanceWorkerComponent = "maintenance";

export function workerHeartbeatIsRecent() {
  const { component, lastSuccessAt } = workerHeartbeatsTable;
  // Maintenance runs every minute. Allow one missed tick before it is stale.
  return and(
    lt(sql`now() - case when ${component} = ${maintenanceWorkerComponent}
      then interval '150 seconds' else interval '90 seconds' end`, lastSuccessAt),
    lte(lastSuccessAt, sql`now()`),
  );
}

export async function recordWorkerHeartbeat(workerId: string, component: string) {
  const lastSuccessAt = sql`clock_timestamp()`;
  await db.insert(workerHeartbeatsTable)
    .values({ workerId, component, lastSuccessAt })
    .onConflictDoUpdate({
      target: workerHeartbeatsTable.workerId,
      set: { lastSuccessAt },
    });
}
