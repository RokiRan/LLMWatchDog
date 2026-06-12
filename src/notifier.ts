import chalk from "chalk";
import notifier from "node-notifier";
import path from "node:path";
import type { WatchdogConfig } from "./types.js";

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class Notifier {
  constructor(private readonly cfg: WatchdogConfig["watchdog"]) {}

  private enabled(level: Level): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.cfg.logLevel];
  }

  debug(msg: string, meta?: unknown): void {
    if (!this.enabled("debug")) return;
    console.debug(chalk.gray(`[debug] ${msg}`), meta ?? "");
  }

  info(msg: string, meta?: unknown): void {
    if (!this.enabled("info")) return;
    console.log(chalk.cyan(`[info] ${msg}`), meta ?? "");
  }

  warn(msg: string, meta?: unknown): void {
    if (!this.enabled("warn")) return;
    console.warn(chalk.yellow(`[warn] ${msg}`), meta ?? "");
  }

  error(msg: string, meta?: unknown): void {
    if (!this.enabled("error")) return;
    console.error(chalk.red(`[error] ${msg}`), meta ?? "");
  }

  transitionPaused(agentCount: number, remainsPct: number): void {
    const msg = `Pausing ${agentCount} Paseo agent(s) — MiniMax quota ${(remainsPct * 100).toFixed(2)}%`;
    console.log(chalk.bgRed.whiteBright(` ⏸  ${msg} `));
    this.toast("Paseo WatchDog", msg);
  }

  transitionResumed(agentCount: number, remainsPct: number): void {
    const msg = `Resuming ${agentCount} Paseo agent(s) — MiniMax quota ${(remainsPct * 100).toFixed(2)}%`;
    console.log(chalk.bgGreen.black(` ▶  ${msg} `));
    this.toast("Paseo WatchDog", msg);
  }

  private toast(title: string, body: string): void {
    if (!this.cfg.notifyOnTransition) return;
    try {
      notifier.notify({
        title,
        message: body,
        appID: "Paseo WatchDog",
        sound: false,
        wait: false,
        icon: path.join(process.cwd(), "icon.png"),
      });
    } catch (err) {
      this.debug(`Toast notification failed: ${(err as Error).message}`);
    }
  }
}
