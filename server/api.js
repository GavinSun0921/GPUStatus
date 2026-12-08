import { createHash } from 'node:crypto';
/**
 * HTTP API.
 *
 * The frontend and backend are separate: everything the UI needs is exposed as
 * JSON over `/api/*`, and live updates arrive as Server-Sent Events. Point a
 * different static host at this API and nothing here needs to change (CORS is
 * open for the read-only endpoints, because those are unauthenticated and
 * intranet-facing by design).
 *
 * Everything under `/api/admin/*` except login/session requires a valid session
 * cookie -- see auth.js. When an `access` password is configured, every other
 * `/api/*` endpoint (including the SSE stream) likewise requires the site
 * cookie; only `/api/access/*` is reachable without it.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { loadConfig, serializeConfig } from './config.js';
import { priceOfGpuName } from './prices.js';
import { SESSION_COOKIE, ACCESS_COOKIE, parseCookies } from './auth.js';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Parse a time parameter. Accepts epoch milliseconds, an ISO-8601 date, or a
 * relative offset such as `-30m`, `-24h`, `-7d`, `-1y`. Returns null if the
 * value cannot be understood, so callers can fall back to a default.
 */
export function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const str = String(value).trim();

  if (/^-?\d+$/.test(str)) {
    const n = Number(str);
    // Heuristic: 10-digit values are seconds, 13-digit are milliseconds.
    return str.replace('-', '').length <= 10 ? n * 1000 : n;
  }

  const rel = /^-(\d+)([smhdwy])$/.exec(str);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = { s: 1000, m: 60_000, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS, y: 365 * DAY_MS }[rel[2]];
    return Date.now() - amount * unit;
  }

  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? null : parsed;
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  });
  res.end(payload);
}

/** Read and parse a JSON request body, refusing anything oversized. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/** Resolve a {from,to} window from query params, with period-preserving defaults. */
function resolveWindow(query, defaultSpanMs = DAY_MS) {
  const now = Date.now();
  let to = parseTime(query.get('to'));
  let from = parseTime(query.get('from'));
  if (to === null) to = now;
  if (from === null) from = to - defaultSpanMs;
  if (from > to) [from, to] = [to, from];
  return { from, to };
}

/**
 * Server-Sent Events stream of full snapshots.
 *
 * SSE rather than WebSocket: updates are one-directional, it reconnects
 * automatically, it is plain HTTP (so nginx/SSH tunnels need no upgrade
 * configuration), and it costs nothing to implement without a dependency.
 */
function handleStream(req, res, state) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Disable proxy buffering, otherwise events arrive in bursts.
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });

  const send = (snapshot, reason) => {
    res.write(`event: snapshot\ndata: ${JSON.stringify({ reason, ...snapshot })}\n\n`);
  };

  send(state.buildSnapshot(), 'initial');
  const unsubscribe = state.subscribe(send);

  // Comment frames keep intermediaries from closing an idle connection.
  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 15_000);

  const close = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on('close', close);
  req.on('error', close);
}

/**
 * The editable view of the configuration. The password is never returned --
 * only whether one is set.
 *
 * Every field the admin page reads MUST be listed here. Omitting one is not a
 * cosmetic problem: the page dereferences them directly, so a missing key threw
 * `Cannot read properties of undefined` and blanked the whole view *after* a
 * successful login. `npm test` now asserts this shape against the UI's needs.
 *
 * Exported for that test.
 */
/**
 * Fingerprint of the config FILE as it is on disk right now.
 *
 * The admin page PUTs the whole document back. Without this, a page loaded
 * before someone else edited the file would save its stale copy over the newer
 * one -- which really happened: a 15-machine config was silently replaced by
 * the 6-machine version the open page still held. The backup file kept the
 * newer copy, but only by luck.
 */
export function configRevision(config) {
  try {
    return createHash('sha256').update(readFileSync(config.configPath, 'utf8')).digest('hex').slice(0, 16);
  } catch {
    // No file yet (first run): the empty revision is honest and still stable.
    return '';
  }
}

