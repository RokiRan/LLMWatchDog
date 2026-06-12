import type {
  MiniMaxRemains,
  MiniMaxApiResponse,
  WatchdogConfig,
} from "./types.js";

const TIMEOUT_MS = 15_000;

interface ModelRemainsEntry {
  model_name?: string;
  start_time?: number;
  end_time?: number;
  remains_time?: number;
  current_interval_total_count?: number;
  current_interval_usage_count?: number;
  current_interval_remaining_percent?: number;
  current_interval_status?: number;
  weekly_start_time?: number;
  weekly_end_time?: number;
  weekly_remains_time?: number;
  current_weekly_total_count?: number;
  current_weekly_usage_count?: number;
  current_weekly_remaining_percent?: number;
  current_weekly_status?: number;
}

function pickString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function pickNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function statusToText(n: number | undefined): string {
  switch (n) {
    case 1:
      return "normal";
    case 2:
      return "exhausted";
    case 3:
      return "warning";
    default:
      return "unknown";
  }
}

/**
 * Parses the real MiniMax /v1/token_plan/remains response shape:
 *
 * {
 *   "model_remains": [
 *     {
 *       "model_name": "general" | "video" | ...,
 *       "current_interval_remaining_percent": 0-100,  // 5h window
 *       "current_weekly_remaining_percent":   0-100,  // weekly window
 *       "end_time": 1781280000000,                    // 5h reset (ms epoch)
 *       "weekly_end_time": 1781452800000,             // weekly reset (ms epoch)
 *       "current_interval_status": 1,                // 1=normal, 2=exhausted, 3=warning
 *       "current_weekly_status": 1
 *     }, ...
 *   ],
 *   "base_resp": { "status_code": 0, "status_msg": "success" }
 * }
 *
 * Strategy: pick the model with the LOWEST `current_interval_remaining_percent`
 * (most-constrained bucket). That's the one whose 5h limit we'd hit first.
 * Returned `remainsPct` is normalised to a fraction in [0, 1] where 1.0 = full.
 */
function parseRemains(body: MiniMaxApiResponse): MiniMaxRemains {
  const baseResp = body.base_resp as
    | { status_code?: number; status_msg?: string }
    | undefined;
  if (baseResp && typeof baseResp.status_code === "number" && baseResp.status_code !== 0) {
    throw new Error(
      `MiniMax API error: code=${baseResp.status_code} msg=${baseResp.status_msg ?? "(none)"}`,
    );
  }

  const modelRemainsRaw = body.model_remains;
  if (!Array.isArray(modelRemainsRaw) || modelRemainsRaw.length === 0) {
    throw new Error(
      `MiniMax response missing model_remains array. Raw: ${JSON.stringify(body).slice(0, 500)}`,
    );
  }
  const entries = modelRemainsRaw as ModelRemainsEntry[];

  let chosen: {
    name: string;
    remainingPct: number;
    resetAt: string | null;
    weeklyResetAt: string | null;
    status5h: string;
    statusWeekly: string;
  } | null = null;

  for (const e of entries) {
    const remainingPct = pickNumber(e.current_interval_remaining_percent);
    if (remainingPct === null) continue;
    const normalised = Math.max(0, Math.min(100, remainingPct)) / 100;
    const endMs = pickNumber(e.end_time);
    const weeklyEndMs = pickNumber(e.weekly_end_time);
    const resetAt = endMs ? new Date(endMs).toISOString() : null;
    const weeklyResetAt = weeklyEndMs ? new Date(weeklyEndMs).toISOString() : null;
    const status5h = statusToText(e.current_interval_status);
    const statusWeekly = statusToText(e.current_weekly_status);

    if (!chosen || normalised < chosen.remainingPct) {
      chosen = {
        name: pickString(e.model_name) ?? "unknown",
        remainingPct: normalised,
        resetAt,
        weeklyResetAt,
        status5h,
        statusWeekly,
      };
    }
  }

  if (!chosen) {
    throw new Error(
      `No usable model entry in MiniMax response. Raw: ${JSON.stringify(body).slice(0, 500)}`,
    );
  }

  return {
    raw: body,
    remainsPct: chosen.remainingPct,
    resetAt: chosen.resetAt,
    windowHours: 5,
    source: "5h" as const,
    modelName: chosen.name,
    weeklyResetAt: chosen.weeklyResetAt,
    status5h: chosen.status5h,
    statusWeekly: chosen.statusWeekly,
  };
}

export class MiniMaxClient {
  constructor(private readonly cfg: WatchdogConfig["minimax"]) {}

  async fetchRemains(): Promise<MiniMaxRemains> {
    const url = `${this.cfg.apiBase.replace(/\/+$/, "")}/v1/token_plan/remains`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.cfg.subscriptionKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `MiniMax API ${res.status} ${res.statusText}: ${text.slice(0, 200)}`,
        );
      }
      const body = (await res.json()) as MiniMaxApiResponse;
      return parseRemains(body);
    } finally {
      clearTimeout(timer);
    }
  }
}
