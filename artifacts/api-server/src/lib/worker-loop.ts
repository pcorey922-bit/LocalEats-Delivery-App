export async function runWorkerBatch(jobs: Promise<boolean>[]) {
  // Keep the loop busy until every started job has settled, even on failure.
  const results = await Promise.allSettled(jobs);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return results.some((result) => result.status === "fulfilled" && result.value);
}

export function startWorkerLoop(options: {
  intervalMs: number;
  run: (
    stopping: () => boolean,
    progress: () => Promise<void>,
  ) => Promise<void>;
  onError: (error: unknown) => void;
  onSuccess?: () => Promise<void>;
}) {
  let stopping = false;
  let current: Promise<void> | null = null;
  const tick = () => {
    if (stopping || current) return;
    current = Promise.resolve()
      .then(async () => {
        if (stopping) return;
        await options.run(
          () => stopping,
          async () => {
            await options.onSuccess?.();
          },
        );
        // A run may return early when draining. Only an active loop can
        // certify the whole tick, even if it reported individual progress.
        if (!stopping) await options.onSuccess?.();
      })
      .catch(options.onError)
      .finally(() => {
        current = null;
      });
  };
  const timer = setInterval(tick, options.intervalMs);
  timer.unref();
  tick();
  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await current;
    },
    running: () => current !== null,
  };
}