export function publicAdminConfig(config) {
  return {
    revision: configRevision(config),
    site: config.site ?? '',
    announcement: config.announcement ?? { level: 'info', title: '', body: '' },
    poll: {
      interval_ms: config.poll.intervalMs,
      timeout_ms: config.poll.timeoutMs,
      stale_after_ms: config.poll.staleAfterMs,
      down_after_failures: config.poll.downAfterFailures,
    },
    naming: {
      strip_domain: config.naming.stripDomain,
      capitalize: config.naming.capitalize,
    },
    admin: {
      has_password: Boolean(config.admin.password || config.admin.passwordSha256),
      using_sha256: Boolean(config.admin.passwordSha256),
      session_hours: config.admin.sessionHours,
    },
    hosts: config.hosts.map((h) => ({
      id: h.id,
      label: h.label ?? '',
      ssh: h.ssh,
      group: h.group ?? '',
      expect_gpus: h.expectGpus,
      poll: h.poll ?? null,
      disks: h.disks,
      net_mounts: h.netMounts ?? [],
      note: h.note ?? '',
    })),
  };
}

/**
 * Persist an edited configuration.
 *
 * The candidate is serialised to a temporary file and re-parsed through the
 * normal loader before the real file is touched. That guarantees a working
 * config is never replaced by one that would fail at the next start, and it also
 * validates the serialiser itself, since the round trip is what gets loaded.
 */
function saveConfig(config, editable) {
  const candidate = {
    site: editable.site === undefined ? config.site : String(editable.site).trim() || null,
    // Not editable in the UI, but must survive a save.
    diskExclude: config.diskExclude,
    gpuNames: config.gpuNames,
    announcement: editable.announcement
      ? {
          level: ['info', 'warning', 'error'].includes(String(editable.announcement.level))
            ? String(editable.announcement.level)
            : 'info',
          title: String(editable.announcement.title ?? ''),
          body: String(editable.announcement.body ?? ''),
          // Empty text disables it, so a cleared announcement never renders as
          // an empty coloured box.
          enabled:
            editable.announcement.enabled !== false &&
            Boolean(
              String(editable.announcement.title ?? '').trim() ||
                String(editable.announcement.body ?? '').trim(),
            ),
        }
      : config.announcement,
    // Untouched sections are carried over verbatim (see serializeConfig).
    server: config.server,
    ssh: config.ssh,
    db: config.db,
    admin: config.admin,
    access: config.access,
    raw: config.raw,
    poll: {
      intervalMs: Number(editable.poll?.interval_ms ?? config.poll.intervalMs),
      timeoutMs: Number(editable.poll?.timeout_ms ?? config.poll.timeoutMs),
      staleAfterMs: Number(editable.poll?.stale_after_ms ?? config.poll.staleAfterMs),
      downAfterFailures: Number(
        editable.poll?.down_after_failures ?? config.poll.downAfterFailures,
      ),
    },
    naming: {
      stripDomain: editable.naming?.strip_domain !== false,
      capitalize: editable.naming?.capitalize !== false,
    },
    hosts: (editable.hosts ?? []).map((h) => ({
      id: String(h?.id ?? '').trim(),
      label: h?.label ? String(h.label).trim() : null,
      ssh: String(h?.ssh ?? '').trim(),
      group: h?.group ? String(h.group).trim() : null,
      poll: h?.poll === undefined ? config.hosts.find((host) => host.id === h?.id)?.poll : h.poll,
      expectGpus:
        h?.expect_gpus === null || h?.expect_gpus === undefined || h?.expect_gpus === ''
          ? null
          : Number(h.expect_gpus),
      // null (never configured) must stay null: coercing it to [] would silently
      // switch the machine to "ticked nothing" and blank its disk panel.
      disks:
        h?.disks === null || h?.disks === undefined
          ? null
          : Array.isArray(h.disks)
            ? h.disks.map((d) => String(d).trim()).filter(Boolean)
            : [],
      // Every field the admin page can edit MUST be mapped here. Omitting one
      // does not fail loudly -- it silently resets that setting to empty on the
      // next save. `net_mounts` was missing, so each save wiped every machine's
      // network-mount list, and with it the ability to notice a mount that had
      // gone missing.
      netMounts: Array.isArray(h?.net_mounts)
        ? h.net_mounts.map((n) => String(n).trim()).filter(Boolean)
        : [],
      note: h?.note ? String(h.note).trim() || null : null,
    })),
  };

  const text = serializeConfig(candidate);
  // Validated in the system temp dir, not next to the real config: a save that
  // was killed mid-flight used to leave `.hosts.json.validate-<pid>` files
  // littering config/. Relative paths inside the config resolve against the
  // project root rather than the file's own directory, so validating from
  // elsewhere changes nothing.
  const temp = join(tmpdir(), `gpustatus-validate-${process.pid}.json`);

  try {
    writeFileSync(temp, text, 'utf8');
    return { text, validated: loadConfig(temp) }; // throws on any validation error
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best effort */
    }
  }
}

