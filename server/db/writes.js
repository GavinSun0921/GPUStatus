/**
 * Write path: host registry, raw samples, permanent rollups, events, prune.
 *
 * Storage strategy
 * ----------------
 *  * Raw per-sample tables keep the full detail (every GPU, every PID) for a
 *    configurable window (default 7 days) and are then pruned.
 *  * `usage_rollup` keeps per-(hour, host, user) integrals FOREVER. Raw data is
 *    therefore disposable while year-end accounting survives.
 *  * Cost amounts are accrued into the same rollup at write time. A later rate
 *    change affects only newly recorded usage; unpriced card-seconds stay visible.
 *
 *    Three independent integrals are accumulated, because "usage" is ambiguous
 *    and each answers a different question:
 *
 *      gpu_seconds      SUM(#GPUs held) * dt   -> GPU-hours OCCUPIED
 *                         Fair-share / allocation metric. Penalises holding a
 *                         card idle, which is usually what a lab wants to see.
 *
 *      sm_gpu_seconds   SUM(SM%) / 100 * dt    -> EFFECTIVE GPU-hours
 *                         Actual compute delivered. A job at 30% SM for an hour
 *                         counts 0.3. Rewards real throughput.
 *
 *      mem_mib_seconds  SUM(used MiB) * dt     -> memory-GiB-hours
 *                         Capacity pressure; the metric that explains "the card
 *                         is empty but I cannot allocate".
 *
 *    Accumulating at write time (rather than re-aggregating raw rows later) is
 *    what makes pruning safe: no accounting information is ever discarded.
 */

import { HOUR_MS, PEAK_WINDOW_MS, THROTTLE_BAD_BITS, aggregateUserUsage, creditedSampleMs, n, s } from './helpers.js';

export function registerHosts(stmt, hosts, now = Date.now()) {
  for (const h of hosts) {
    // label may be null (meaning "derive it from the hostname"); the column is
    // NOT NULL, so fall back to the id as a placeholder until the first poll.
    stmt.upsertHost.run(
      h.id, s(h.label), h.id, h.ssh, s(h.group), n(h.expectGpus), now, s(h.label),
    );
  }
}

export function markAttempt(stmt, hostId, ts) {
  stmt.markAttempt.run(ts, hostId);
}

export function recordEvent(stmt, ts, hostId, kind, message) {
  stmt.insEvent.run(ts, hostId, kind, s(message));
}

export function recordFailure(stmt, hostId, ts, error) {
  stmt.markAttempt.run(ts, hostId);
  stmt.markError.run(s(String(error).slice(0, 500)), hostId);
}

/**
 * Persist one successful poll: raw samples for the detail view plus the
 * permanent per-user rollup for accounting.
 *
 * All writes happen in a single transaction so a crash can never leave the
 * rollup disagreeing with the raw samples.
 */
