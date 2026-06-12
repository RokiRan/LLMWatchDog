import { MiniMaxClient } from "./minimax.js";
import { PaseoController, snapshotPausedAgents } from "./paseo.js";
import { decideTransition, StateStore, type TransitionDecision } from "./state.js";
import { Notifier } from "./notifier.js";
import {
  DrainRateEstimator,
  computeNextInterval,
  type NextIntervalResult,
} from "./adaptive.js";
import type { PersistedState, WatchdogConfig, WatchdogStateName } from "./types.js";

export interface TickResult {
  state: PersistedState;
  decision: TransitionDecision;
  nextInterval: NextIntervalResult;
}

export class WatchdogLoop {
  private store: StateStore;
  private notifier: Notifier;
  private minimax: MiniMaxClient;
  private paseo: PaseoController;
  private cfg: WatchdogConfig;
  private drain: DrainRateEstimator;
  private lastStateName: WatchdogStateName = "NORMAL";
  private abortRequested = false;

  constructor(cfg: WatchdogConfig) {
    this.cfg = cfg;
    this.store = new StateStore(cfg.watchdog.stateFile);
    this.notifier = new Notifier(cfg.watchdog);
    this.minimax = new MiniMaxClient(cfg.minimax);
    this.paseo = new PaseoController(cfg.paseo);
    this.drain = new DrainRateEstimator();
  }

  get notif(): Notifier {
    return this.notifier;
  }

  async tick(): Promise<TickResult> {
    const current = await this.store.load();
    const remains = await this.minimax.fetchRemains();
    this.notifier.info(
      `MiniMax ${remains.source} remains=${(remains.remainsPct * 100).toFixed(2)}% ` +
        (remains.resetAt ? `(reset ${remains.resetAt})` : ""),
    );

    const decision = decideTransition({
      currentState: current.state,
      remainsPct: remains.remainsPct,
      pauseThresholdPct: this.cfg.watchdog.pauseThresholdPct,
      resumeThresholdPct: this.cfg.watchdog.resumeThresholdPct,
      pausedAgents: current.pausedAgents,
      failureCount: current.consecutiveFailures,
    });

    const next: PersistedState = {
      ...current,
      state: decision.nextState,
      lastCheckAt: new Date().toISOString(),
      lastRemainsPct: remains.remainsPct,
      lastTransitionReason: decision.reason,
      consecutiveFailures: 0,
    };

    if (decision.nextState === "PAUSED" && current.state === "NORMAL") {
      try {
        const running = await this.paseo.listRunningAgents();
        this.notifier.info(`Found ${running.length} running agent(s) to pause`);
        const snapshots = await snapshotPausedAgents(this.paseo, running);
        for (const agent of running) {
          try {
            await this.paseo.cancelAgent(agent.id);
            this.notifier.info(
              `Cancelled agent ${agent.id} (${agent.name ?? agent.provider ?? "?"})`,
            );
          } catch (err) {
            this.notifier.error(
              `Failed to cancel agent ${agent.id}: ${(err as Error).message}`,
            );
          }
        }
        next.pausedAgents = snapshots;
        next.pausedAt = new Date().toISOString();
        await this.store.save(next);
        this.notifier.transitionPaused(snapshots.length, remains.remainsPct);
      } catch (err) {
        this.notifier.error(
          `Paseo pause transition failed (will retry next tick): ${(err as Error).message}`,
        );
        next.state = current.state;
        next.consecutiveFailures = current.consecutiveFailures + 1;
        await this.store.save(next);
      }
    } else if (decision.nextState === "NORMAL" && current.state === "PAUSED") {
      try {
        const toResume = current.pausedAgents;
        for (const agent of toResume) {
          try {
            await this.paseo.resumeAgent(agent.id, agent.resumePrompt);
            this.notifier.info(
              `Resumed agent ${agent.id} (${agent.name ?? agent.provider ?? "?"})`,
            );
          } catch (err) {
            this.notifier.error(
              `Failed to resume agent ${agent.id}: ${(err as Error).message}`,
            );
          }
        }
        next.pausedAgents = [];
        next.pausedAt = null;
        await this.store.save(next);
        this.notifier.transitionResumed(toResume.length, remains.remainsPct);
      } catch (err) {
        this.notifier.error(
          `Paseo resume transition failed (will retry next tick): ${(err as Error).message}`,
        );
        next.state = current.state;
        next.consecutiveFailures = current.consecutiveFailures + 1;
        await this.store.save(next);
      }
    } else {
      await this.store.save(next);
    }

    this.drain.update(next.lastRemainsPct ?? remains.remainsPct);
    if (next.state !== this.lastStateName) {
      const oldState = this.lastStateName;
      this.drain.reset();
      this.lastStateName = next.state;
      this.notifier.debug(`state transition ${oldState} -> ${next.state}: drain estimator reset`);
    }

    const nextInterval = computeNextInterval({
      remainsPct: next.lastRemainsPct ?? 1,
      drainEmaPerSec: this.drain.getEma(),
      pauseThresholdPct: this.cfg.watchdog.pauseThresholdPct,
      state: next.state,
      cfg: this.cfg.watchdog.adaptive,
      fixedIntervalMs: this.cfg.watchdog.pollIntervalMs,
    });

    this.notifier.debug(
      `next tick in ${(nextInterval.intervalMs / 1000).toFixed(1)}s ` +
        `source=${nextInterval.source} reason=${nextInterval.reason} ` +
        `drainEma=${(nextInterval.drainEmaPerSec * 100).toFixed(4)}%/s ` +
        `envelope=${(nextInterval.envelopeMs / 1000).toFixed(1)}s`,
    );

    return { state: next, decision, nextInterval };
  }

  async runForever(): Promise<void> {
    const adaptiveOn = this.cfg.watchdog.adaptive.enabled;
    this.notifier.info(
      `WatchDog started (adaptive=${adaptiveOn} min=${this.cfg.watchdog.adaptive.minIntervalMs}ms max=${this.cfg.watchdog.adaptive.maxIntervalMs}ms)`,
    );
    let backoff = 0;
    let lastIntervalMs = this.cfg.watchdog.pollIntervalMs;
    for (;;) {
      if (this.abortRequested) break;
      try {
        const result = await this.tick();
        lastIntervalMs = result.nextInterval.intervalMs;
        backoff = 0;
        this.notifier.debug(
          `next tick in ${(lastIntervalMs / 1000).toFixed(1)}s ` +
            `source=${result.nextInterval.source} reason=${result.nextInterval.reason} ` +
            `drainEma=${(result.nextInterval.drainEmaPerSec * 100).toFixed(4)}%/s ` +
            `envelope=${(result.nextInterval.envelopeMs / 1000).toFixed(1)}s`,
        );
      } catch (err) {
        this.notifier.error(`Tick failed: ${(err as Error).message}`);
        backoff = Math.min(backoff ? backoff * 2 : 5_000, 5 * 60_000);
        const current = await this.store.load().catch(() => null);
        if (current) {
          await this.store.save({
            ...current,
            consecutiveFailures: current.consecutiveFailures + 1,
          });
        }
        await sleep(backoff);
        continue;
      }
      await sleep(lastIntervalMs);
    }
  }

  async shutdown(): Promise<void> {
    this.abortRequested = true;
    await this.paseo.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