export function createApi(app) {
  const { state, db, auth, reloadConfig } = app;
  const config = () => app.config;

  return async function handle(req, res, url) {
    const { pathname, searchParams } = url;
    const now = Date.now();

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return true;
    }

    // ------------------------------------------------------------- access ---
    // Site-wide gate. These three routes are the only unauthenticated surface
    // when a password is configured; the dashboard itself is useless without
    // the cookie, which is the point.
    if (pathname.startsWith('/api/access/')) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[ACCESS_COOKIE];
      const { accessAuth } = app;
      const authenticated = accessAuth.enabled && accessAuth.verifyToken(token, now);
      const ip = req.socket.remoteAddress ?? 'unknown';

      if (pathname === '/api/access/session' && req.method === 'GET') {
        // `authenticated` is true when the gate is OFF so the UI can skip the
        // login form without a second round trip.
        json(res, 200, {
          enabled: accessAuth.enabled,
          authenticated: accessAuth.enabled ? authenticated : true,
          site: config().site ?? '',
        });
        return true;
      }

      if (pathname === '/api/access/login' && req.method === 'POST') {
        if (!accessAuth.enabled) {
          json(res, 503, { error: '未配置访问口令' });
          return true;
        }
        if (accessAuth.isLockedOut(ip, now)) {
          json(res, 429, { error: '尝试次数过多,请 15 分钟后再试' });
          return true;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          json(res, 400, { error: err.message });
          return true;
        }

        if (!accessAuth.verifyPassword(body.password)) {
          accessAuth.noteFailure(ip, now);
          json(res, 401, { error: '口令错误' });
          return true;
        }

        accessAuth.noteSuccess(ip);
        json(res, 200, { ok: true }, { 'Set-Cookie': accessAuth.sessionCookie(accessAuth.issueToken(now)) });
        return true;
      }

      if (pathname === '/api/access/logout' && req.method === 'POST') {
        json(res, 200, { ok: true }, { 'Set-Cookie': accessAuth.clearCookie() });
        return true;
      }

      json(res, 404, { error: 'not found' });
      return true;
    }

    // Everything below needs the site gate when one is configured -- including
    // admin and the SSE stream. A 401 is honest; a silent empty dashboard is not.
    if (app.accessAuth.enabled) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[ACCESS_COOKIE];
      if (!app.accessAuth.verifyToken(token, now)) {
        json(res, 401, { error: '未登录或会话已过期' });
        return true;
      }
    }

    // ------------------------------------------------------------- admin ---
    if (pathname.startsWith('/api/admin/')) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE];
      const authenticated = auth.enabled && auth.verifyToken(token, now);
      const ip = req.socket.remoteAddress ?? 'unknown';

      if (pathname === '/api/admin/session' && req.method === 'GET') {
        json(res, 200, {
          enabled: auth.enabled,
          authenticated,
          hint: auth.enabled
            ? null
            : '未设置管理密码。请在 config/hosts.json 的 admin 段设置 password 或 password_sha256 后重启服务。',
        });
        return true;
      }

      if (pathname === '/api/admin/login' && req.method === 'POST') {
        if (!auth.enabled) {
          json(res, 503, { error: '未配置管理密码' });
          return true;
        }
        if (auth.isLockedOut(ip, now)) {
          json(res, 429, { error: '尝试次数过多,请 15 分钟后再试' });
          return true;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          json(res, 400, { error: err.message });
          return true;
        }

        if (!auth.verifyPassword(body.password)) {
          auth.noteFailure(ip, now);
          json(res, 401, { error: '密码错误' });
          return true;
        }

        auth.noteSuccess(ip);
        json(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(auth.issueToken(now)) });
        return true;
      }

      if (pathname === '/api/admin/logout' && req.method === 'POST') {
        json(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
        return true;
      }

      // Everything below requires a session.
      if (!authenticated) {
        json(res, 401, { error: '未登录或会话已过期' });
        return true;
      }

      if (pathname === '/api/admin/config' && req.method === 'GET') {
        json(res, 200, publicAdminConfig(config()));
        return true;
      }

      if (pathname === '/api/admin/config' && req.method === 'PUT') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          json(res, 400, { error: err.message });
          return true;
        }

        // Refuse to overwrite a file that changed since this page loaded it.
        // The page PUTs the whole document, so a stale copy would silently drop
        // whatever the other writer added.
        const current = configRevision(config());
        if (body.revision !== current) {
          json(res, 409, {
            error:
              '配置文件已被其他方式修改(例如别人保存、或手工编辑),为避免覆盖对方的改动,本次保存没有执行。请刷新页面后重试。',
            revision: current,
          });
          return true;
        }

        try {
          const { text, validated } = saveConfig(config(), body);

          // Keep one backup of the operator's hand-written file before the
          // first UI save replaces its comments with the standard ones.
          const backup = `${config().configPath}.bak`;
          if (!existsSync(backup)) {
            try {
              writeFileSync(backup, readFileSync(config().configPath, 'utf8'), 'utf8');
            } catch {
              /* backup is best effort */
            }
          }

          writeFileSync(config().configPath, text, 'utf8');
          reloadConfig(validated);
          json(res, 200, {
            ok: true,
            hosts: validated.hosts.length,
            backup: existsSync(backup) ? backup : null,
            // The file was just rewritten, so hand back the new fingerprint --
            // otherwise the very next save from this page would 409.
            revision: configRevision(config()),
          });
        } catch (err) {
          json(res, 400, { error: String(err.message ?? err) });
        }
        return true;
      }

      json(res, 404, { error: 'not found' });
      return true;
    }

    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' });
      return true;
    }

    switch (pathname) {
      case '/api/health':
        json(res, 200, {
          ok: true,
          version: 1,
          uptime_s: Math.round((now - state.startedAt) / 1000),
          last_poll_completed_at: state.lastPollCompletedAt,
          hosts: config().hosts.length,
          interval_ms: config().poll.intervalMs,
          db: db.filePath,
        });
        return true;

      case '/api/config':
        json(res, 200, {
          site: config().site,
          poll: config().poll,
          groups: [...new Set(config().hosts.map((h) => h.group).filter(Boolean))],
          hosts: config().hosts.map((h) => ({
            id: h.id,
            label: h.label,
            group: h.group,
            expect_gpus: h.expectGpus,
            disks: h.disks,
            note: h.note,
          })),
        });
        return true;

      case '/api/snapshot':
        json(res, 200, state.buildSnapshot());
        return true;

      case '/api/stream':
        handleStream(req, res, state);
        return true;

      case '/api/events': {
        const limit = Math.min(1000, Math.max(1, Number(searchParams.get('limit')) || 100));
        const hostId = searchParams.get('host');
        json(res, 200, { events: db.queryEvents({ limit, hostId: hostId || null }) });
        return true;
      }

      // ------------------------------------------------ usage / accounting --
      case '/api/usage': {
        const { from, to } = resolveWindow(searchParams, DAY_MS);
        const bucketSeconds = Math.max(0, Number(searchParams.get('bucket')) || 0);
        const hostFilter = searchParams.get('host') || null;
        const rows = db.queryUsage({
          fromTs: from,
          toTs: to,
          hostId: hostFilter,
          username: searchParams.get('user') || null,
          bucketSeconds,
        });
        const priced = priceUsageRows(db, app, rows, hostFilter);
        json(res, 200, { from, to, bucket_seconds: bucketSeconds, rows: priced });
        return true;
      }

      case '/api/usage/totals': {
        const { from, to } = resolveWindow(searchParams, 30 * DAY_MS);
        const hostFilter = searchParams.get('host') || null;
        const rows = db.queryUsageTotals({
          fromTs: from,
          toTs: to,
          hostId: hostFilter,
        });
        // Historical charges are stored per (hour, host, user), so summing by
        // host first preserves the rate each card-hour was billed at.
        const byUserHost = db.queryUsageByUserHost({ fromTs: from, toTs: to, hostId: hostFilter });
        const costByUser = new Map();
        for (const r of byUserHost) {
          let acc = costByUser.get(r.username);
          if (!acc) {
            acc = { cost_yuan: 0, effective_cost_yuan: 0, unpriced_gpu_hours: 0, priced: false };
            costByUser.set(r.username, acc);
          }
          const gpuSeconds = Number(r.gpu_seconds ?? 0);
          const unpricedSeconds = Number(r.unpriced_gpu_seconds ?? 0);
          if (gpuSeconds - unpricedSeconds > 1e-6) {
            acc.cost_yuan += Number(r.cost_yuan ?? 0);
            acc.effective_cost_yuan += Number(r.effective_cost_yuan ?? 0);
            acc.priced = true;
          }
          acc.unpriced_gpu_hours += unpricedSeconds / 3600;
        }
        const priced = rows.map((row) => {
          const base = decorateUsage(row);
          const acc = costByUser.get(row.username);
          return {
            ...base,
            cost_yuan: acc && acc.priced ? round2(acc.cost_yuan) : null,
            effective_cost_yuan: acc && acc.priced ? round2(acc.effective_cost_yuan) : null,
            unpriced_gpu_hours: acc ? Number(acc.unpriced_gpu_hours.toFixed(4)) : 0,
          };
        });
        json(res, 200, { from, to, rows: priced });
        return true;
      }

      case '/api/usage/users': {
        json(res, 200, { users: db.queryRecentUsers(now - 7 * DAY_MS) });
        return true;
      }

      case '/api/prices': {
        // The standalone rate card, plus which machines are on each model so
        // the rates page can say what the lab actually runs.
        const modelOf = db.loadHostGpuNames();
        const hostsByModel = {};
        for (const h of config().hosts) {
          const raw = modelOf.get(h.id) ?? null;
          if (!raw) continue;
          (hostsByModel[raw] ??= []).push(h.label ?? h.id);
        }
        json(res, 200, {
          currency: 'CNY',
          unit: 'gpu_hour',
          label: app.priceMeta?.label ?? null,
          note: app.priceMeta?.note ?? null,
          rates: app.priceRates ?? {},
          hosts_by_model: hostsByModel,
        });
        return true;
      }

      // -------------------------------------------------------- history -----
      // Per-machine utilisation trend, served from the hourly rollup so every
      // range the UI offers works, including past the raw-retention window.
      case '/api/history/machine': {
        const hostId = searchParams.get('host');
        if (!hostId) {
          json(res, 400, { error: 'host parameter is required' });
          return true;
        }
        const { from, to } = resolveWindow(searchParams, 24 * HOUR_MS);
        json(res, 200, {
          host: hostId,
          from,
          to,
          points: db.queryHostHourly(hostId, from, to),
        });
        return true;
      }

      default:
        return false;
    }
  };
}

