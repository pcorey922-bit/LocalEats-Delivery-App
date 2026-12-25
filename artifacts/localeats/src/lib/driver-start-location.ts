import { Geolocation } from "@capacitor/geolocation";
import { foregroundPosition } from "./foreground-location";
import { deviceLocationFailure, foregroundLocationOptions } from "./location-feedback";
import { nativeStep } from "./native-startup";

const staleFixMessage = "The device returned a stale or invalid GPS position. Move to a spot with a clear signal and tap Go online again.";

export async function acquireDriverStartPosition(signal: AbortSignal) {
  let watchId: string | undefined;
  let closed = false;
  let waitingForFreshFix = false;
  const clearWatch = (id: string) => void Geolocation.clearWatch({ id }).catch(() => {});

  try {
    return await nativeStep("LOCATION_REQUEST_TIMEOUT", async () => {
      const fix = await Geolocation.getCurrentPosition(foregroundLocationOptions);
      signal.throwIfAborted();
      const position = foregroundPosition(fix, Date.now());
      if (position) return position;
      if (closed) throw new Error(staleFixMessage);
      waitingForFreshFix = true;
      // A provider can return an old fix even with maximumAge set to zero.
      // Wait for an eligible update without changing the device timestamp.
      return new Promise<NonNullable<ReturnType<typeof foregroundPosition>>>((resolve, reject) => {
        void Geolocation.watchPosition(foregroundLocationOptions, (update, error) => {
          if (closed || signal.aborted) return;
          if (error) {
            reject(error);
            return;
          }
          const candidate = foregroundPosition(update, Date.now());
          if (candidate) resolve(candidate);
        }).then(id => {
          if (closed) clearWatch(id);
          else watchId = id;
        }).catch(reject);
      });
    }, signal, 20000);
  } catch (error) {
    signal.throwIfAborted();
    const failure = deviceLocationFailure(error);
    const code = (error as { code?: string | number } | null)?.code;
    if (waitingForFreshFix &&
        (code === "LOCATION_REQUEST_TIMEOUT" || code === 3 || code === "OS-PLUG-GLOC-0010"))
      throw new Error(staleFixMessage);
    throw new Error(failure.message);
  } finally {
    closed = true;
    if (watchId !== undefined) clearWatch(watchId);
  }
}
