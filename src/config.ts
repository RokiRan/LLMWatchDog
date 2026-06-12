import "dotenv/config";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { DEFAULT_ADAPTIVE } from "./adaptive.js";
import type { WatchdogConfig } from "./types.js";

function expandHome(p: string): string {
  if (p.startsWith("~")) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function readString(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

function defaultStateFile(): string {
  return path.join(os.homedir(), ".paseo", "watchdog-state.json");
}

function ensureConfigFile(): void {
  const cfgPath = path.join(os.homedir(), ".paseo", "watchdog.config.json");
  if (fs.existsSync(cfgPath)) return;
  const example = {
    minimax: { apiBase: "https://api.minimaxi.com", subscriptionKeyEnv: "MINIMAX_SUBSCRIPTION_KEY" },
    paseo: { host: "127.0.0.1", port: 6767 },
    watchdog: {
      pollIntervalMs: 120000,
      pauseThresholdPct: 1,
      resumeThresholdPct: 20,
      stateFile: defaultStateFile(),
      logLevel: "info",
      notifyOnTransition: true,
      adaptive: {
        enabled: true,
        minIntervalMs: 30000,
        maxIntervalMs: 300000,
        curveExponent: 0.5,
        useDrainRate: true,
        safetyFactor: 0.33,
      },
    },
  };
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(example, null, 2));
  console.warn(`[config] Wrote sample config to ${cfgPath}`);
}

export function loadConfig(): WatchdogConfig {
  ensureConfigFile();

  const subscriptionKey = readString("MINIMAX_SUBSCRIPTION_KEY", "");
  if (!subscriptionKey) {
    throw new Error(
      "MINIMAX_SUBSCRIPTION_KEY is not set. Copy .env.example to .env and fill it in.",
    );
  }

  return {
    minimax: {
      apiBase: readString("MINIMAX_API_BASE", "https://api.minimaxi.com"),
      subscriptionKey,
    },
    paseo: {
      host: readString("PASEO_HOST", "127.0.0.1"),
      port: readNumber("PASEO_PORT", 6767),
    },
    watchdog: {
      pollIntervalMs: readNumber("WATCHDOG_POLL_INTERVAL_MS", 120_000),
      pauseThresholdPct: readNumber("WATCHDOG_PAUSE_THRESHOLD_PCT", 1),
      resumeThresholdPct: readNumber("WATCHDOG_RESUME_THRESHOLD_PCT", 20),
      stateFile: expandHome(readString("WATCHDOG_STATE_FILE", defaultStateFile())),
      logLevel: (readString("WATCHDOG_LOG_LEVEL", "info") as WatchdogConfig["watchdog"]["logLevel"]),
      notifyOnTransition: readBool("WATCHDOG_NOTIFY", true),
      adaptive: {
        enabled: readBool("WATCHDOG_ADAPTIVE_ENABLED", DEFAULT_ADAPTIVE.enabled),
        minIntervalMs: readNumber("WATCHDOG_ADAPTIVE_MIN_MS", DEFAULT_ADAPTIVE.minIntervalMs),
        maxIntervalMs: readNumber("WATCHDOG_ADAPTIVE_MAX_MS", DEFAULT_ADAPTIVE.maxIntervalMs),
        curveExponent: readNumber(
          "WATCHDOG_ADAPTIVE_CURVE_EXPONENT",
          DEFAULT_ADAPTIVE.curveExponent,
        ),
        useDrainRate: readBool(
          "WATCHDOG_ADAPTIVE_USE_DRAIN_RATE",
          DEFAULT_ADAPTIVE.useDrainRate,
        ),
        safetyFactor: readNumber(
          "WATCHDOG_ADAPTIVE_SAFETY_FACTOR",
          DEFAULT_ADAPTIVE.safetyFactor,
        ),
      },
    },
  };
}

export function buildPaseoWsUrl(host: string, port: number): string {
  return `ws://${host}:${port}/ws`;
}
