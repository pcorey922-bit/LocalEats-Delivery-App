import type { Position } from "@capacitor/geolocation";

export function foregroundLocationPayload(position: Position, now: number) {
  const { coords, timestamp } = position;
  const age = now - timestamp;
  if (
    !coords ||
    ![coords.latitude, coords.longitude, coords.accuracy, timestamp].every(Number.isFinite) ||
    Math.abs(coords.latitude) > 90 || Math.abs(coords.longitude) > 180 ||
    coords.accuracy < 0 || coords.accuracy > 10000 ||
    age > 120000 || age < -30000
  ) return null;

  return JSON.stringify({
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracyMeters: coords.accuracy,
    observedAt: new Date(timestamp).toISOString(),
  });
}
