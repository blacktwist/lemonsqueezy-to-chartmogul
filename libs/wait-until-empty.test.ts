import { describe, it, expect } from "vitest";
import { waitUntilEmpty } from "./wait-until-empty.js";

// Returns one list per call; repeats the last one when it runs out.
const fetcher = (counts: number[]) => {
  let call = 0;
  const fetchAll = async () => {
    const count = counts[Math.min(call, counts.length - 1)];
    call++;
    return new Array(count).fill({});
  };
  return { fetchAll, calls: () => call };
};

// Fake clock advanced by sleep, so tests don't wait.
const clock = () => {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
};

const options = (c: ReturnType<typeof clock>) => ({
  delayMs: 5000,
  maxChecksWithoutProgress: 3,
  timeoutMs: 60_000,
  now: c.now,
  sleep: c.sleep,
  log: () => {},
});

describe("waitUntilEmpty", () => {
  it("returns at once when nothing is left", async () => {
    const f = fetcher([0]);
    await waitUntilEmpty(f.fetchAll, "customers", options(clock()));
    expect(f.calls()).toBe(1);
  });

  it("keeps waiting while the count drops, past a fixed number of checks", async () => {
    // The 2026-12-04 run: still dropping when the old 10-check limit gave up.
    const f = fetcher([102, 100, 99, 98, 97, 96, 89, 87, 85, 83, 60, 30, 0]);
    await waitUntilEmpty(f.fetchAll, "customers", {
      ...options(clock()),
      timeoutMs: 15 * 60_000,
    });
    expect(f.calls()).toBe(13);
  });

  it("tolerates a few checks without progress", async () => {
    const f = fetcher([10, 10, 10, 5, 0]);
    await waitUntilEmpty(f.fetchAll, "customers", options(clock()));
    expect(f.calls()).toBe(5);
  });

  it("does not count a count going back up as progress", async () => {
    const f = fetcher([10, 12, 11, 10]);
    await expect(
      waitUntilEmpty(f.fetchAll, "customers", options(clock()))
    ).rejects.toThrow(/none disappeared in the last 3 checks/);
  });

  it("aborts when deletion stalls", async () => {
    const f = fetcher([50, 40, 40]);
    await expect(
      waitUntilEmpty(f.fetchAll, "customers", options(clock()))
    ).rejects.toThrow(/40 customers still present/);
    expect(f.calls()).toBe(5);
  });

  it("aborts at the deadline even while still making progress", async () => {
    const f = fetcher(Array.from({ length: 100 }, (_, i) => 1000 - i));
    await expect(
      waitUntilEmpty(f.fetchAll, "customers", options(clock()))
    ).rejects.toThrow(/after 60s/);
  });
});
