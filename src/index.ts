#!/usr/bin/env node
import { Command } from "commander";
import chalk from "chalk";
import { loadConfig } from "./config.js";
import { WatchdogLoop } from "./scheduler.js";
import { StateStore } from "./state.js";
import { PaseoController } from "./paseo.js";
import { MiniMaxClient } from "./minimax.js";
import type { PausedAgent } from "./types.js";

const program = new Command();
program
  .name("paseo-watchdog")
  .description(
    "Pauses Paseo agents when MiniMax Token Plan quota runs low; resumes them after the window resets.",
  )
  .version("0.1.0");

program
  .command("once")
  .description("Run a single probe tick (no loop). Useful for debugging.")
  .action(async () => {
    const cfg = loadConfig();
    const loop = new WatchdogLoop(cfg);
    try {
      const { state, decision } = await loop.tick();
      printStatus(state, decision.reason);
    } finally {
      try {
        await Promise.race([
          loop.shutdown(),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
      } catch {
        // ignore
      }
      process.exit(0);
    }
  });

program
  .command("start")
  .description("Run the watchdog loop until interrupted.")
  .action(async () => {
    const cfg = loadConfig();
    const loop = new WatchdogLoop(cfg);
    process.on("SIGINT", async () => {
      loop.notif.info("Received SIGINT, shutting down...");
      await loop.shutdown();
      process.exit(0);
    });
    process.on("SIGTERM", async () => {
      loop.notif.info("Received SIGTERM, shutting down...");
      await loop.shutdown();
      process.exit(0);
    });
    await loop.runForever();
  });

program
  .command("status")
  .description("Print the current persisted state.")
  .action(async () => {
    const cfg = loadConfig();
    const store = new StateStore(cfg.watchdog.stateFile);
    const state = await store.load();
    printStatus(state, state.lastTransitionReason);
  });

program
  .command("resume")
  .description("Force-resume all paused agents (ignores MiniMax quota).")
  .action(async () => {
    const cfg = loadConfig();
    const store = new StateStore(cfg.watchdog.stateFile);
    const state = await store.load();
    if (state.state !== "PAUSED" || state.pausedAgents.length === 0) {
      console.log(chalk.yellow("Nothing to resume. State:"), state.state);
      return;
    }
    const paseo = new PaseoController(cfg.paseo);
    try {
      await paseo.connect();
      for (const a of state.pausedAgents) {
        try {
          await paseo.resumeAgent(a.id, a.resumePrompt);
          console.log(chalk.green(`Resumed ${a.id} (${a.name ?? a.provider ?? "?"})`));
        } catch (err) {
          console.error(
            chalk.red(`Failed to resume ${a.id}: ${(err as Error).message}`),
          );
        }
      }
      await store.save({
        ...state,
        state: "NORMAL",
        pausedAgents: [],
        pausedAt: null,
        lastTransitionReason: "manual resume via CLI",
      });
    } finally {
      await paseo.close();
    }
  });

program
  .command("check")
  .description("Probe both MiniMax API and Paseo daemon once without changing any state.")
  .action(async () => {
    const cfg = loadConfig();
    const minimax = new MiniMaxClient(cfg.minimax);
    const paseo = new PaseoController(cfg.paseo);
    try {
      const remains = await minimax.fetchRemains();
      console.log(
        chalk.green("MiniMax OK →"),
        `source=${remains.source}`,
        `remains=${(remains.remainsPct * 100).toFixed(2)}%`,
        `resetAt=${remains.resetAt ?? "n/a"}`,
        remains.modelName ? `model=${remains.modelName}` : "",
      );
    } catch (err) {
      console.error(chalk.red("MiniMax FAIL →"), (err as Error).message);
    }
    try {
      await paseo.connect();
      const agents = await paseo.listRunningAgents();
      console.log(
        chalk.green("Paseo OK →"),
        `running=${agents.length}`,
        agents.map((a) => `${a.id}(${a.name ?? a.provider ?? "?"})`).join(", "),
      );
    } catch (err) {
      console.error(chalk.red("Paseo FAIL →"), (err as Error).message);
    } finally {
      try {
        await Promise.race([
          paseo.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
      } catch {
        // ignore
      }
      process.exit(0);
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(chalk.bgRed.white(" FATAL "), (err as Error).message);
  process.exit(1);
});

function printStatus(state: import("./types.js").PersistedState, reason: string | null): void {
  const color =
    state.state === "PAUSED" ? chalk.bgRed.whiteBright : chalk.bgGreen.black;
  console.log(color(` state: ${state.state} `));
  console.log(`  state file:        ${chalk.cyan(state.lastCheckAt ?? "n/a")}`);
  console.log(`  last check at:     ${chalk.cyan(state.lastCheckAt ?? "n/a")}`);
  console.log(`  last remains:      ${chalk.cyan(
    state.lastRemainsPct === null ? "n/a" : `${(state.lastRemainsPct * 100).toFixed(2)}%`,
  )}`);
  console.log(`  paused at:         ${chalk.cyan(state.pausedAt ?? "n/a")}`);
  console.log(`  reason:            ${chalk.cyan(reason ?? "n/a")}`);
  console.log(`  failures:          ${chalk.cyan(String(state.consecutiveFailures))}`);
  console.log(`  paused agents:     ${chalk.cyan(String(state.pausedAgents.length))}`);
  if (state.pausedAgents.length > 0) {
    for (const a of state.pausedAgents as PausedAgent[]) {
      console.log(
        `    • ${chalk.cyan(a.id)} ${chalk.gray(
          a.name ?? a.provider ?? "(no name)",
        )} ${chalk.gray(`@ ${a.pausedAt}`)}`,
      );
      const prompt = a.resumePrompt;
      const preview = prompt.length > 80 ? `${prompt.slice(0, 77)}...` : prompt;
      console.log(`      resume: ${chalk.gray(preview)}`);
    }
  }
}
