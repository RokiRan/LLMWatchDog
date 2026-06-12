export interface AdaptiveConfig {
  enabled: boolean;
  minIntervalMs: number;
  maxIntervalMs: number;
  curveExponent: number;
  useDrainRate: boolean;
  safetyFactor: number;
}

export const DEFAULT_ADAPTIVE: AdaptiveConfig = {
  enabled: true,
  minIntervalMs: 30_000,
  maxIntervalMs: 300_000,
  curveExponent: 0.5,
  useDrainRate: true,
  safetyFactor: 0.33,
};

/**
 * Estimates the drain rate of MiniMax remaining quota (negative = draining,
 * positive = growing) using an exponential moving average. Resets are
 * expected on state transitions (NORMAL <-> PAUSED) since a fresh quota
 * window invalidates prior rate history.
 */
export class DrainRateEstimator {
  private ema = 0;
  private lastRemains: number | null = null;
  private lastTime = 0;
  private readonly alpha: number;

  constructor(alpha = 0.3) {
    this.alpha = alpha;
  }

  /**
   * Update the estimator with a fresh sample. Returns the new EMA.
   * No-op on the first call (no previous sample to compare against).
   */
  update(currentRemains: number, now: number = Date.now()): number {
    if (this.lastRemains === null) {
      this.lastRemains = currentRemains;
      this.lastTime = now;
      return 0;
    }
    const dtSec = Math.max((now - this.lastTime) / 1000, 0.1);
    const instant = (currentRemains - this.lastRemains) / dtSec;
    this.ema = (1 - this.alpha) * this.ema + this.alpha * instant;
    this.lastRemains = currentRemains;
    this.lastTime = now;
    return this.ema;
  }

  reset(): void {
    this.ema = 0;
    this.lastRemains = null;
    this.lastTime = 0;
  }

  getEma(): number {
    return this.ema;
  }

  /**
   * Seconds until `remains` is predicted to drop below `threshold`,
   * or null if not draining / not enough data.
   */
  secondsUntilBelow(threshold: number): number | null {
    if (this.ema >= 0) return null;
    if (this.lastRemains === null) return null;
    if (this.lastRemains <= threshold) return 0;
    return (this.lastRemains - threshold) / -this.ema;
  }
}

/**
 * Outer-envelope interval: a continuous curve mapping current remaining
 * fraction in [0, 1] to a poll interval in [minIntervalMs, maxIntervalMs].
 *
 *   interval = min + (max - min) * pow(remains, p)
 *
 * With p = 0.5 (sqrt) the curve is biased toward `min` as remains
 * approaches 0, giving fast response near the threshold without
 * thrashing when plenty of quota is available.
 */
export function curveInterval(remainsPct: number, cfg: AdaptiveConfig): number {
  const clamped = Math.max(0, Math.min(1, remainsPct));
  const t = Math.pow(clamped, cfg.curveExponent);
  const raw = cfg.minIntervalMs + (cfg.maxIntervalMs - cfg.minIntervalMs) * t;
  return Math.round(raw);
}

export type NextIntervalSource = "curve" | "drain" | "below-threshold" | "paused" | "fixed";

export interface NextIntervalResult {
  intervalMs: number;
  source: NextIntervalSource;
  reason: string;
  envelopeMs: number;
  drainEmaPerSec: number;
}

export interface ComputeInput {
  remainsPct: number;
  drainEmaPerSec: number;
  pauseThresholdPct: number;
  state: "NORMAL" | "PAUSED";
  cfg: AdaptiveConfig;
  fixedIntervalMs: number;
}

/**
 * Computes the next poll interval based on:
 *   1. Whether adaptive polling is enabled (otherwise: fixedIntervalMs)
 *   2. Current watchdog state (PAUSED forces a fast poll to detect reset)
 *   3. The sqrt curve envelope
 *   4. The drain-rate prediction, clamped inside the envelope
 */
export function computeNextInterval(input: ComputeInput): NextIntervalResult {
  const { remainsPct, drainEmaPerSec, pauseThresholdPct, state, cfg, fixedIntervalMs } = input;

  if (!cfg.enabled) {
    return {
      intervalMs: fixedIntervalMs,
      source: "fixed",
      reason: "adaptive disabled",
      envelopeMs: fixedIntervalMs,
      drainEmaPerSec,
    };
  }

  if (state === "PAUSED") {
    return {
      intervalMs: cfg.minIntervalMs,
      source: "paused",
      reason: "state=PAUSED fast poll",
      envelopeMs: cfg.minIntervalMs,
      drainEmaPerSec,
    };
  }

  const envelope = curveInterval(remainsPct, cfg);
  const pauseLine = pauseThresholdPct / 100;

  if (remainsPct <= pauseLine) {
    return {
      intervalMs: cfg.minIntervalMs,
      source: "below-threshold",
      reason: `remains=${(remainsPct * 100).toFixed(2)}% <= ${pauseThresholdPct}%`,
      envelopeMs: envelope,
      drainEmaPerSec,
    };
  }

  if (!cfg.useDrainRate || drainEmaPerSec >= 0 || !isFinite(drainEmaPerSec)) {
    return {
      intervalMs: envelope,
      source: "curve",
      reason: `curve(remains=${(remainsPct * 100).toFixed(1)}%) drain<=0`,
      envelopeMs: envelope,
      drainEmaPerSec,
    };
  }

  const secondsToPause = (remainsPct - pauseLine) / -drainEmaPerSec;
  if (!isFinite(secondsToPause) || secondsToPause <= 0) {
    return {
      intervalMs: cfg.minIntervalMs,
      source: "drain",
      reason: "secondsToPause<=0",
      envelopeMs: envelope,
      drainEmaPerSec,
    };
  }
  const predicted = secondsToPause * 1000 * cfg.safetyFactor;
  const final = Math.max(cfg.minIntervalMs, Math.min(envelope, predicted));
  return {
    intervalMs: Math.round(final),
    source: "drain",
    reason: `drain=${(drainEmaPerSec * 100).toFixed(4)}%/s pred=${predicted.toFixed(0)}ms env=${envelope}ms`,
    envelopeMs: envelope,
    drainEmaPerSec,
  };
}
