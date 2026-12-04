import type { Tracker, SyncResult } from "./tracker.ts";
import type { SyncStatus } from "./summary.ts";

export function newStatus(live: boolean): SyncStatus {
  return { live, lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0 };
}

/**
 * Keeps the ledger in sync forever. Errors never stop the loop; it backs off
 * (up to 5 minutes) and retries, recording what happened in `status`.
 */
export async function runLive(
  tracker: Tracker,
  status: SyncStatus,
  pollSeconds: number,
  onResult: (r: SyncResult) => void,
  shouldStop: () => boolean = () => false,
) {
  while (!shouldStop()) {
    status.lastAttemptAt = new Date().toISOString();
    try {
      onResult(await tracker.syncOnce());
      status.lastSuccessAt = new Date().toISOString();
      status.lastError = null;
      status.consecutiveFailures = 0;
    } catch (e) {
      status.lastError = (e as Error).message;
      status.consecutiveFailures++;
      console.error(`sync failed (attempt ${status.consecutiveFailures}): ${status.lastError.split("\n")[0]}`);
    }
    const wait = Math.min(pollSeconds * 1000 * 2 ** status.consecutiveFailures, 5 * 60_000);
    await new Promise((r) => setTimeout(r, wait));
  }
}
