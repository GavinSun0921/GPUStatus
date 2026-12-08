#!/usr/bin/env node
/**
 * GPUStatus server entry point.
 *
 * One process does everything: polls the configured hosts over SSH, persists
 * samples and usage rollups to SQLite, and serves the JSON/SSE API plus the
 * built frontend. Nothing is installed on the monitored machines.
 *
 * Usage:
 *   node server/index.js [--config path/to/hosts.json] [--once] [--no-poll]
 */

import { createServer } from 'node:http';
import { watch, createReadStream, existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';

import { loadConfig, resolveHostLabel } from './config.js';
import { loadPrices, DEFAULT_PRICES_PATH } from './prices.js';
import { Auth, generateSecret, ACCESS_COOKIE } from './auth.js';
import { Db } from './db/index.js';
import { PEAK_WINDOW_MS } from './db/helpers.js';
import { Collector } from './collector.js';
import { PollScheduler, hostPollSettings } from './poll-scheduler.js';
import { State } from './state.js';
import { createApi } from './api.js';

// ----------------------------------------------------------------- CLI ------
function parseArgs(argv) {
  const args = { config: null, once: false, poll: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') args.config = argv[++i];
    else if (a === '--once') args.once = true;
    else if (a === '--no-poll') args.poll = false;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`GPUStatus

  --config <path>   config file (default config/hosts.json)
  --once            run a single poll cycle, print a summary, exit
  --no-poll         serve the API without polling (for frontend development)
  --help            this message
`);
  process.exit(0);
}

const log = (...parts) => {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${ts}]`, ...parts);
};

// ------------------------------------------------------------- startup ------
let config;
try {
  config = loadConfig(args.config);
} catch (err) {
  console.error(String(err.message ?? err));
  process.exit(1);
}

log(`config        ${config.configPath}`);
if (config.usingExample) {
  log('');
  log('  NOTE: config/hosts.json was not found, so the bundled EXAMPLE config is in use.');
  log('        It lists sample hosts (gpu01, gpu02) that do not exist here.');
  log('        Create your own:  cp config/hosts.example.json config/hosts.json');
  log('');
}
log(`hosts         ${config.hosts.map((h) => h.id).join(', ')}`);
log(`poll          default ${config.poll.intervalMs}ms per host (timeout ${config.poll.timeoutMs}ms)`);
log(`status        stale after ${config.poll.staleAfterMs}ms, down after ${config.poll.downAfterFailures} failures`);
log(`access        ${config.access.password || config.access.passwordSha256 ? 'password required' : 'open (no access password)'}`);
log(`admin         ${config.admin.password || config.admin.passwordSha256 ? 'password required' : 'disabled'}`);

let priceBook = loadPrices();
const db = new Db(config.db.path, {
  intervalMs: config.poll.intervalMs,
  priceRates: priceBook.rates,
});
db.registerHosts(config.hosts);
log(`database      ${db.filePath}`);

const collector = new Collector(config);
const state = new State(config);

// Standalone rate card, kept out of hosts.json so price edits never ride along
// with machine edits. New usage is priced when its rollup is written.
if (priceBook.usingExample) {
  log(`prices        using example rate card (copy ${priceBook.path} to config/prices.json)`);
} else if (priceBook.missing) {
  log(`prices        no config/prices.json -- newly recorded usage will be 未定价`);
} else {
  log(`prices        ${Object.keys(priceBook.rates).length} rates from ${priceBook.path}`);
}

// Session secret lives in the database so admin sessions survive a restart.
let sessionSecret = db.getMeta('session_secret');
if (!sessionSecret) {
  sessionSecret = generateSecret();
  db.setMeta('session_secret', sessionSecret);
}

/**
 * Everything the request handlers need, in one mutable object.
 *
 * A reload replaces `app.config` in place rather than rebuilding the process, so
 * open SSE streams and the poll schedule survive a configuration change.
 */
const app = {
  config,
  db,
  collector,
  state,
  auth: new Auth(config.admin, sessionSecret),
  /** Site-wide entry gate; disabled (open dashboard) unless `access` is configured. */
  accessAuth: new Auth(config.access, sessionSecret, ACCESS_COOKIE),
  reloadConfig: applyConfig,
  /** Current rate card; replaced wholesale on prices.json reload. */
  priceRates: priceBook.rates,
  priceMeta: priceBook.meta,
};
state.setPriceRates(priceBook.rates);

/** Adopt a freshly loaded configuration without restarting. */
function applyConfig(next) {
  const previousIds = new Set(app.config.hosts.map((h) => h.id));
  const nextIds = new Set(next.hosts.map((h) => h.id));
  const nextTargets = new Map(next.hosts.map((host) => [host.id, host.ssh]));
  for (const host of app.config.hosts) {
    if (nextTargets.get(host.id) !== host.ssh) {
      collector.resetHost(host.id);
      db.resetHost(host.id);
    }
  }

  app.config = next;
  collector.config = next;
  app.auth = new Auth(next.admin, sessionSecret);
  app.accessAuth = new Auth(next.access, sessionSecret, ACCESS_COOKIE);

  state.applyConfig(next);
  db.registerHosts(next.hosts);
  if (args.poll && !args.once && running) poller.configure(next);

  const added = [...nextIds].filter((id) => !previousIds.has(id));
  const removed = [...previousIds].filter((id) => !nextIds.has(id));
  log(
    `config reloaded: ${next.hosts.length} hosts` +
      (added.length ? `, added ${added.join(',')}` : '') +
      (removed.length ? `, removed ${removed.join(',')}` : '') +
      `, interval ${next.poll.intervalMs}ms`,
  );

  state.notify('config');
}

/**
 * Reload the rate card when it changes on disk.
 *
 * Same debounce and same "broken edit keeps the previous rates" rule as the
 * hosts watcher: a typo in prices.json must not blank the cost columns.
 */
function watchPrices() {
  const path = priceBook.missing ? DEFAULT_PRICES_PATH : priceBook.path;
  let timer = null;
  const reload = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        priceBook = loadPrices();
        app.priceRates = priceBook.rates;
        app.priceMeta = priceBook.meta;
        db.setPriceRates(priceBook.rates);
        state.setPriceRates(priceBook.rates);
        log(
          `prices reloaded: ${Object.keys(priceBook.rates).length} rates` +
            (priceBook.usingExample ? ' (example)' : ''),
        );
      } catch (err) {
        log(`prices reload FAILED (keeping the previous rates): ${err.message}`);
      }
    }, 400);
  };
  try {
    watch(path, reload);
    // The example file is the live source until prices.json appears; watch both
    // so copying the example over is enough without a restart.
    if (priceBook.usingExample || priceBook.missing) {
      watch(DEFAULT_PRICES_PATH, reload);
    }
    log(`watching      ${path} for rate changes`);
  } catch (err) {
    log(`could not watch ${path}: ${err.message}`);
  }
}

/**
 * Reload the config file when it changes on disk.
 *
 * Without this, editing `config/hosts.json` meant `sudo systemctl restart`
 * every time -- which is real friction for the two most common edits: adding a
 * machine and setting the admin password. The admin page already reloads on
 * save; this covers editing the file by hand.
 *
 * A broken edit must NOT take the dashboard down: the parse error is logged,
 * the previous configuration stays in force, and the next save is tried again.
 * Editors write in several steps (truncate, then write), so this is debounced.
 */
function watchConfig() {
  const path = app.config.configPath;
  let timer = null;
  try {
    watch(dirname(path), (_event, filename) => {
      if (filename != null && filename !== basename(path)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const next = loadConfig(path);
          applyConfig(next);
        } catch (err) {
          log(`config reload FAILED (keeping the previous config): ${err.message}`);
        }
      }, 400);
    });
    log(`watching      ${path} for changes`);
  } catch (err) {
    // Watching is a convenience; a failure here must not stop the service.
    log(`could not watch ${path}: ${err.message}`);
  }
}

// Status transitions are reported from exactly one place, so the event log
// cannot miss one whether it was caused by a poll result or by the simple
// passage of time (a stalled poller).
state.onTransition((transition, entry) => {
  try {
    db.recordEvent(transition.ts, transition.hostId, transition.kind, transition.message);
  } catch (err) {
    log(`ERROR recording event for ${transition.hostId}: ${err.message}`);
  }
  log(`${state.labelFor(entry.host.id)}: ${transition.kind} (${transition.from} -> ${transition.to}) - ${transition.message}`);
});

const MAX_EVENT_HISTORY = 500;

// -------------------------------------------------------------- pollers -----
let snapshotTimer = null;
let statusTimer = null;
let pruneTimer = null;
let running = true;
const onceController = new AbortController();

function acceptPoll(host, result, poll) {
  if (result.ok && result.sample) {
    try {
      const peakSlotTs = Number.isFinite(result.startedAt)
        ? Math.floor(result.startedAt / PEAK_WINDOW_MS) * PEAK_WINDOW_MS
        : null;
      const stored = db.recordSuccess(host.id, {
        ...result.sample,
        label: resolveHostLabel(host, result.sample.hostname, app.config.naming),
      }, { intervalMs: poll.intervalMs, peakSlotTs });
      if (!stored) return;
    } catch (err) {
      db.resetHost(host.id);
      log(`ERROR storing sample for ${host.id}: ${err.message}`);
      try {
        db.recordEvent(Date.now(), host.id, 'storage_error', String(err.message).slice(0, 300));
      } catch (eventError) {
        log(`ERROR recording storage error for ${host.id}: ${eventError.message}`);
      }
    }
  } else {
    const stage = result.probeStage ? `; probe stage: ${result.probeStage}` : '';
    const error = `${result.error ?? 'unknown error'}${stage}`;
    try {
      db.recordFailure(host.id, Date.now(), error);
    } catch (err) {
      log(`ERROR recording failure for ${host.id}: ${err.message}`);
    }
    log(`${host.id}: poll failed (${result.durationMs}ms) - ${error}`);
    result = { ...result, error };
  }
  state.applyResult(host.id, result);
  state.markPollCompleted();
}

function reportPollError(host, error) {
  log(`ERROR processing poll for ${host.id}: ${error.message}`);
}

const poller = new PollScheduler({
  collect: (host, options) => collector.collect(host, options),
  onResult(host, result, poll) {
    acceptPoll(host, result, poll);
    if (snapshotTimer !== null) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      state.notify('poll');
    }, 500);
  },
  onError: reportPollError,
});

async function pollOnce() {
  const started = Date.now();
  const { signal } = onceController;
  await Promise.all(app.config.hosts.map(async (host) => {
    const poll = hostPollSettings(app.config.poll, host);
    try {
      const result = await collector.collect(host, { timeoutMs: poll.timeoutMs, signal });
      if (!signal.aborted) acceptPoll(host, result, poll);
    } catch (err) {
      reportPollError(host, err);
    }
  }));
  return Date.now() - started;
}

function prune() {
  try {
    const removed = db.pruneRaw(app.config.db.rawRetentionHours);
    if (removed > 0) log(`pruned ${removed} raw rows older than ${app.config.db.rawRetentionHours}h`);
  } catch (err) {
    log(`ERROR pruning: ${err.message}`);
  }
}

// ----------------------------------------------------------------- HTTP -----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const webDist = config.server.webDist;
const api = createApi(app);

/**
 * Serve the built frontend. Any unknown non-API path falls back to index.html so
 * client-side routes work on refresh.
 */
function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }

  // Containment check: normalize away any `..` before joining, then verify the
  // result is still inside webDist. Without this, `/../../etc/passwd` escapes.
  const safePath = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  let filePath = join(webDist, safePath);
  if (!filePath.startsWith(webDist + sep) && filePath !== webDist) {
    res.writeHead(403).end('forbidden');
    return;
  }

  let isFile = false;
  try {
    isFile = statSync(filePath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    filePath = join(webDist, 'index.html');
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        'GPUStatus API is running, but the frontend has not been built.\n\n' +
          '  npm --prefix web install\n  npm run build\n\n' +
          `Expected: ${webDist}/index.html\n`,
      );
      return;
    }
  }

  const ext = extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
  };
  // Hashed asset filenames are safe to cache forever; index.html must not be.
  headers['Cache-Control'] =
    ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';

  res.writeHead(200, headers);
  createReadStream(filePath).pipe(res);
}

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    Promise.resolve(api(req, res, url))
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'not found' }));
        }
      })
      .catch((err) => {
        log(`ERROR handling ${url.pathname}: ${err.stack ?? err.message}`);
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'internal error' }));
        }
      });
    return;
  }

  serveStatic(req, res, url.pathname);
});

// ------------------------------------------------------------- shutdown -----
function shutdown(signal) {
  if (!running) return;
  running = false;
  log(`${signal} received, shutting down`);
  clearTimeout(snapshotTimer);
  clearInterval(statusTimer);
  clearInterval(pruneTimer);
  onceController.abort();
  if (args.once) return; // The one-shot path closes SQLite after its probes settle.
  const drained = poller.stop();

  server.close(async () => {
    await drained;
    try {
      db.close();
    } catch {
      /* already closed */
    }
    log('bye');
    process.exit(0);
  });

  // Don't hang forever on a keep-alive connection (SSE clients hold one open).
  setTimeout(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  }, 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log(`WARN unhandled rejection: ${err}`));

// ---------------------------------------------------------------- start -----
if (args.once) {
  // Smoke-test mode: one cycle, human-readable summary, no server.
  const elapsed = await pollOnce();
  const snapshot = state.buildSnapshot();
  for (const host of snapshot.hosts) {
    const gpus = host.gpus.map((g) => `${g.index}:${g.util ?? '-'}%`).join(' ');
    // Show the resolved display name, plus the config id when they differ.
    const name = host.label === host.id ? host.id : `${host.label} (${host.id})`;
    log(
      `${name.padEnd(20)} ${host.status.padEnd(7)} cpu=${host.cpu?.pct?.toFixed(1) ?? '-'}% ` +
        `mem=${host.mem?.pct?.toFixed(1) ?? '-'}% gpus=${host.gpus.length} [${gpus}] ` +
        `users=${host.users.map((u) => u.username).join(',') || '-'}`,
    );
    for (const u of host.users) {
      log(`    ${u.username}: ${u.gpu_count} GPU(s) [${u.gpus.join(',')}] ${u.mem_mib} MiB sm~${u.sm_pct_avg}%`);
    }
    if (host.warnings.length) log(`    warnings: ${host.warnings.join(', ')}`);
    if (host.last_error) log(`    last_error: ${host.last_error}`);
  }
  log(`cycle took ${elapsed}ms`);
  db.close();
  process.exit(0);
}

server.listen(config.server.port, config.server.bind, () => {
  log(`listening     http://${config.server.bind}:${config.server.port}`);
  log(`frontend      ${existsSync(join(webDist, 'index.html')) ? webDist : '(not built - API only)'}`);
  // After listen, so a watch failure cannot stop the service from starting.
  watchConfig();
  watchPrices();
});

if (args.poll) {
  poller.configure(app.config);
  // Recompute statuses on a timer so a wedged poller still turns hosts yellow.
  // Transitions are logged via state.onTransition(); the UI only needs a push
  // when the picture actually changed.
  statusTimer = setInterval(() => {
    if (state.refreshStatuses().length > 0) state.notify('status');
  }, 1000);
  pruneTimer = setInterval(prune, 10 * 60_000);
  prune();
} else {
  log('polling       disabled (--no-poll)');
}
