// Both the browser API and Capacitor reject with structured error codes.
export function deviceLocationFailure(error: unknown) {
  const code = (error as { code?: string | number } | null)?.code;
  if (code === 1 || code === "OS-PLUG-GLOC-0003" || code === "OS-PLUG-GLOC-0008")
    return { denied: true, message: "Location permission was denied. Allow location for RoCoEats and try again." };
  if (code === 3 || code === "OS-PLUG-GLOC-0010" || code === "LOCATION_REQUEST_TIMEOUT")
    return { denied: false, message: "GPS timed out. Move to a spot with a clear signal and try again." };
  return { denied: false, message: "GPS location is unavailable. Check location services and your signal." };
}

export class InvalidLocationReceipt extends Error {}

export function locationUploadFailure(error: unknown) {
  if (error instanceof InvalidLocationReceipt)
    return "The server returned an invalid acknowledgement for this location update.";
  const status = (error as { status?: number } | null)?.status;
  if (status === 401 || status === 403)
    return "The server denied driver location access. Check your account before reconnecting.";
  if (status === 409)
    return "The server ended this duty session. Reconnect before sharing again.";
  if (status === 400)
    return "The server rejected this position. Waiting for a fresh, valid GPS fix.";
  if (status === 429) return "The server is limiting location updates. RoCoEats will retry on the next fix.";
  if (status && status !== 408)
    return "The server could not record this location update. RoCoEats will retry on the next fix.";
  return "The location upload could not be confirmed. Check your connection. RoCoEats will retry while this screen is open.";
}

export const foregroundLocationOptions = { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 };
