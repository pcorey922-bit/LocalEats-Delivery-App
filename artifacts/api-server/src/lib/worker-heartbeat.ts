import { db, workerHeartbeatsTable } from "@workspace/db";
import { sql } from "drizzle-orm";

export const orderWorkerComponents = {
  reservations: "order-reservations",
  timing: "order-timing",
} as const;
export const maintenanceWorkerComponent = "maintenance";

export async function recordWorkerHeartbeat(workerId: string, component: string) {
  const lastSuccessAt = sql`clock_timestamp()`;
  await db.insert(workerHeartbeatsTable)
    .values({ workerId, component, lastSuccessAt })
    .onConflictDoUpdate({
      target: workerHeartbeatsTable.workerId,
      set: { lastSuccessAt },
    });
}
