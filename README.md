# Paseo WatchDog

A small Node.js daemon that pauses Paseo agents when your MiniMax Token
Plan quota runs low and resumes them after the 5-hour window resets.

Designed for the MiniMax **Token Plan** (formerly Coding Plan) which has
a rolling 5-hour usage window plus a weekly window. The watchdog polls
the MiniMax usage API every couple of minutes and, when the 5-hour
bucket gets close to exhaustion, cancels every running Paseo agent so
it does not burn the last percent. When the window resets, the saved
state and original prompts are replayed to bring the agents back to
exactly where they were.

## Features

- Polls `https://api.minimaxi.com/v1/token_plan/remains` every N minutes
- Picks the most-constrained `model_remains` bucket (general vs. video, etc.)
- Pauses only `status === "running"` agents (idle/closed agents are left alone)
- Cancels via the official `@getpaseo/client` SDK, so agent state is
  preserved and the original user prompt is captured for resume
- Replays the original prompt after the quota window resets
- Persists state to `~/.paseo/watchdog-state.json` (atomic write via
  `rename`) for crash-safe recovery
- Configurable thresholds and poll interval via `.env`
- Windows toast notification on every NORMAL <-> PAUSED transition
- Single-shot `once` mode for debugging without leaving a process behind
- Manual `resume` command that bypasses the quota check

## Architecture

```
                 every 2 min
   WatchDog (this repo)  --HTTP GET-->  MiniMax /v1/token_plan/remains
          |
          | (decision: NORMAL or PAUSED)
          |
          v
   Paseo daemon  <-- WebSocket -->  Paseo WS API
   ws://127.0.0.1:6767/ws           (via @getpaseo/client v0.1.94)
                                    - fetchAgents()
                                    - fetchAgentTimeline()
                                    - cancelAgent()
                                    - sendAgentMessage()
```

The watchdog is a single long-running process. On each tick it:

1. Reads the MiniMax quota.
2. Decides whether to transition state (pure function, see
   `src/state.ts`).
3. If transitioning NORMAL -> PAUSED, lists all running agents,
   captures the last user prompt from each one's timeline (this is
   the prompt that will be replayed on resume), and calls
   `cancelAgent()` on each.
4. If transitioning PAUSED -> NORMAL, replays the captured prompts
   via `sendAgentMessage()` and clears the snapshot.
5. Persists the new state to disk regardless of whether a transition
   happened.

State machine:

```
              remains <= pauseThreshold
   NORMAL  ----------------------->  PAUSED
     ^                                  |
     |   remains >= resumeThreshold    |
     '----------------------------------'
```

## Prerequisites

- Node.js >= 20 (uses global `WebSocket`, native `fetch`, and ESM)
- Paseo >= 0.1.94 with the desktop app running (or `paseo` CLI daemon
  listening on `127.0.0.1:6767`)
- A MiniMax **Subscription Key** from
  `https://platform.minimax.io/user-center/payment/token-plan` -- this
  is NOT the same as your pay-as-you-go API key

## Installation

```bash
cd D:\yxh\AI\WatchDog
npm install
npm run build           # compiles src/*.ts -> dist/*.js
```

If you ever change TypeScript sources, rebuild with `npm run build`.
For development you can also use `npm run dev` (tsx watch mode) or
`npm run typecheck` for a no-emit check.

## Configuration

Copy `.env.example` to `.env` and fill in your values:

```ini
# MiniMax Subscription Key (Token Plan, NOT pay-as-you-go API key)
MINIMAX_SUBSCRIPTION_KEY=sk-cp-...

# Paseo daemon address (direct WebSocket, no auth)
PASEO_HOST=127.0.0.1
PASEO_PORT=6767

# WatchDog tunables
WATCHDOG_POLL_INTERVAL_MS=120000      # 2 min (fallback when adaptive is off)
WATCHDOG_PAUSE_THRESHOLD_PCT=9        # pause when remains <= 9%
WATCHDOG_RESUME_THRESHOLD_PCT=20      # resume when remains >= 20%
WATCHDOG_LOG_LEVEL=info               # debug | info | warn | error

# Adaptive polling (default: on; see "Adaptive polling" section below)
WATCHDOG_ADAPTIVE_ENABLED=true
WATCHDOG_ADAPTIVE_MIN_MS=30000        # floor: 30s
WATCHDOG_ADAPTIVE_MAX_MS=300000       # ceiling: 5 min
WATCHDOG_ADAPTIVE_CURVE_EXPONENT=0.5
WATCHDOG_ADAPTIVE_USE_DRAIN_RATE=true
WATCHDOG_ADAPTIVE_SAFETY_FACTOR=0.33
```

