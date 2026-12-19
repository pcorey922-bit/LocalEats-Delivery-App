import { nativeStep } from '../lib/native-startup';
import { foregroundLocationPayload } from '../lib/foreground-location';
import { useEffect, useRef, useState } from "react";
import { Geolocation, type Position } from "@capacitor/geolocation";
import { useAppForeground } from "../hooks/use-app-foreground";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
import { Capacitor } from '@capacitor/core';
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../lib/auth";
import { driverDutyRequest } from "../lib/driver-duty-transport";
import { accountStatus } from "../lib/account-entry";
import { InvalidLocationReceipt, deviceLocationFailure, foregroundLocationOptions, locationUploadFailure } from "../lib/location-feedback";

export function DutyLocation({
  available,
  activeOrderId,
  sessionId,
  onAccessLost,
}: {
  available: boolean;
  activeOrderId: string | null;
  sessionId?: string;
  onAccessLost?: (message: string, permissionDenied: boolean) => void;
}) {
  const foreground = useAppForeground();
  const client = useQueryClient();
  const { getToken } = useAuth();
  const renew = useRef(getToken);
  renew.current = getToken;
  const [message, setMessage] = useState("");
  const [lastSent, setLastSent] = useState<number | null>(null);
  useEffect(() => {
    if (!available || !foreground) return;
    let watch: string | undefined;
    let inFlight = false;
    let acquiring = false;
    let lastAttempt = -Infinity;
    let permission: PermissionStatus | undefined;
    const controller = new AbortController();
    const stopped = () => controller.signal.aborted;

    function deviceFailure(error: unknown) {
      if (stopped()) return;
      const failure = deviceLocationFailure(error);
      setMessage(failure.message);
      if (failure.denied) onAccessLost?.(failure.message, true);
    }
    const permissionChanged = () => {
      if (permission?.state === "denied") deviceFailure({ code: 1 });
    };
    if (!Capacitor.isNativePlatform() && navigator.permissions) {
      void navigator.permissions.query({ name: "geolocation" }).then(status => {
        if (stopped()) return;
        permission = status;
        status.addEventListener("change", permissionChanged);
        permissionChanged();
      }).catch(() => {});
    }

    async function upload(
      path: string, body: string,
    ) {
      const request = new AbortController();
      try {
        const receipt = await nativeStep('NATIVE_LOCATION_REQUEST_TIMEOUT', () =>
          driverDutyRequest<{ accepted: boolean }>(customFetch,
            () => renew.current({ skipCache: true }), path, {
              method: 'POST', body, signal: request.signal,
            }), controller.signal);
        if (typeof receipt?.accepted !== 'boolean') throw new InvalidLocationReceipt();
        return receipt.accepted;
      } finally { request.abort(); }
    }

    async function send(position: Position) {
      if (stopped()) return;
      const now = Date.now();
      const payload = foregroundLocationPayload(position, now);
      if (!payload) {
        setMessage("GPS fix rejected: a fresh, valid device position is required.");
        return;
      }
      if (inFlight || now - lastAttempt < 15000) return;
      lastAttempt = now;
      inFlight = true;
      try {
        const body = sessionId ? JSON.stringify({ ...JSON.parse(payload), dutySessionId: sessionId }) : payload;
        const accepted = await upload("/api/driver/location", body);
        if (stopped()) return;
        if (!accepted) {
          setMessage("Waiting for a newer GPS fix; the last position was not replaced.");
          return;
        }
        const firstOrRecovered = sessionId && lastSuccessAt < now - 30000;
        lastSuccessAt = now;
        setMessage("");
        if (firstOrRecovered) {
          void client.invalidateQueries({ queryKey: ["driver-availability"] });
          void client.invalidateQueries({ queryKey: ["driver-offers"] });
        }
        if (activeOrderId) {
          try {
            const delivered = await upload(
              `/api/driver/orders/${encodeURIComponent(activeOrderId)}/location`, payload,
            );
            if (stopped()) return;
            if (!delivered) {
              setMessage("Delivery tracking is waiting for a newer GPS fix.");
              return;
            }
          } catch (error) {
            if (!stopped()) setMessage(`Delivery GPS: ${locationUploadFailure(error)}`);
            return;
          }
        }
        setLastSent(now);
      } catch (error) {
        if (stopped()) return;
        const status = accountStatus(error);
        const feedback = locationUploadFailure(error);
        setMessage(feedback);
        if (status === 401 || status === 403 || (status === 409 && sessionId)) onAccessLost?.(feedback, false);
      } finally { inFlight = false; }
    }
    let lastSuccessAt = -Infinity;
    void Geolocation.watchPosition(foregroundLocationOptions, (position, error) => {
      if (error || !position) deviceFailure(error);
      else void send(position);
    }).then(id => {
      if (stopped()) void Geolocation.clearWatch({ id }).catch(() => {});
      else watch = id;
    }).catch(deviceFailure);

    // A stationary device may get no watch callbacks. Request a new reading
    // periodically in the foreground, without reusing a previously accepted fix.
    const refresh = sessionId ? setInterval(() => {
      if (stopped() || acquiring || inFlight || Date.now() - lastSuccessAt < 30000) return;
      acquiring = true;
      void nativeStep("LOCATION_REQUEST_TIMEOUT",
        () => Geolocation.getCurrentPosition(foregroundLocationOptions), controller.signal, 20000)
        .then(send, deviceFailure)
        .finally(() => { acquiring = false; });
    }, 30000) : undefined;
    return () => {
      controller.abort();
      clearInterval(refresh);
      permission?.removeEventListener("change", permissionChanged);
      if (watch) void Geolocation.clearWatch({ id: watch }).catch(() => {});
    };
  }, [available, foreground, activeOrderId, client, sessionId, onAccessLost]);

  return (
    <div role="status">
      <p>
        {!available
          ? "On-duty location sharing is stopped."
          : !foreground
            ? "Foreground GPS sharing is paused while the app is in the background."
            : "Your current location is shared with authorized dispatch while RoCoEats is active."}
      </p>
      <p className="roco-meta">
        {available && lastSent ? `Last successful upload ${new Date(lastSent).toLocaleTimeString()}. ` : ""}
        {import.meta.env.VITE_APP_AUDIENCE === 'driver' && Capacitor.isNativePlatform()
          ? 'Background sharing is off. You can explicitly enable it for this session below.'
          : 'Keep the driver workspace open for location updates. Background sharing requires the dedicated driver app and separate consent.'}
      </p>
      {available && foreground && message && <p className="roco-alert">{message}</p>}
    </div>
  );
}
