import { lt, sql } from "drizzle-orm";
import {
  db,
  driverOfferDeclinesTable,
  mobileAuthFlowsTable,
  requestLimitsTable,
  workerHeartbeatsTable,
} from "@workspace/db";
import { pruneDriverLocations } from "./duty-location";
import { compactProcessedCheckoutWebhooks } from "./webhook-retention";

export async function runMaintenanceTick(stopping: () => boolean) {
  const tasks = [
    () => compactProcessedCheckoutWebhooks(),
    () => pruneDriverLocations(),
    () => db.delete(mobileAuthFlowsTable)
      .where(lt(mobileAuthFlowsTable.expiresAt, new Date(Date.now() - 86_400_000))),
    () => db.delete(driverOfferDeclinesTable)
      .where(lt(driverOfferDeclinesTable.expiresAt, sql`now() - interval '1 day'`)),
    () => db.delete(requestLimitsTable)
      .where(lt(requestLimitsTable.expiresAt, new Date())),
    () => db.delete(workerHeartbeatsTable)
      .where(lt(workerHeartbeatsTable.lastSuccessAt, sql`now() - interval '1 day'`)),
  ];
  const failures: unknown[] = [];
  for (const run of tasks) {
    if (stopping()) break;
    try {
      await run();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Maintenance tasks failed");
}