`WATCHDOG_STATE_FILE` is optional; it defaults to
`~/.paseo/watchdog-state.json`. On first run, a sample
`watchdog.config.json` is also written into `~/.paseo/` (it is
informational and is NOT used for runtime configuration -- all knobs
come from env vars).

### Why these defaults?

- `PAUSE=9%` is a buffer. The Token Plan console shows the usage bar;
  if you wait until `0%` you have already burned the last 1% on a
  half-completed request, which may or may not count. Pausing at 9%
  leaves a comfortable cushion.
- `RESUME=20%` ensures the new window has enough headroom that a
  freshly resumed agent does not immediately trigger another pause on
  the next tick.
- `ADAPTIVE_MIN_MS=30000` is the poll floor. At 2 calls/minute the
  MiniMax API is essentially free, and 30 seconds is much shorter
  than the typical drain window (the 5h window is 18000x that long),
  so we never miss a meaningful transition.
- `ADAPTIVE_MAX_MS=300000` is the ceiling. With the curve default
  (`p = 0.5`) and a 100% quota, the watchdog will poll every 5
  minutes, which is plenty responsive for catching new agent
  activity.

## Usage

All commands are run from the project root with `node dist/index.js`
(or use the wrapper script if you wire one up):

### Long-running daemon

```bash
node dist/index.js start
```

Polls MiniMax every `WATCHDOG_POLL_INTERVAL_MS` and reacts to
transitions. Ctrl-C stops the loop gracefully.

### One-shot tick (debug)

```bash
node dist/index.js once
```

Runs a single probe, prints the decision, and exits. Useful when
tweaking thresholds or verifying the API key.

### Show current state

```bash
node dist/index.js status
```

Prints the persisted state including the last known quota, the last
transition reason, and the snapshot of paused agents (id, name,
provider, original prompt).

### Force resume (bypasses quota)

```bash
node dist/index.js resume
```

Sends the captured prompt back to every agent that was paused by a
previous NORMAL -> PAUSED transition and clears the snapshot. Does
NOT consult the MiniMax quota. Use this if you want to start work
right now regardless of where the rolling window is.

### Connectivity probe

```bash
node dist/index.js check
```

Hits MiniMax and Paseo once and prints what it sees, without writing
any state. Use this to verify the Subscription Key and the daemon
address are correct.

## How pause / resume works under the hood

When the watchdog decides to pause:

1. It calls `fetchAgents({ page: { limit: 200 } })` on the Paseo
   daemon and filters to `status === "running"`.
2. For each running agent it calls `fetchAgentTimeline(id, {
   direction: "tail", limit: 50 })` and walks the entries until it
   finds the most recent `item.type === "user_message"`. That text
   is what will be replayed later.
3. It calls `cancelAgent(id)` on each running agent. The Paseo
   daemon aborts the current turn but keeps the agent session alive,
   so all conversation history and tool state are preserved on the
   daemon side.
4. The captured list of (id, name, provider, resumePrompt, pausedAt)
   is written to `~/.paseo/watchdog-state.json` with the state set
   to `PAUSED`.

When the watchdog decides to resume (next tick, after the quota
window has refilled):

1. It reads the snapshot from disk.
2. For each paused agent it calls `sendAgentMessage(id, prompt)`
   with the captured prompt. The daemon resumes the agent and the
   model picks up where it left off because the conversation history
   was preserved.
3. The snapshot is cleared and the state is set back to `NORMAL`.

## Adaptive polling

The poll interval is NOT fixed. After every tick the watchdog
recomputes how long to wait before the next tick based on the
current MiniMax remaining quota and the recent drain rate. The
defaults give a smooth curve from a relaxed 5 minutes (quota full)
down to a 30-second floor (quota exhausted or drain rate spiked).

