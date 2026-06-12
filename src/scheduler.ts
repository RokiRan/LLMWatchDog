import { MiniMaxClient } from "./minimax.js";
import { PaseoController, snapshotPausedAgents } from "./paseo.js";
import { decideTransition, StateStore, type TransitionDecision } from "./state.js";
import { Notifier } from "./notifier.js";
import type { PersistedState, WatchdogConfig } from "./types.js";

export interface TickResult {
  state: PersistedState;
  decision: TransitionDecision;
}

export class WatchdogLoop {
  private store: StateStore;
  private notifier: Notifier;
  private minimax: MiniMaxClient;
  private paseo: PaseoController;
  private cfg: WatchdogConfig;

  constructor(cfg: WatchdogConfig) {
    this.cfg = cfg;
    this.store = new StateStore(cfg.watchdog.stateFile);
    this.notifier = new Notifier(cfg.watchdog);
    this.minimax = new MiniMaxClient(cfg.minimax);
    this.paseo = new PaseoController(cfg.paseo);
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

    return { state: next, decision };
  }

  async runForever(): Promise<void> {
    const interval = this.cfg.watchdog.pollIntervalMs;
    this.notifier.info(`WatchDog started (interval=${interval}ms)`);
    let backoff = 0;
    for (;;) {
      try {
        await this.tick();
        backoff = 0;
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
      await sleep(interval);
    }
  }

  async shutdown(): Promise<void> {
    await this.paseo.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