export function recordSuccess(db, stmt, prevTs, intervalMs, priceRates, hostId, sample, peakSlotTs) {
  const { ts, host, gpus, procs, uptimeS, driverVersion, hostname, label } = sample;

  // Credit at most two nominal intervals per sample. A gap (poller restart,
  // host rebooting) must not be back-filled as if the GPUs had been busy the
  // whole time -- under-counting an outage is far safer than inventing usage.
  const prev = prevTs.get(hostId);
  const lastStored = prev ?? stmt.latestHostSample.get(hostId).ts;
  if (lastStored != null && ts <= lastStored) return false;
  const dtMs = creditedSampleMs(ts, prev, intervalMs);
  const dtS = dtMs / 1000;
  const users = aggregateUserUsage(procs, gpus);
  const bucketTs = Math.floor(ts / HOUR_MS) * HOUR_MS;

  db.exec('BEGIN');
  try {
    stmt.insHostSample.run(
      ts, hostId,
      n(host.cpuPct), n(host.iowaitPct), n(host.ncpu), n(host.load1), n(host.load5), n(host.load15),
      n(host.runningProcs), n(host.memTotalMib), n(host.memUsedMib), n(host.memAvailMib),
      n(host.memPct), n(host.swapTotalMib), n(host.swapUsedMib),
      n(uptimeS), n(gpus.length), s(driverVersion), dtMs, peakSlotTs ?? null,
    );

    for (const g of gpus) {
      stmt.insGpuSample.run(
        ts, hostId, n(g.index), s(g.uuid), s(g.name), n(g.util),
        n(g.memUsedMib), n(g.memTotalMib), n(g.memUtil), n(g.tempC), n(g.powerW),
        n(g.fanPct), n(g.nProcs),
        n(g.throttleMask), n(g.smClockMhz), n(g.smClockMaxMhz), n(g.powerLimitW),
        s(g.pstate), s(g.busId),
      );
    }

    for (const p of procs) {
      stmt.insProcSample.run(
        ts, hostId, n(p.gpuIndex), s(p.gpuUuid), n(p.pid), s(p.username),
        s(p.name), n(p.usedMemMib), n(p.smPct),
      );
    }

    // Machine-level hourly rollup. Records even when nothing is running, so an
    // idle hour shows as 0% rather than as a gap in the chart -- usage_rollup
    // only has rows for hours somebody used a GPU.
    {
      const util = gpus.map((g) => g.util).filter((v) => typeof v === 'number');
      const mem = gpus
        .filter((g) => typeof g.memUsedMib === 'number' && typeof g.memTotalMib === 'number' && g.memTotalMib > 0)
        .map((g) => (g.memUsedMib / g.memTotalMib) * 100);
      const temps = gpus.map((g) => g.tempC).filter((v) => typeof v === 'number');
      const power = gpus.map((g) => g.powerW).filter((v) => typeof v === 'number');
      // Averaging helpers: a metric the card does not report must contribute
      // neither to the sum nor to the count, so the running average stays
      // exact instead of being dragged toward zero.
      const avg = (values) =>
        values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      const bandwidth = gpus
        .map((g) => g.memUtil)
        .filter((v) => typeof v === 'number');

      /**
       * A single observation, as the (sum, count) pair the table accumulates.
       *
       * An absent reading contributes 0 to the sum AND 0 to the count --
       * never a null sum (the column is NOT NULL) and never a count of 1
       * (which would record a sample that did not happen).
       */
      const obs = (value) =>
        typeof value === 'number' && Number.isFinite(value)
          ? { sum: value, n: 1 }
          : { sum: 0, n: 0 };
      // Uses the module-level THROTTLE_BAD_BITS, so the live writer and the
      // backfill cannot disagree about what counts as throttled.
      const throttledCards = gpus.filter(
        (g) => typeof g.throttleMask === 'number' && (g.throttleMask & THROTTLE_BAD_BITS) !== 0,
      ).length;

      if (util.length > 0) {
        const utilObs = obs(avg(util));
        const memObs = obs(avg(mem));
        const powerObs = obs(power.length ? power.reduce((a, b) => a + b, 0) : null);
        const cpuObs = obs(host.cpuPct);
        const sysmemObs = obs(host.memPct);
        const bwObs = obs(avg(bandwidth));
        // Throttling is a count, not an average: 0 throttled cards is a real
        // observation and must count as one sample.
        const throttleObs = { sum: throttledCards, n: 1 };

        stmt.upsertHostHourly.run(
          Math.floor(ts / HOUR_MS) * HOUR_MS, hostId,
          utilObs.sum, utilObs.n,
          memObs.sum, memObs.n,
          temps.length ? Math.max(...temps) : null,
          powerObs.sum, powerObs.n,
          gpus.length,
          cpuObs.sum, cpuObs.n,
          sysmemObs.sum, sysmemObs.n,
          bwObs.sum, bwObs.n,
          throttleObs.sum, throttleObs.n,
        );
      }
    }

    if (dtS > 0) {
      // Homogeneous hosts: one model name and rate prices every card in the
      // sample. Fall back to the permanent host record if this poll has no GPU
      // rows, such as a temporary nvidia-smi failure with process data present.
      const gpuName = gpus.find((gpu) => gpu?.name)?.name
        ?? stmt.getHostGpuName.get(hostId)?.gpu_name
        ?? null;
      const configuredPrice = gpuName ? priceRates?.[gpuName] : null;
      const price = Number.isFinite(configuredPrice) && configuredPrice >= 0
        ? configuredPrice
        : null;

      for (const u of users) {
        const gpuSeconds = u.gpus * dtS;
        const smGpuSeconds = (u.smSum / 100) * dtS;
        const isPriced = price !== null;
        stmt.upsertRollup.run(
          bucketTs, hostId, u.username,
          gpuSeconds,
          smGpuSeconds,
          u.memSum * dtS,
          u.gpus,
          u.memSum,
          isPriced ? (gpuSeconds / 3600) * price : 0,
          isPriced ? (smGpuSeconds / 3600) * price : 0,
          isPriced ? 0 : gpuSeconds,
        );
      }
    }

    // Async sampling joins only persisted observations whose attempts started
    // in the same short window and whose measurements also arrived together.
    if (peakSlotTs !== undefined) {
      for (const { username, gpus: cards } of users) stmt.upsertPeak.run(bucketTs, username, cards);
      if (peakSlotTs !== null) {
        const observedFrom = Math.floor(ts / PEAK_WINDOW_MS) * PEAK_WINDOW_MS;
        for (const { username, cards } of stmt.sampledPeak.all(peakSlotTs, observedFrom, observedFrom + PEAK_WINDOW_MS)) {
          stmt.upsertPeak.run(bucketTs, username, cards);
        }
      }
    }

    // Homogeneous hosts: the first card's raw name is the price key for all of them.
    stmt.markOk.run(ts, s(hostname), s(driverVersion), s(label), s(gpus[0]?.name), hostId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  prevTs.set(hostId, ts);
  return true;
}

/** Drop raw samples past the retention window. Rollups are never pruned. */
export function pruneRaw(db, stmt, retentionHours, now = Date.now()) {
  if (!retentionHours || retentionHours <= 0) return 0;
  const cutoff = now - retentionHours * HOUR_MS;
  let removed = 0;
  db.exec('BEGIN');
  try {
    removed += stmt.pruneHost.run(cutoff).changes;
    removed += stmt.pruneGpu.run(cutoff).changes;
    removed += stmt.pruneProc.run(cutoff).changes;
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return removed;
}