### The math

Two stages, evaluated in order:

1. **Outer envelope** -- a continuous curve from the current
   remaining fraction `r` in `[0, 1]` to a poll interval in
   `[minIntervalMs, maxIntervalMs]`:

   ```
   envelope = min + (max - min) * pow(r, p)
   ```

   With `p = 0.5` (sqrt, the default) the curve is biased toward
   the floor as `r` approaches 0, so we react fast near the
   threshold without thrashing when plenty of quota is available.

2. **Inner refinement** -- an exponential moving average
   (`alpha = 0.3`) of the recent drain rate in fraction per second.
   If we are draining (EMA < 0) AND we are still above the pause
   threshold, predict how many seconds remain before we hit it and
   poll at `safetyFactor` of that:

   ```
   secondsToPause = (r - pauseLine) / -ema
   predictedMs     = secondsToPause * 1000 * safetyFactor
   final           = clamp(predictedMs, minIntervalMs, envelope)
   ```

   The envelope is the upper bound -- we never wait longer than the
   curve says, but we may wait less if the drain is fast.

### Decision table (default config)

| Scenario | Source | Interval |
|---|---|---|
| First tick, no history | curve | 300s (curve at 100%) |
| remains 100%, no drain | curve | 300s |
| remains 50%, no drain | curve | 221s |
| remains 50%, drain 0.01%/s | drain | ~358s (but capped at envelope 221s) |
| remains 10%, drain 0.05%/s | drain | 95s |
| remains 10%, drain 0.5%/s | drain | 30s (floor) |
| remains 9% (= pause line) | below-threshold | 30s |
| state = PAUSED | paused | 30s (always fast while waiting for window reset) |
| NORMAL after a reset | curve | 300s (EMA reset on every state transition) |

The floor of **30 seconds** is enforced in three places (curve
floor, PAUSED hard-code, drain-rate `clamp`), so the worst-case API
load is 2 calls per minute even in the most aggressive scenario.

### Tuning

- `WATCHDOG_ADAPTIVE_CURVE_EXPONENT` (default `0.5`): set higher
  (e.g. `1.0`) to slow the response to drops, set lower (e.g. `0.25`)
  to react even faster when nearing the threshold.
- `WATCHDOG_ADAPTIVE_SAFETY_FACTOR` (default `0.33`): smaller values
  poll more often relative to the predicted time-to-threshold. With
  drain rate, the formula is `predicted = secondsToPause * 1000 *
  safetyFactor`, so 0.33 means "poll at one third of the time we
  predict we have left".
- `WATCHDOG_ADAPTIVE_USE_DRAIN_RATE=false` falls back to a pure
  curve -- useful if your drain pattern is spiky and the EMA
  misleads you.
- `WATCHDOG_ADAPTIVE_ENABLED=false` uses the legacy fixed
  `WATCHDOG_POLL_INTERVAL_MS` for every tick.

### Debug logging

Set `WATCHDOG_LOG_LEVEL=debug` to see one line per tick like:

```
[debug] next tick in 95.0s source=drain reason=drain=-0.0500%/s pred=28788ms env=115000ms drainEma=-0.0500%/s envelope=115.0s
[debug] state transition NORMAL -> PAUSED: drain estimator reset
[debug] next tick in 30.0s source=paused reason=state=PAUSED fast poll ...
```

`source` is which branch of the decision tree won
(`curve` / `drain` / `below-threshold` / `paused` / `fixed`),
`envelope` is what the curve alone would have said, and `pred` is
what the drain-rate model predicted.

## State file format

`~/.paseo/watchdog-state.json` is a small JSON document:

```json
{
  "version": 1,
  "state": "NORMAL",
  "pausedAt": null,
  "pausedAgents": [],
  "lastCheckAt": "2026-06-12T16:10:08.837Z",
  "lastRemainsPct": 0.97,
  "lastTransitionReason": "remains=97.00% >= 20%",
  "consecutiveFailures": 0
}
```

The watchdog writes the file atomically (`write tmp -> rename`) so
the file is never partially written. If you delete it, the next
tick will start fresh from a NORMAL state.

## API endpoint notes

