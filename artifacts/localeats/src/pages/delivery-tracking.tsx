import { acquireDriverStartPosition } from "../lib/driver-start-location";
import { nativeStep } from "../lib/native-startup";
import { NativeDutyDiagnostics } from './native-duty-diagnostics';
import { type DriverAvailabilityState } from "../lib/driver-availability";
import { useDriverAvailability } from '../hooks/use-driver-availability';
import { Capacitor } from '@capacitor/core';
import { useAppForeground } from "../hooks/use-app-foreground";
import { useDutyIntent, useDutyStatus, useDutyEvidence } from "../hooks/use-duty-intent";
import { dutyIntent } from "../lib/duty-intent";
import { NavigationActions } from "./navigation-actions";
import type { NavigationAddress } from "../lib/navigation";
import { useAuth } from "../lib/auth";
import { accountStatus } from "../lib/account-entry";
import { deviceLocationFailure, foregroundLocationOptions, locationUploadFailure } from "../lib/location-feedback";
import { foregroundLocationPayload } from "../lib/foreground-location";
import {
  DispatchMap,
  type DispatchDriver,
  type DispatchMapConfig,
} from "./dispatch-map";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Geolocation } from "@capacitor/geolocation";
import { customFetch } from "../../../../lib/api-client-react/src/custom-fetch";
export function DriverAvailability() {
  const { userId } = useAuth();
  const intent = useDutyIntent(userId ?? null);
  const locationStatus = useDutyStatus(userId ?? null);
  const evidence = useDutyEvidence(userId ?? null);
  const client = useQueryClient();
  const state = useDriverAvailability();
  const confirmed = state.isSuccess ? state.data : undefined;
  const canStop = intent && (state.isError || !!confirmed?.online || !!dutyIntent.session(userId ?? null));
  const [error, setError] = useState("");
  const availabilityRequest = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => {
    availabilityRequest.current?.abort();
    availabilityRequest.current = undefined;
  }, [userId]);
  const update = useMutation({
    // Browser connectivity hints can lag behind the real connection. A
    // paused mutation would keep the button disabled until an online event.
    networkMode: "always",
    mutationFn: async ({ available, request }: { available: boolean; request: AbortController }) => {
      if (!available && userId) {
        dutyIntent.set(userId, false);
        await client.cancelQueries({ queryKey: ["driver-availability", userId] });
        request.signal.throwIfAborted();
        client.setQueryData<DriverAvailabilityState>(["driver-availability", userId], previous => previous &&
          ({ ...previous, available: false, online: false, readyForOffers: false }));
      }
      const position = available ? await acquireDriverStartPosition(request.signal) : undefined;
      request.signal.throwIfAborted();
      const transport = new AbortController();
      try {
        return await nativeStep("AVAILABILITY_REQUEST_TIMEOUT",
          () => customFetch<{ dutySessionId?: string }>("/api/driver/availability", {
            method: "PUT", signal: transport.signal,
            body: JSON.stringify({ available, position }),
          }), request.signal, 12000);
      } catch (failure) {
        const status = accountStatus(failure);
        const fallback = available
          ? "Going online could not be confirmed. Check your connection and try again."
          : "Going offline could not be confirmed. Location sharing has stopped on this device. Retry going offline.";
        throw new Error(status && status < 500 && status !== 408 && status !== 429
          ? "The server rejected the availability change. Check your account access and device date and time, then try again."
          : fallback);
      } finally {
        transport.abort();
      }
    },
    onSuccess: (data, { available, request }) => {
      if (availabilityRequest.current !== request || request.signal.aborted) return;
      if (userId) dutyIntent.set(userId, available, data?.dutySessionId);
      void client.invalidateQueries({ queryKey: ["driver-availability"] });
      void client.invalidateQueries({ queryKey: ["driver-offers"] });
    },
    onError: (e, { request }) => {
      if (availabilityRequest.current !== request || request.signal.aborted) return;
      setError(e.message);
      void client.invalidateQueries({ queryKey: ["driver-availability"] });
    },
    onSettled: (_data, _error, { request }) => {
      if (availabilityRequest.current === request) availabilityRequest.current = undefined;
    },
  });
  function changeAvailability(available: boolean) {
    if (availabilityRequest.current) return;
    const request = new AbortController();
    availabilityRequest.current = request;
    setError("");
    update.mutate({ available, request });
  }
  return (
    <section className="roco-card roco-duty-card" aria-labelledby="driver-availability">
      <h2 id="driver-availability">Your availability</h2>
      <p>
        Going online shares your current location with authorized dispatch while
        the RoCoEats app is active and you choose to stay online. Going offline
        stops routine sharing and clears the dispatch position.
      </p>

      <p className="roco-duty-status" role="status" data-ready={confirmed?.readyForOffers && intent ? 'true' : undefined}>
        {update.isPending && update.variables?.available ? "Requesting a fresh GPS position and connecting…"
          : state.isError ? "Availability could not be verified." : state.isPending ? "Checking availability…"
          : confirmed?.online && !intent ? "Reconnect on this device to start sharing GPS."
          : confirmed?.readyForOffers ? "Online — ready for offers"
          : confirmed?.online ? (confirmed.activeOrderId
            ? "Online — finish your active delivery before taking another."
            : "Connected — waiting for a fresh GPS position accepted by dispatch.")
          : "Offline — new deliveries will not be assigned"}
      </p>
      <button
        className="roco-button primary roco-duty-toggle"
        disabled={
          update.isPending || (!canStop && !confirmed?.approved)
        }
        onClick={() => changeAvailability(!canStop)}
      >
        {canStop
          ? "Go offline"
          : confirmed?.available
            ? "Reconnect on this device"
            : "Go online"}
      </button>
      {state.data?.available && !canStop && (
        <button
          className="roco-button"
          disabled={update.isPending}
          onClick={() => changeAvailability(false)}
        >
          Go offline everywhere
        </button>
      )}
      {error && (
        <p role="alert" className="roco-alert">
          {error}
        </p>
      )}
      {confirmed?.available && !confirmed.online && (
        <p role="status">{intent && dutyIntent.session(userId ?? null)
          ? "Dispatch connection expired. RoCoEats will try to reconnect with fresh GPS while this screen is open."
          : "Your dispatch connection expired. No new offers will be assigned until you reconnect on this device."}</p>
      )}
      {import.meta.env.VITE_APP_AUDIENCE === 'driver' && Capacitor.isNativePlatform() && confirmed?.approved && (
        confirmed.online && intent
          ? <p><a className="roco-button" href="#driver-background-sharing">Set up background sharing</a></p>
          : <p>{confirmed.available ? "Reconnect to view background-sharing controls. Background sharing is off until you explicitly enable it." : "Go online to view background-sharing controls. Background sharing is off until you explicitly enable it."}</p>
      )}
      {!Capacitor.isNativePlatform() && <p>Keep this page open for dispatch GPS. Switching apps or locking the screen can pause updates. The installed Driver app supports separately enabled background sharing.</p>}
      <p>
        {confirmed?.activeOrderId
          ? "You have an active delivery. Complete or release it before taking another."
          : "One active delivery at a time."}
      </p>
      {import.meta.env.VITE_APP_AUDIENCE === 'driver' && <>
        <p role="status">Location session: {locationStatus}</p>
        <p>Last background heartbeat acknowledgement: {evidence.heartbeatAt ? new Date(evidence.heartbeatAt).toLocaleTimeString() : 'Not yet confirmed'}. Last accepted background GPS upload: {evidence.locationAt ? new Date(evidence.locationAt).toLocaleTimeString() : 'Not yet confirmed'}.</p>
        {evidence.failure && <p role="status">Location recovery: {evidence.failure}</p>}
        {evidence.locationFailure && <p role="status">GPS upload recovery: {evidence.locationFailure}</p>}
      </>}
      <NativeDutyDiagnostics/>
      {state.error && (
        <div className="roco-alert">
          <p role="alert">{state.error.message}</p>
          <button className="roco-button" onClick={() => void state.refetch()}>Retry availability</button>
        </div>
      )}
    </section>
  );
}
export function DriverLocationControl({ orderId, available }: { orderId: string; available: boolean }) {
  const foreground = useAppForeground();
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState("");
  const [lastSent, setLastSent] = useState<number | null>(null);
  const lastAttempt = useRef(0);
  useEffect(() => {
    if (!available) {
      setSharing(false);
      setLastSent(null);
    }
  }, [available]);
  useEffect(() => {
    if (!available || !sharing || !foreground) return;
    const controller = new AbortController();
    let inFlight = false;
    let disposed = false;
    let watchId: string | undefined;
    void Geolocation.watchPosition(
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 },
      (position, failure) => {
        if (disposed) return;
        if (failure || !position) {
          setError(
            deviceLocationFailure(failure).message,
          );
          return;
        }
        const now = Date.now();
        const payload = foregroundLocationPayload(position, now);
        if (!payload) {
          setError("Waiting for a fresh, valid GPS fix.");
          return;
        }
        if (inFlight || now - lastAttempt.current < 15000) return;
        lastAttempt.current = now;
        inFlight = true;
        void customFetch<{ accepted: boolean }>(
          `/api/driver/orders/${orderId}/location`,
          {
            method: "POST",
            signal: controller.signal,
            body: payload,
          },
        )
          .then((receipt) => {
            if (disposed) return;
            if (typeof receipt?.accepted !== "boolean") throw new Error("Invalid delivery location acknowledgement");
            if (receipt.accepted) {
              setError("");
              setLastSent(Date.now());
            } else {
              setError("Waiting for a newer GPS fix.");
            }
          })
          .catch((failure) => {
            if (disposed) return;
            const status = accountStatus(failure);
            if (status === 401 || status === 403 || status === 404 || status === 409) {
              setSharing(false);
              setLastSent(null);
              setError("Location sharing stopped. Check your sign-in and current assignment before sharing again.");
              return;
            }
            setError("Location update could not be sent. Sharing resumes when the connection returns.");
          })
          .finally(() => {
            inFlight = false;
          });
      },
    )
      .then((id) => {
        watchId = id;
        if (disposed) void Geolocation.clearWatch({ id }).catch(() => {});
      })
      .catch(error => {
        if (!disposed)
          setError(
            deviceLocationFailure(error).message,
          );
      });
    return () => {
      disposed = true;
      controller.abort();
      if (watchId) void Geolocation.clearWatch({ id: watchId }).catch(() => {});
    };
  }, [available, sharing, orderId, foreground]);
  return (
    <section>
      <button
        className="roco-button"
        aria-pressed={sharing}
        disabled={!available}
        onClick={() => {
          setError("");
          if (sharing) setLastSent(null);
          setSharing(!sharing);
        }}
      >
        {sharing ? "Stop location sharing" : "Share delivery location"}
      </button>
      <p className="roco-meta">
        {sharing && !foreground
          ? "Location sharing is paused while the app is in the background."
          : "Location sharing works while this screen is active."}{" "}
        {lastSent
          ? `Last sent ${new Date(lastSent).toLocaleTimeString()}.`
          : ""}
      </p>
      {error && (
        <p role="alert" className="roco-alert">
          {error}
        </p>
      )}
    </section>
  );
}
export function OrderTracking({ orderId }: { orderId: string }) {
  const tracking = useQuery({
    queryKey: ["tracking", orderId],
    queryFn: ({ signal }) =>
      customFetch<{
        status: string;
        driverAssigned: boolean;
        assignedDriver: { displayName: string } | null;
        deliveryStatus: string;
        arrivedAt: string | null;
        pickedUpAt: string | null;
        deliveredAt: string | null;
        locationStatus: string;
        location: {
          latitude: number;
          longitude: number;
          accuracyMeters: number;
          observedAt: string;
        } | null;
      }>(`/api/orders/${orderId}/tracking`, { signal }),
    refetchInterval: 10000,
    retry: false,
  });
  // A failed or paused refresh must not keep exposing the previous courier or GPS fix.
  const unavailable = tracking.isError || tracking.isPaused;
  const data = unavailable ? undefined : tracking.data;
  return (
    <section aria-label="Delivery tracking">
      <h3>Delivery tracking</h3>
      <button
        type="button"
        className="roco-button"
        disabled={tracking.isFetching}
        onClick={() => void tracking.refetch()}
      >
        Refresh tracking
      </button>
      {tracking.isLoading && <p role="status">Loading delivery progress…</p>}
      {data && (
        <>
          <p>Order: {data.status.replaceAll("_", " ")}</p>
          {data.assignedDriver && (
            <p>Driver: {data.assignedDriver.displayName}</p>
          )}
          {data.arrivedAt && (
            <p>
              Driver reported restaurant arrival:{" "}
              {new Date(data.arrivedAt).toLocaleTimeString()}
            </p>
          )}
          {data.pickedUpAt && (
            <p>
              Pickup confirmed:{" "}
              {new Date(data.pickedUpAt).toLocaleTimeString()}
            </p>
          )}
          {data.deliveredAt && (
            <p>
              Delivery completed:{" "}
              {new Date(data.deliveredAt).toLocaleTimeString()}
            </p>
          )}
        </>
      )}
      {data?.location ? (
        <>
          <p>
            Location updated{" "}
            {new Date(data.location.observedAt).toLocaleTimeString()} ·
            reported accuracy{" "}
            {Math.round(data.location.accuracyMeters)} m
          </p>
          <a
            className="roco-button"
            target="_blank"
            rel="noreferrer"
            href={`https://www.google.com/maps/search/?api=1&query=${data.location.latitude},${data.location.longitude}`}
          >
            View driver's reported location
          </a>
        </>
      ) : data ? (
        <p>
          {data.locationStatus === "not_active"
            ? ["delivered", "cancelled"].includes(data.status)
              ? "This order is closed. Live location sharing has ended."
              : "Live delivery location is available when the order is ready for pickup or on its way."
            : data.locationStatus === "stale"
              ? "The last location is out of date. Waiting for a fresh update."
              : data.driverAssigned
                ? "Driver assigned. Location has not been shared yet."
                : "Waiting for a driver."}
        </p>
      ) : null}
      {unavailable && (
        <p className="roco-alert" role="alert">
          Tracking is temporarily unavailable. Refreshing automatically.
        </p>
      )}
    </section>
  );
}
type AssignmentOrder = {
  orderId: string;
  driverProfileId: string | null;
  assignedAt: string | null;
};
function AssignmentControls({
  order,
  drivers,
  refreshOrder,
}: {
  order: AssignmentOrder;
  drivers: DispatchDriver[];
  refreshOrder: () => Promise<AssignmentOrder | undefined>;
}) {
  const [driverId, setDriverId] = useState(order.driverProfileId ?? "");
  const [reason, setReason] = useState("");
  const [observed, setObserved] = useState(order);
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: () =>
      customFetch<AssignmentOrder>(
        `/api/admin/orders/${order.orderId}/assignment`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            driverProfileId: driverId || null,
            expectedDriverProfileId: observed.driverProfileId,
            expectedAssignedAt: observed.assignedAt,
            reason,
          }),
        },
      ),
    onSuccess: (updated) => {
      setObserved(updated);
      setReason("");
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["admin-dispatch"] }),
  });
  const refresh = useMutation({
    mutationFn: refreshOrder,
    onSuccess: (latest) => {
      if (!latest) return;
      setObserved(latest);
      setDriverId(latest.driverProfileId ?? "");
      setReason("");
      mutation.reset();
    },
  });
  const busy = mutation.isPending || refresh.isPending;
  const assignmentChanged = observed.driverProfileId !== order.driverProfileId || observed.assignedAt !== order.assignedAt;
  const error = refresh.error ?? mutation.error;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || assignmentChanged) return;
        refresh.reset();
        mutation.mutate();
      }}
    >
      <label>
        Delivery assignment
        <select
          aria-label={`Driver for order ${order.orderId}`}
          value={driverId}
          disabled={busy}
          onChange={(event) => setDriverId(event.target.value)}
        >
          <option value="">Unassigned</option>
          {drivers
            .filter(
              (d) =>
                d.profileId === order.driverProfileId ||
                d.readyForOffers === true,
            )
            .map((d) => (
              <option key={d.profileId} value={d.profileId}>
                {d.displayName} · {d.status}
              </option>
            ))}
        </select>
      </label>
      <label>
        Reason for dispatch change
        <input
          required
          minLength={5}
          maxLength={500}
          value={reason}
          disabled={busy}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <button
        className="roco-button"
        type="submit"
        disabled={
          busy || assignmentChanged ||
          reason.trim().length < 5 ||
          (driverId || null) === order.driverProfileId
        }
      >
        {mutation.isPending
          ? "Updating assignment…"
          : driverId
            ? "Assign driver"
            : "Release assignment"}
      </button>
      {error && <p role="alert">{error.message}</p>}
      {assignmentChanged && (
        <p role="status">
          Assignment changed. Refresh values before another dispatch change.
        </p>
      )}
      <button
        type="button"
        className="roco-button"
        disabled={busy}
        onClick={() => refresh.mutate()}
      >
        {refresh.isPending ? "Refreshing assignment values…" : "Refresh assignment values"}
      </button>
      {mutation.isSuccess && <p role="status">Assignment updated.</p>}
      <p className="roco-meta">
        Only approved drivers with a fresh GPS position and no active delivery are eligible.
        Assignment is immediate; pickup confirms possession. Picked-up orders
        require support review.
      </p>
    </form>
  );
}
export function DispatchOperations() {
  const dispatch = useQuery({
    queryKey: ["admin-dispatch"],
    queryFn: ({ signal }) =>
      customFetch<{
        orders: Array<{
          orderId: string;
          status: string;
          restaurantName: string;
          driverProfileId: string | null;
          trackingLocationStatus?: "missing" | "stale" | "fresh";
          assignedAt: string | null;
          arrivedAt: string | null;
          waitingMinutes: number;
          pickupStreet: string;
          pickupCity: string;
          pickupRegion: string;
          pickupPostalCode: string;
          deliveryAddress: NavigationAddress;
        }>;
        drivers: DispatchDriver[];
        mapConfig?: DispatchMapConfig | null;
      }>("/api/admin/dispatch", { signal }),
    refetchInterval: 10000,
    retry: false,
  });
  const unavailable = dispatch.isError || dispatch.isPaused;
  const data = unavailable ? undefined : dispatch.data;
  return (
    <section>
      <h2>Dispatch oversight</h2>
      {data && (
        <DispatchMap
          drivers={data.drivers}
          config={data.mapConfig}
        />
      )}
      {unavailable && (
        <p role="alert" className="roco-alert">
          {dispatch.error?.message ?? "Dispatch is unavailable while offline."}
        </p>
      )}
      {data && <p>
        {data.drivers.filter((d) => d.online).length} approved
        drivers online
      </p>}
      {data?.orders.map((order) => (
        <article key={order.orderId} className="roco-card">
          <h3>{order.restaurantName}</h3>
          <NavigationActions
            label="Pickup destination"
            address={{
              street1: order.pickupStreet,
              city: order.pickupCity,
              region: order.pickupRegion,
              postalCode: order.pickupPostalCode,
            }}
          />
          <NavigationActions
            label="Delivery destination"
            address={order.deliveryAddress}
          />
          <p>
            {order.status.replaceAll("_", " ")} · placed {order.waitingMinutes}{" "}
            minutes ago ·{" "}
            {order.driverProfileId ? "driver assigned" : "no driver assigned"}
          </p>
          {order.driverProfileId && order.trackingLocationStatus !== "fresh" &&
            <p role="status">Driver GPS is unavailable or stale. The current assignment is still active.</p>}
          {order.arrivedAt && (
            <p>
              Driver reported restaurant arrival at{" "}
              {new Date(order.arrivedAt).toLocaleTimeString()}.
            </p>
          )}
          <p className="roco-meta">{order.orderId}</p>
          {order.status === "ready_for_pickup" && (
            <AssignmentControls
              key={order.orderId}
              order={order}
              drivers={data.drivers}
              refreshOrder={async () => {
                const { data } = await dispatch.refetch({ throwOnError: true });
                return data?.orders.find((latest) => latest.orderId === order.orderId);
              }}
            />
          )}
          <OrderTracking orderId={order.orderId} />
        </article>
      ))}
    </section>
  );
}