/**
 * Convert stored integrals into the units people actually quote.
 *
 * The stored values are SI seconds, so GPU-hours is /3600 and memory is
 * converted from MiB-seconds to GiB-hours (MiB * s / 1024 / 3600).
 */
function decorateUsage(row) {
  return {
    ...row,
    gpu_hours: row.gpu_seconds === null ? null : Number((row.gpu_seconds / 3600).toFixed(4)),
    effective_gpu_hours:
      row.sm_gpu_seconds === null ? null : Number((row.sm_gpu_seconds / 3600).toFixed(4)),
    mem_gib_hours:
      row.mem_mib_seconds === null ? null : Number((row.mem_mib_seconds / 1024 / 3600).toFixed(4)),
  };
}

/**
 * Attach the persisted charge and current model metadata to usage rows.
 *
 * `hostFilter` covers the case where the query collapsed host_id (single-host
 * filter groups by user only); otherwise each row carries its own host.
 */
function priceUsageRows(db, app, rows, hostFilter) {
  const hostGpuNames = db.loadHostGpuNames();
  return rows.map((row) => {
    const base = decorateUsage(row);
    const hostId = row.host_id ?? hostFilter;
    const model = hostId ? (hostGpuNames.get(hostId) ?? null) : null;
    const currentPrice = model ? priceOfGpuName(model, app.priceRates) : null;
    const gpuSeconds = Number(row.gpu_seconds ?? 0);
    const unpricedSeconds = Number(row.unpriced_gpu_seconds ?? 0);
    const hasPricedUsage = gpuSeconds - unpricedSeconds > 1e-6;
    const pricedZeroUsage = gpuSeconds === 0 && currentPrice !== null;
    const showCost = hasPricedUsage || pricedZeroUsage;
    return {
      ...base,
      cost_yuan: showCost ? round2(Number(row.cost_yuan ?? 0)) : null,
      effective_cost_yuan: showCost ? round2(Number(row.effective_cost_yuan ?? 0)) : null,
      unpriced_gpu_hours: Number((unpricedSeconds / 3600).toFixed(4)),
      gpu_model: model,
      gpu_price: currentPrice,
    };
  });
}

function round2(n) {
  return Number(n.toFixed(2));
}