The official MiniMax docs list the Token Plan usage endpoint as
`https://www.minimax.io/v1/token_plan/remains`, but at the time of
writing the live API is reachable only on
`https://api.minimaxi.com/v1/token_plan/remains`. The response uses
a `base_resp` envelope and a `model_remains[]` array; the watchdog
picks the bucket with the lowest `current_interval_remaining_percent`
(the most-constrained model) and treats that as the effective quota.

Example response:

```json
{
  "base_resp": { "status_code": 0, "status_msg": "success" },
  "model_remains": [
    {
      "model_name": "general",
      "current_interval_remaining_percent": 17,
      "current_weekly_remaining_percent": 100,
      "end_time": 1781280000000,
      "remains_time": 2202782,
      "current_interval_status": 1,
      "current_weekly_status": 3
    },
    {
      "model_name": "video",
      "current_interval_remaining_percent": 100,
      "current_weekly_remaining_percent": 95
    }
  ]
}
```

If the response shape ever changes again, edit
`parseRemains()` in `src/minimax.ts` -- it is the only place that
touches the JSON.

## Paseo daemon connectivity

The Paseo desktop app runs a daemon that listens on
`ws://127.0.0.1:6767/ws`. Older Paseo CLI versions (< 0.1.94) do not
expose this as a stable endpoint; if `paseo ls` returns
`ECONNREFUSED ::1:6767`, the daemon is still there but the older CLI
is using the wrong address (IPv6 `::1` instead of IPv4 `127.0.0.1`).
The `@getpaseo/client@0.1.94` used by this project connects to
`127.0.0.1` directly, which works.

The CLI command `paseo daemon status` should report a running daemon
on the same port. If you run Paseo on a different host or port, set
`PASEO_HOST` and `PASEO_PORT` in `.env`.

## Troubleshooting

### `MINIMAX_SUBSCRIPTION_KEY is not set`

You forgot to copy `.env.example` to `.env` and fill it in. The
Subscription Key is NOT the same as your pay-as-you-go API key; get
it from
`https://platform.minimax.io/user-center/payment/token-plan`.

### `MiniMax API error: code=2049 status_msg=invalid api key`

The key you pasted is being rejected. Confirm it starts with
`sk-cp-` and is the Token Plan key, not the pay-as-you-go key.

### `Paseo daemon connect timeout (ws://127.0.0.1:6767/ws)`

The Paseo desktop app is not running, or it is on a non-default
port. Open the desktop app and confirm
`paseo daemon status` shows the daemon as running.

### `Unable to parse MiniMax response`

The API shape changed. Look at the raw response printed in the log
and add a new candidate field to `parseRemains()` in
`src/minimax.ts`.

### Tick keeps logging `failures: N` without recovering

Either MiniMax is unreachable (network issue, expired key) or the
Paseo daemon keeps dying. The watchdog intentionally does not
auto-recover: it keeps trying on the normal interval, and as soon as
either side is reachable again the next tick succeeds and
`consecutiveFailures` resets to 0.

## Development

```bash
npm run dev          # tsx watch mode
npm run typecheck    # tsc --noEmit
npm run build        # tsc -> dist/
```

Project layout:

```
src/
  types.ts        shared TypeScript types
  config.ts       env loading + Paseo WS URL builder
  adaptive.ts     adaptive polling: DrainRateEstimator + curve/drain
                  decision function
  minimax.ts      MiniMax API client + response parser
  paseo.ts        Paseo daemon client (cancel / send / list)
  state.ts        pure transition function + JSON state store
  notifier.ts     console + Windows toast
  scheduler.ts    main loop with backoff on transient errors
  index.ts        commander CLI (start/once/status/resume/check)
```

## Security

- The MiniMax Subscription Key is sensitive -- treat it like a
  password. `.env` is git-ignored; do not commit it.
- The Paseo daemon on `127.0.0.1:6767` has no authentication by
  default. If you run the watchdog on a different host than the
  daemon, expose the daemon through a reverse proxy with
  authentication or a tunnel (Tailscale, Cloudflare Tunnel, etc.).
- The watchdog never sends the Subscription Key to Paseo and never
  sends anything from Paseo to MiniMax.

## License

MIT
