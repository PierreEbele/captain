// Central configuration, shared by every layer.
//
// Every value is environment-overridable so a run can be reproduced from the
// JSONL log plus the env it was launched with.
//
// Limits:
//   - the values are read once at import time; withConfig() is the only way
//     to vary them, and a copy is read-only for the caller
//   - what the web panel can change is in core/settings.ts, not here
//   - nothing here is a secret; a key belongs in the environment of the
//     module that uses it, never in a record

import path from 'node:path';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error('invalid number for ' + name + ': ' + raw);
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export const config = {
  threshold: num('CAPTAIN_THRESHOLD', 0.5),
  // The share of a tile a boxes region has to cover before the tile is
  // clicked, and how far a region is grown first, as a share of a tile.
  // Measured on hand-labelled 4x4 crops: the model draws a region around the
  // core of an object, so an unpadded region misses the tiles at its edges.
  // Padding 0.1 with a 0.05 minimum gave precision 0.95 and recall 0.90,
  // against 1.00 and 0.76 unpadded at 0.10; padding 0.45 dropped precision to
  // 0.39.
  minOverlap: num('CAPTAIN_MIN_OVERLAP', 0.05),
  boxPad: num('CAPTAIN_BOX_PAD', 0.1),
  maxRounds: num('CAPTAIN_MAX_ROUNDS', 8),
  maxDynamicPasses: num('CAPTAIN_MAX_DYNAMIC_PASSES', 6),
  // How many times a dynamic round may press the button while the widget keeps
  // asking for the new images. Each press that is answered with "also check
  // the new images" stays in the same round instead of costing a new one.
  maxDynamicPresses: num('CAPTAIN_MAX_DYNAMIC_PRESSES', 3),
  outDir: process.env.CAPTAIN_OUT_DIR ?? './out',
  // What the web panel changes: sign-in, services, proxy and API keys.
  settingsFile: process.env.CAPTAIN_SETTINGS_FILE || path.join(process.env.CAPTAIN_OUT_DIR ?? './out', 'panel.json'),
  headless: bool('CAPTAIN_HEADLESS', false),
  viewport: { width: num('CAPTAIN_VIEWPORT_W', 1280), height: num('CAPTAIN_VIEWPORT_H', 800) },
  // Decision model: https://openrouter.ai (Decisions API v1, model ids like
  // liquid/d1.2), https://api.liquid.ai (Liquid's own API, d1.3-ultra), or
  // model/server.py for open weights (http://127.0.0.1:8765, CAPTAIN_MODEL=d1-2B).
  modelUrl: process.env.CAPTAIN_MODEL_URL ?? 'https://api.liquid.ai',
  // Pinned: the model id is a literal, never an alias like d1:latest.
  modelId: process.env.CAPTAIN_MODEL ?? 'd1.2',
  // Per attempt. A healthy call answers in 0.3-3 s; a sick one hangs to a 504
  // at ~21 s or a 500 at ~10 s (measured 2026-12-10), so a short cut-off plus
  // the retry beats waiting: worst call 35 s -> 6 s, mean 6.2 s -> 1.5 s.
  modelTimeoutMs: num('CAPTAIN_MODEL_TIMEOUT_MS', 5_000),
  // Total attempts per call (1 attempt + 2 retries).
  modelRetryAttempts: num('CAPTAIN_MODEL_RETRY_ATTEMPTS', 3),
  modelBandLow: num('CAPTAIN_MODEL_BAND_LOW', 0.35),
  modelBandHigh: num('CAPTAIN_MODEL_BAND_HIGH', 0.65),
  // Reload instead of clicking when any tile is still inside the band after the re-ask.
  reloadUncertain: bool('CAPTAIN_RELOAD_UNCERTAIN', true),
  // Reload a 4x4 multicaptcha instead of answering it (0/6 accepted, 2026-12-09).
  reloadMulticaptcha: bool('CAPTAIN_RELOAD_MULTICAPTCHA', true),
  modelMethod: (process.env.CAPTAIN_METHOD ?? 'positional') as SolverMethod,
  // The method used for a 4x4 "squares" round when the caller names none. The
  // variant asks for every square holding part of an object, which is what a
  // region plus overlap answers and what sixteen per-tile questions cannot:
  // a fragment of an object reads as "no object" on its own.
  method4x4: (process.env.CAPTAIN_METHOD_4X4 ?? 'boxes') as SolverMethod,
  // Band re-asks of one grid, in flight at once. A 4x4 can put most of its
  // tiles in the band; at 16 they all go in one batch instead of several.
  modelPerTileConcurrency: num('CAPTAIN_PER_TILE_CONCURRENCY', 16),
  // Where the self-signed certificate for the target host is written.
  widgetCertDir: process.env.CAPTAIN_WIDGET_CERT_DIR ?? './out/certs',
  // A real page to solve on, instead of the captain widget page served under the
  // target host. Empty keeps the widget page.
  solveUrl: process.env.CAPTAIN_SOLVE_URL ?? '',
  // Where the per-run grid crops and corpus of an API solve go, one
  // <timestamp>-<random> folder per run. Empty writes none.
  solveScreenshotsDir: process.env.CAPTAIN_SCREENSHOTS_DIR ?? '',
  // Where the per-run JSONL records of the solve CLI go.
  // When set, every browser session writes a Playwright trace and a video here.
  recordDir: process.env.CAPTAIN_RECORD_DIR ?? '',
  solveOutDir: process.env.CAPTAIN_SOLVE_OUT_DIR ?? './out/solve',
  // Where the per-run JSONL records of the verify CLI go.
  replayOutDir: process.env.CAPTAIN_REPLAY_OUT_DIR ?? './out/replay',
  // Total budget for one replay.
  replayTimeoutMs: num('CAPTAIN_REPLAY_TIMEOUT_MS', 60000),
  // Extra browser flags, space separated.
  browserArgs: (process.env.CAPTAIN_BROWSER_ARGS ?? '').split(/\s+/).filter(Boolean),
  // Pre-click overshoot: the cursor first darts to a point up to ±half this
  // many pixels off-target, then settles. 0 makes one straight move per click.
  overshootX: num('CAPTAIN_OVERSHOOT_X', 80),
  overshootY: num('CAPTAIN_OVERSHOOT_Y', 40),
  // Scales every humanisation and wait delay in the solve path. 1 is the
  // original measured window; 0.5 roughly halves it. Tuned down by watching
  // runs on 2026-12-09: one 3x3 solve at 0.05 took 30 s end to end, most of it
  // network through the proxy, not these delays. Model calls and frame reads are
  // never scaled, and the mouse travel keeps its steps at any pace.
  pace: num('CAPTAIN_PACE', 0.05),
  // The budget for the widget page to load and show the reCAPTCHA iframe, per
  // attempt. A dead residential exit otherwise holds a run for 45 s.
  widgetTimeoutMs: num('CAPTAIN_WIDGET_TIMEOUT_MS', 15_000),
  // How many more times a widget that never loaded is retried, each on the
  // next proxy port (see proxyAttempts in core/proxy.ts).
  widgetRetries: num('CAPTAIN_WIDGET_RETRIES', 2),
  // Ceilings for the two polls that replaced fixed sleeps: the wait after a
  // button press, and the wait for the widget to replace clicked tiles and
  // stop changing. The replacement can take a few seconds, so the cap is
  // generous: the poll exits as soon as the grid is ready.
  verifyWaitMs: num('CAPTAIN_VERIFY_WAIT_MS', 2500),
  settleMs: num('CAPTAIN_SETTLE_MS', 4000),
  // HTTP API (src/apps/api.ts).
  apiHost: process.env.CAPTAIN_API_HOST ?? '127.0.0.1',
  apiPort: num('CAPTAIN_API_PORT', 8787),
  // Set by the `captain` command: the host address and port that Docker publishes the API on.
  // Inside the container the API itself has to listen on every address.
  publishedHost: process.env.CAPTAIN_PUBLISHED_HOST ?? '',
  publishedPort: num('CAPTAIN_PUBLISHED_PORT', 0),
  // Bearer token. Required whenever apiHost is not a loopback address.
  apiToken: process.env.CAPTAIN_API_TOKEN ?? '',
  // Lets a caller aim a token check at a private address, such as a site of your own.
  allowPrivateTargets: bool('CAPTAIN_ALLOW_PRIVATE_TARGETS', false),
  // How long a terminal task and its run record are kept before they are gone.
  taskRetentionMs: num('CAPTAIN_TASK_RETENTION_MS', 600_000),
  // How long a queued task may wait for the browser before it fails.
  queueTimeoutMs: num('CAPTAIN_QUEUE_TIMEOUT_MS', 300_000),
  // How many browserless services may run at once.
  analyzeConcurrency: num('CAPTAIN_ANALYZE_CONCURRENCY', 2),
  // How many browser services (solves) may run at once. Each one is a full
  // browser, so size it to the machine.
  browserConcurrency: num('CAPTAIN_BROWSER_CONCURRENCY', 1)
};

export type Config = typeof config;

/** A copy of the config with some values replaced. */
export function withConfig(overrides: Partial<Config>): Config {
  return { ...config, ...overrides };
}

export type SolverMethod = 'positional' | 'perTile' | 'ensemble' | 'boxes';
export type GridSize = '3x3' | '4x4';
