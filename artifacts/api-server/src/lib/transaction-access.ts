import { eq, inArray } from "drizzle-orm";
import { profilesTable } from "@workspace/db";
import type { Transaction } from "./commerce";
import { CommerceError } from "./commerce-policy";

export async function requireLockedActiveProfile(
  tx: Transaction,
  profileId: string,
) {
  // Recheck at the mutation boundary, before financial/order locks or writes.
  // Provider readers call this only after I/O. The lock serializes role changes
  // but permits concurrent audit/notification FK checks.
  const [actor] = await tx
    .select()
    .from(profilesTable)
    .where(eq(profilesTable.id, profileId))
    .for("no key update");
  if (!actor?.isActive)
    throw new CommerceError(403, "Active account access is required");
  return actor;
}

export async function requireLockedAdministrator(
  tx: Transaction,
  profileId: string,
) {
  const actor = await requireLockedActiveProfile(tx, profileId);
  if (actor.role !== "admin")
    throw new CommerceError(403, "Active administrator access is required");
}

export async function lockAdministratorAndTarget(
  tx: Transaction,
  administratorId: string,
  targetId: string,
) {
  // Match driver review and approval, even when both participants are admins.
  const participants = await tx
    .select()
    .from(profilesTable)
    .where(inArray(profilesTable.id, [administratorId, targetId]))
    .orderBy(profilesTable.id)
    .for("no key update");
  const administrator = participants.find(profile => profile.id === administratorId);
  if (!administrator?.isActive || administrator.role !== "admin")
    throw new CommerceError(403, "Active administrator access is required");
  return participants.find(profile => profile.id === targetId);
}
