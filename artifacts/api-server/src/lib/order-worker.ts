import { processOrderTiming } from "./order-timing";
import { processReservationExpiry, ReservationExpiryConflict } from "./reservation-expiry";
import { orderWorkerComponents } from "./worker-heartbeat";

export async function runOrderWorkerTick(
  stopping: () => boolean,
  heartbeat: (component: typeof orderWorkerComponents[keyof typeof orderWorkerComponents]) => Promise<void>,
) {
  const failures: unknown[] = [];
  const conflictedOrders: string[] = [];
  const phases = [
    [orderWorkerComponents.reservations, () => processReservationExpiry(conflictedOrders)],
    [orderWorkerComponents.timing, processOrderTiming],
  ] as const;
  for (const [component, process] of phases) {
    const failuresBefore = failures.length;
    for (let i = 0; i < 50 && !stopping(); i++) {
      try {
        if (!(await process())) break;
      } catch (error) {
        failures.push(error);
        if (!(error instanceof ReservationExpiryConflict)) break;
        // The failed transaction has rolled back. Retry this order next tick.
        conflictedOrders.push(error.orderId);
      }
    }
    if (!stopping() && failures.length === failuresBefore) {
      try {
        await heartbeat(component);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Order worker tick failed");
}
