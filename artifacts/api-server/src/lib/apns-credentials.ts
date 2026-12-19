import { createPrivateKey, type KeyObject } from "node:crypto";

type ApnsCredentials =
  | { status: "missing" | "invalid" }
  | { status: "locally_valid"; keyId: string; teamId: string; key: KeyObject };

export function apnsCredentials(env: NodeJS.ProcessEnv = process.env): ApnsCredentials {
  const privateKey = env.APNS_PRIVATE_KEY?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  if (!privateKey || !keyId || !teamId) return { status: "missing" };
  if (!/^[A-Za-z0-9]{10}$/.test(keyId) || !/^[A-Za-z0-9]{10}$/.test(teamId))
    return { status: "invalid" };
  try {
    const key = createPrivateKey(privateKey.replace(/\\n/g, "\n"));
    // APNs ES256 needs an EC private key on the P-256 curve.
    if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1")
      return { status: "locally_valid", keyId, teamId, key };
  } catch {
    // Readiness exposes status only. Never log the supplied credential.
  }
  return { status: "invalid" };
}
