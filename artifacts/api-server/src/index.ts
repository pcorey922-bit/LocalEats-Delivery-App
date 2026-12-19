import { runMaintenanceTick } from "./lib/maintenance-worker";
import { runOrderWorkerTick } from "./lib/order-worker";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import app from "./app";
import { processWebhookInbox } from "./lib/webhook-worker";
import { processFinancialOperation } from "./lib/financial-operations";
import { processPayoutProvisioning } from "./lib/payout-onboarding";
import { drainPushBatch } from "./lib/push";
import { paymentMode } from "./lib/commerce-policy";
import { runWorkerBatch, startWorkerLoop } from "./lib/worker-loop";
import { maintenanceWorkerComponent, recordWorkerHeartbeat } from "./lib/worker-heartbeat";
import { logger } from "./lib/logger";
paymentMode();
const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("PORT must be an integer from 1 to 65535");
const instanceId = randomUUID();
function reportWorkerFailure(component: string) {
  logger.error({ component }, "Worker failed; saved jobs remain recoverable");
}

function worker(
  component: string,
  intervalMs: number,
  run: (
    stopping: () => boolean,
    progress: () => Promise<void>,
  ) => Promise<void>,
) {
  return startWorkerLoop({
    intervalMs,
    run,
    onError: () => reportWorkerFailure(component),
    onSuccess: () => recordWorkerHeartbeat(`${instanceId}:${component}`, component),
  });
}
const loops = [
  startWorkerLoop({
    intervalMs: 15000,
    run: (stopping) => runOrderWorkerTick(stopping, (component) =>
      recordWorkerHeartbeat(`${instanceId}:${component}`, component)),
    onError: () => reportWorkerFailure("orders"),
  }),
  worker("webhooks", 2000, async (stopping, progress) => {
    if (paymentMode() !== "stripe_test") return;
    for (let i = 0; i < 20 && !stopping(); i++) {
      if (!(await processWebhookInbox())) break;
      await progress();
    }
  }),
  worker("finance", 2000, async (stopping, progress) => {
    if (paymentMode() !== "stripe_test") return;
    for (let i = 0; i < 3 && !stopping(); i++) {
      const worked = await runWorkerBatch(
        Array.from({ length: 4 }, () => processFinancialOperation()),
      );
      if (!worked) break;
      await progress();
    }
  }),
  worker("onboarding", 2000, async (stopping, progress) => {
    if (paymentMode() !== "stripe_test") return;
    for (let i = 0; i < 5 && !stopping(); i++) {
      if (!(await processPayoutProvisioning())) break;
      await progress();
    }
  }),
  worker("push", 15000, async (stopping, progress) => {
    await drainPushBatch(stopping, progress);
  }),
  worker(maintenanceWorkerComponent, 60000, runMaintenanceTick),
];
const server = app.listen(port, () =>
  logger.info({ port }, "Server listening"),
);
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.env.ROCOEATS_DRAINING = "1";
  logger.info({ signal }, "Draining requests and workers");
  const deadline = setTimeout(() => {
    server.closeAllConnections();
    logger.error(
      "Drain deadline reached; unconfirmed jobs retain recovery leases",
    );
    process.exit(1);
  }, 45000);
  deadline.unref();
  try {
    await Promise.all([
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
      ...loops.map((loop) => loop.stop()),
    ]);
    await pool.end();
    clearTimeout(deadline);
    process.exit(0);
  } catch {
    clearTimeout(deadline);
    logger.error("Shutdown failed; saved job leases remain recoverable");
    process.exit(1);
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
