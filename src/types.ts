export type LifecycleStatus = "initializing" | "idle" | "running" | "error" | "closed";

export interface MiniMaxRemains {
  raw: unknown;
  remainsPct: number;
  resetAt: string | null;
  windowHours: number | null;
  source: "5h" | "weekly" | "unknown";
  modelName?: string;
  weeklyResetAt?: string | null;
  status5h?: string;
  statusWeekly?: string;
}

export interface MiniMaxApiResponse {
  code?: number;
  message?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface WatchdogConfig {
  minimax: {
    apiBase: string;
    subscriptionKey: string;
  };
  paseo: {
    host: string;
    port: number;
  };
  watchdog: {
    pollIntervalMs: number;
    pauseThresholdPct: number;
    resumeThresholdPct: number;
    stateFile: string;
    logLevel: "debug" | "info" | "warn" | "error";
    notifyOnTransition: boolean;
    adaptive: {
      enabled: boolean;
      minIntervalMs: number;
      maxIntervalMs: number;
      curveExponent: number;
      useDrainRate: boolean;
      safetyFactor: number;
    };
  };
}

export type WatchdogStateName = "NORMAL" | "PAUSED";

export interface PausedAgent {
  id: string;
  name: string | null;
  provider: string | null;
  resumePrompt: string;
  pausedAt: string;
  cwd: string | null;
  worktreeBranch: string | null;
}

export interface PersistedState {
  version: 1;
  state: WatchdogStateName;
  pausedAt: string | null;
  pausedAgents: PausedAgent[];
  lastCheckAt: string | null;
  lastRemainsPct: number | null;
  lastTransitionReason: string | null;
  consecutiveFailures: number;
}

export interface PaseoAgentSummary {
  id: string;
  name: string | null;
  title: string | null;
  provider: string | null;
  cwd: string | null;
  lifecycleStatus: LifecycleStatus;
  worktreeBranch: string | null;
  lastUserPrompt: string | null;
}
