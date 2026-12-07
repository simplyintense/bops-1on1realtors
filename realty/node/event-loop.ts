/**
 * Small helpers that keep the server answering while a long job runs. A promise that is already resolved does not let the event loop
 * run (awaiting one only runs other microtasks), so a loop of `await`s over local files blocks every request, including
 * /api/health, until it ends. Awaiting this lets pending I/O (a health check, a webhook) run first.
 */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Wraps a job so a call made while the previous call is still running is skipped (and onSkip is told) instead of starting a second
 * copy beside it. The job's own errors are the caller's to handle; the guard is released whether it resolves or throws.
 */
export function singleFlight(job: () => Promise<unknown>, onSkip?: () => void): () => Promise<boolean> {
  let running = false;
  return async () => {
    if (running) {
      onSkip?.();
      return false;
    }
    running = true;
    try {
      await job();
    } finally {
      running = false;
    }
    return true;
  };
}
