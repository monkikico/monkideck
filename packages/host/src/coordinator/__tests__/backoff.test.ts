/**
 * Backoff is pure arithmetic, so it is tested as arithmetic.
 *
 * No timers here at all. The properties worth holding — monotonic growth, a cap
 * that is a bound rather than a suggestion, jitter that cannot leave the
 * interval — are properties of a function, and asserting them through a clock
 * would test the scheduler's use of this rather than this.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_BACKOFF, backoffDelay, type BackoffPolicy } from "../backoff.js";

/** No jitter, so the growth curve is exactly assertable. */
const PLAIN: BackoffPolicy = { baseMs: 100, maxMs: 1_000, factor: 2, jitter: 0 };

describe("backoffDelay", () => {
  it("waits nothing when nothing has failed", () => {
    expect(backoffDelay(0, PLAIN)).toBe(0);
  });

  it("treats a negative count as nothing having failed", () => {
    // Not a case the scheduler produces, but a caller recovering from a success
    // should not have to guard the call for it to be meaningful.
    expect(backoffDelay(-3, PLAIN)).toBe(0);
  });

  it("waits the base delay on the first failure", () => {
    expect(backoffDelay(1, PLAIN)).toBe(100);
  });

  it("grows by the factor on each consecutive failure", () => {
    expect([2, 3, 4].map((n) => backoffDelay(n, PLAIN))).toEqual([200, 400, 800]);
  });

  it("stops at the cap instead of growing past it", () => {
    expect(backoffDelay(5, PLAIN)).toBe(1_000);
    expect(backoffDelay(50, PLAIN)).toBe(1_000);
  });

  it("survives a failure count large enough to overflow the exponent", () => {
    // `Math.pow(2, 5000)` is `Infinity`, and `Math.min(Infinity, cap)` is the
    // cap. Asserted because the obvious alternative — multiplying in a loop
    // until the cap is exceeded — does not behave this way, so a future
    // rewrite should have to notice.
    expect(backoffDelay(5_000, PLAIN)).toBe(1_000);
    expect(Number.isFinite(backoffDelay(5_000, PLAIN))).toBe(true);
  });

  it("never decreases as failures accumulate", () => {
    const delays = Array.from({ length: 20 }, (_, index) =>
      backoffDelay(index + 1, PLAIN),
    );
    for (let index = 1; index < delays.length; index += 1) {
      expect(delays[index]).toBeGreaterThanOrEqual(delays[index - 1] ?? 0);
    }
  });
});

describe("jitter", () => {
  it("spans zero to the capped delay at full jitter", () => {
    const full: BackoffPolicy = { ...PLAIN, jitter: 1 };
    expect(backoffDelay(3, full, () => 0)).toBe(0);
    expect(backoffDelay(3, full, () => 1)).toBe(400);
    expect(backoffDelay(3, full, () => 0.5)).toBe(200);
  });

  it("spans only the jittered fraction at partial jitter", () => {
    const half: BackoffPolicy = { ...PLAIN, jitter: 0.5 };
    // Half the delay is always waited; the other half is spread.
    expect(backoffDelay(3, half, () => 0)).toBe(200);
    expect(backoffDelay(3, half, () => 1)).toBe(400);
  });

  it("clamps a jitter above 1 rather than overshooting the cap", () => {
    // `jitter: 2` would make `spread` twice the delay, and `capped - spread`
    // negative — a *negative* wait, which a timer would fire immediately and
    // for ever. The cap has to hold whatever the policy says.
    const silly: BackoffPolicy = { ...PLAIN, jitter: 5 };
    expect(backoffDelay(3, silly, () => 0)).toBe(0);
    expect(backoffDelay(3, silly, () => 1)).toBe(400);
  });

  it("stays inside zero and the cap for every random value", () => {
    const policy = DEFAULT_BACKOFF;
    for (const random of [0, 0.001, 0.25, 0.5, 0.75, 0.999, 1]) {
      for (const failures of [1, 2, 5, 10, 30]) {
        const delay = backoffDelay(failures, policy, () => random);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(policy.maxMs);
      }
    }
  });

  it("decorrelates devices that failed at the same moment", () => {
    // The reason jitter exists: eight bulbs behind one switch fail together,
    // and without jitter they retry together for ever, arriving as a burst at a
    // bridge that is already struggling.
    const full: BackoffPolicy = { ...PLAIN, jitter: 1 };
    const randoms = [0.1, 0.3, 0.55, 0.8];
    const delays = randoms.map((value) => backoffDelay(4, full, () => value));
    expect(new Set(delays).size).toBe(randoms.length);
  });
});

describe("DEFAULT_BACKOFF", () => {
  it("reaches its cap within a minute of failures", () => {
    // The number that matters operationally: how long a light left unplugged
    // overnight waits between retries, and therefore how many requests it
    // costs. 1s doubling to 60s hits the ceiling on the seventh failure.
    const noJitter: BackoffPolicy = { ...DEFAULT_BACKOFF, jitter: 0 };
    expect(backoffDelay(7, noJitter)).toBe(DEFAULT_BACKOFF.maxMs);
  });
});
