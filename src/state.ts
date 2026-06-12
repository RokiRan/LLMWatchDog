import fs from "node:fs/promises";
import path from "node:path";
import type { PausedAgent, PersistedState, WatchdogStateName } from "./types.js";

const EMPTY_STATE: PersistedState = {
  version: 1,
  state: "NORMAL",
  pausedAt: null,
  pausedAgents: [],
  lastCheckAt: null,
  lastRemainsPct: null,
  lastTransitionReason: null,
  consecutiveFailures: 0,
};

export class StateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<PersistedState> {
    try {
      const raw = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed.version !== 1) {
        return { ...EMPTY_STATE };
      }
      return {
        ...EMPTY_STATE,
        ...parsed,
        pausedAgents: Array.isArray(parsed.pausedAgents) ? parsed.pausedAgents : [],
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") return { ...EMPTY_STATE };
      throw err;
    }
  }

  async save(state: PersistedState): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
    await fs.rename(tmp, this.file);
  }

  async clear(): Promise<void> {
    try {
      await fs.unlink(this.file);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") throw err;
    }
  }
}

export interface TransitionInput {
  currentState: WatchdogStateName;
  remainsPct: number;
  pauseThresholdPct: number;
  resumeThresholdPct: number;
  pausedAgents: PausedAgent[];
  failureCount: number;
}

export interface TransitionDecision {
  nextState: WatchdogStateName;
  shouldPauseAgents: PausedAgent[];
  shouldResumeAgents: PausedAgent[];
  reason: string;
}

export function decideTransition(input: TransitionInput): TransitionDecision {
  const {
    currentState,
    remainsPct,
    pauseThresholdPct,
    resumeThresholdPct,
    pausedAgents,
  } = input;

  const pauseLine = pauseThresholdPct / 100;
  const resumeLine = resumeThresholdPct / 100;

  if (currentState === "NORMAL") {
    if (remainsPct <= pauseLine) {
      return {
        nextState: "PAUSED",
        shouldPauseAgents: [],
        shouldResumeAgents: [],
        reason: `remains=${(remainsPct * 100).toFixed(2)}% ≤ ${pauseThresholdPct}%`,
      };
    }
    return {
      nextState: "NORMAL",
      shouldPauseAgents: [],
      shouldResumeAgents: [],
      reason: `remains=${(remainsPct * 100).toFixed(2)}% > ${pauseThresholdPct}%`,
    };
  }

  if (remainsPct >= resumeLine) {
    return {
      nextState: "NORMAL",
      shouldPauseAgents: [],
      shouldResumeAgents: pausedAgents,
      reason: `remains=${(remainsPct * 100).toFixed(2)}% ≥ ${resumeThresholdPct}%`,
    };
  }
  return {
    nextState: "PAUSED",
    shouldPauseAgents: [],
    shouldResumeAgents: [],
    reason: `remains=${(remainsPct * 100).toFixed(2)}% < ${resumeThresholdPct}% (still paused)`,
  };
}
