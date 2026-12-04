/**
 * ChartMogul deletes records asynchronously: its list endpoints keep returning
 * deleted records for a while, longer when many were deleted at once. Poll until
 * the list is empty, and give up only when deletion stops making progress or an
 * overall deadline passes, instead of after a fixed number of checks.
 */

export interface WaitUntilEmptyOptions {
  /** Delay between two checks. */
  delayMs: number;
  /** Give up after this many checks in a row with no record disappearing. */
  maxChecksWithoutProgress: number;
  /** Give up after this long in total, even if records are still disappearing. */
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export const waitUntilEmpty = async (
  fetchAll: () => Promise<unknown[]>,
  label: string,
  {
    delayMs,
    maxChecksWithoutProgress,
    timeoutMs,
    sleep = defaultSleep,
    now = Date.now,
    log = console.log,
  }: WaitUntilEmptyOptions
): Promise<void> => {
  const startedAt = now();
  let lowest = Infinity;
  let checksWithoutProgress = 0;

  for (let check = 1; ; check++) {
    const remaining = (await fetchAll()).length;
    if (remaining === 0) {
      log(`Confirmed all ${label} are gone.`);
      return;
    }

    if (remaining < lowest) {
      lowest = remaining;
      checksWithoutProgress = 0;
    } else {
      checksWithoutProgress++;
    }

    const elapsedMs = now() - startedAt;
    if (checksWithoutProgress >= maxChecksWithoutProgress) {
      throw new Error(
        `${remaining} ${label} still present in ChartMogul and none disappeared in the last ${checksWithoutProgress} checks; aborting sync to avoid importing on top of stale data.`
      );
    }
    if (elapsedMs >= timeoutMs) {
      throw new Error(
        `${remaining} ${label} still present in ChartMogul after ${Math.round(elapsedMs / 1000)}s; aborting sync to avoid importing on top of stale data.`
      );
    }

    log(
      `${remaining} ${label} still visible after deletion (check ${check}, ${Math.round(elapsedMs / 1000)}s elapsed), waiting for ChartMogul to catch up...`
    );
    await sleep(delayMs);
  }
};
