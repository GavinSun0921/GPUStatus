/** Resolve a host's sampling overrides against the current global defaults. */
export function hostPollSettings(defaults, host) {
  const override = host.poll;
  if (!override) return defaults;
  const intervalMs = override.interval_ms ?? defaults.intervalMs;
  const timeoutMs = override.timeout_ms ?? defaults.timeoutMs;
  const cadenceChanged = intervalMs !== defaults.intervalMs || timeoutMs !== defaults.timeoutMs;
  return {
    intervalMs,
    timeoutMs,
    staleAfterMs: override.stale_after_ms ?? (cadenceChanged
      ? Math.max(defaults.staleAfterMs, intervalMs * 2, intervalMs + timeoutMs)
      : defaults.staleAfterMs),
    downAfterFailures: override.down_after_failures ?? defaults.downAfterFailures,
  };
}

/** Single process, one SSH attempt per host, with start-to-start scheduling. */
export class PollScheduler {
  #entries = new Map();
  #active = new Map();
  #timer = null;
  #stopped = false;

  constructor({ collect, onResult, onError, now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout }) {
    this.collect = collect;
    this.onResult = onResult;
    this.onError = onError;
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  configure(config) {
    if (this.#stopped) return;
    const now = this.now();
    const previous = this.#entries;
    this.#entries = new Map(config.hosts.map((host) => {
      const probeKey = JSON.stringify([host.ssh, host.disks, host.netMounts, config.ssh, config.diskExclude]);
      const old = previous.get(host.id);
      const entry = old?.probeKey === probeKey ? old : { probeKey, startedAt: null };
      entry.host = host;
      entry.poll = hostPollSettings(config.poll, host);
      entry.nextAt = entry.startedAt === null ? now : entry.startedAt + entry.poll.intervalMs;
      return [host.id, entry];
    }));

    for (const [id, attempt] of this.#active) {
      if (this.#entries.get(id) !== attempt.entry) attempt.controller.abort();
    }
    this.#arm();
  }

  #arm() {
    this.cancel(this.#timer);
    this.#timer = null;
    if (this.#stopped) return;
    let nextAt = Infinity;
    for (const [id, entry] of this.#entries) {
      if (!this.#active.has(id)) nextAt = Math.min(nextAt, entry.nextAt);
    }
    if (nextAt === Infinity) return;
    const delay = Math.min(2 ** 31 - 1, Math.max(0, nextAt - this.now()));
    this.#timer = this.schedule(() => {
      this.#timer = null;
      const now = this.now();
      for (const [id, entry] of this.#entries) {
        if (entry.nextAt <= now && !this.#active.has(id)) this.#start(id, entry);
      }
      this.#arm();
    }, delay);
  }

  #start(id, entry) {
    const controller = new AbortController();
    const { host, poll } = entry;
    entry.startedAt = this.now();
    const attempt = { entry, controller, done: null };
    this.#active.set(id, attempt);
    attempt.done = this.#run(id, attempt, host, poll);
  }

  async #run(id, { entry, controller }, host, poll) {
    try {
      const result = await this.collect(host, { timeoutMs: poll.timeoutMs, signal: controller.signal });
      if (!controller.signal.aborted) this.onResult(entry.host, result, poll);
    } catch (error) {
      if (!controller.signal.aborted) this.onError(host, error);
    } finally {
      // A replacement with the same id waits until the old SSH child is reaped.
      this.#active.delete(id);
      entry.nextAt = entry.startedAt + entry.poll.intervalMs;
      this.#arm();
    }
  }

  stop() {
    this.#stopped = true;
    this.#arm();
    const attempts = [...this.#active.values()];
    for (const attempt of attempts) attempt.controller.abort();
    return Promise.allSettled(attempts.map(({ done }) => done));
  }
}
