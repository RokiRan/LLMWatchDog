import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildPaseoWsUrl } from "./config.js";
import type {
  LifecycleStatus,
  PaseoAgentSummary,
  PausedAgent,
  WatchdogConfig,
} from "./types.js";

const CONNECT_TIMEOUT_MS = 10_000;
const LIST_PAGE_LIMIT = 200;

interface RawAgentEntry {
  agent: {
    id: string;
    provider?: string | null;
    cwd?: string;
    status?: LifecycleStatus;
    title?: string | null;
    archivedAt?: string | null;
    worktreeBranch?: string | null;
    lastUserMessageAt?: string | null;
  };
  project?: {
    projectKey?: string | null;
  } | null;
}

function makeClientId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `paseo-watchdog-${rand}`;
}

function toSummary(e: RawAgentEntry): PaseoAgentSummary {
  const a = e.agent;
  return {
    id: a.id,
    name: a.title ?? null,
    title: a.title ?? null,
    provider: a.provider ?? null,
    cwd: a.cwd ?? null,
    lifecycleStatus: (a.status as LifecycleStatus) ?? "idle",
    worktreeBranch: a.worktreeBranch ?? null,
    lastUserPrompt: null,
  };
}

export class PaseoController {
  private client: DaemonClient | null = null;
  private readonly url: string;
  private connected = false;

  constructor(cfg: WatchdogConfig["paseo"]) {
    this.url = buildPaseoWsUrl(cfg.host, cfg.port);
  }

  private ensureClient(): DaemonClient {
    if (this.client) return this.client;
    this.client = new DaemonClient({
      url: this.url,
      clientId: makeClientId(),
      clientType: "cli",
    });
    return this.client;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const client = this.ensureClient();
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Paseo daemon connect timeout (${this.url})`)),
          CONNECT_TIMEOUT_MS,
        ),
      ),
    ]);
    this.connected = true;
  }

  async close(): Promise<void> {
    if (this.client && this.connected) {
      try {
        await Promise.race([
          this.client.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      } catch {
        // best-effort
      }
    }
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getUrl(): string {
    return this.url;
  }

  async listAgents(opts: { statuses?: LifecycleStatus[] } = {}): Promise<PaseoAgentSummary[]> {
    await this.connect();
    const payload = await this.client!.fetchAgents({ page: { limit: LIST_PAGE_LIMIT } });
    const wanted = opts.statuses;
    const entries = (payload.entries ?? []) as unknown as RawAgentEntry[];
    return entries
      .filter((e) => !e.agent.archivedAt)
      .filter((e) => (wanted ? wanted.includes(e.agent.status as LifecycleStatus) : true))
      .map(toSummary);
  }

  async listRunningAgents(): Promise<PaseoAgentSummary[]> {
    return this.listAgents({ statuses: ["running"] });
  }

  async getLastUserPrompt(agentId: string): Promise<string | null> {
    await this.connect();
    try {
      const timeline = await this.client!.fetchAgentTimeline(agentId, {
        limit: 50,
        direction: "tail",
      });
      const entries = (timeline.entries ?? []) as Array<{
        item?: { type?: string; text?: string };
      }>;
      for (const entry of entries) {
        const item = entry.item;
        if (item?.type === "user_message" && typeof item.text === "string") {
          return item.text;
        }
      }
    } catch (err) {
      console.warn(
        `[paseo] failed to fetch timeline for ${agentId}: ${(err as Error).message}`,
      );
    }
    return null;
  }

  async cancelAgent(agentId: string): Promise<void> {
    await this.connect();
    await this.client!.cancelAgent(agentId);
  }

  async resumeAgent(agentId: string, prompt: string): Promise<void> {
    await this.connect();
    await this.client!.sendAgentMessage(agentId, prompt);
  }

  async fetchAgent(agentId: string): Promise<PaseoAgentSummary | null> {
    await this.connect();
    const result = await this.client!.fetchAgent(agentId);
    if (!result) return null;
    return toSummary({ agent: result.agent as RawAgentEntry["agent"] });
  }
}

export async function snapshotPausedAgents(
  ctrl: PaseoController,
  agents: PaseoAgentSummary[],
): Promise<PausedAgent[]> {
  const snapshots: PausedAgent[] = [];
  for (const a of agents) {
    const lastPrompt = (await ctrl.getLastUserPrompt(a.id)) ?? "";
    snapshots.push({
      id: a.id,
      name: a.name ?? a.title ?? null,
      provider: a.provider ?? null,
      resumePrompt:
        lastPrompt && lastPrompt.trim().length > 0 ? lastPrompt : "continue",
      pausedAt: new Date().toISOString(),
      cwd: a.cwd ?? null,
      worktreeBranch: a.worktreeBranch ?? null,
    });
  }
  return snapshots;
}
