import { eq, lt } from "drizzle-orm";
import { db, deliveryLocationsTable, driverDutyLocationsTable } from "@workspace/db";

import { dutyGpsStatus } from "./driver-presence";
import { CommerceError } from "./commerce-policy";

// Latest position only. Bound retention for disconnected devices and deliveries
// that ended without the normal handoff or reassignment cleanup.
export async function pruneDriverLocations(now = new Date()) {
  const cutoff = new Date(now.getTime() - 15 * 60 * 1000);
  await db.delete(driverDutyLocationsTable).where(lt(driverDutyLocationsTable.receivedAt, cutoff));
  await db.delete(deliveryLocationsTable).where(lt(deliveryLocationsTable.receivedAt, cutoff));
}

// Call under the driver's profile lock, which also fences offline and GPS writes.
export async function requireFreshDutyFix(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], profileId: string, now: Date) {
  const [fix] = await tx.select().from(driverDutyLocationsTable)
    .where(eq(driverDutyLocationsTable.profileId, profileId));
  if (dutyGpsStatus(fix, now) !== "fresh")
    throw new CommerceError(409, "A fresh, server-accepted GPS position is required for new deliveries");
}
