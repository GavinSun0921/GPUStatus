import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PollScheduler, hostPollSettings } from '../poll-scheduler.js';

function setup(hosts) {
  let time = 0;
  const timers = new Set();
  const attempts = [];
  const accepted = [];
  const config = {
    poll: { intervalMs: 30000, timeoutMs: 35000, staleAfterMs: 45000, downAfterFailures: 10 },
    hosts,
  };
  const scheduler = new PollScheduler({
    now: () => time,
    schedule(fn, delay) {
      const timer = { fn, due: time + delay };
      timers.add(timer);
      return timer;
    },
    cancel: (timer) => timers.delete(timer),
    collect(host, options) {
      return new Promise((finish) => {
        attempts.push({ host, started: time, finish, ...options });
      });
    },
    onResult(host, result, poll) {
      accepted.push({ host: host.ssh, result, poll });
    },
    onError(host, error) {
      assert.fail(`${host.id}: ${error.message}`);
    },
  });
  scheduler.configure(config);

  async function advance(until) {
    await Promise.resolve();
    for (;;) {
      const next = [...timers].sort((a, b) => a.due - b.due)[0];
      if (!next || next.due > until) break;
      timers.delete(next);
      time = next.due;
      next.fn();
      await Promise.resolve();
    }
    time = until;
  }

  return { advance, attempts, accepted, config, scheduler };
}

test('fast nodes keep their cadence while an overdue node waits for its own probe', async () => {
  const { advance, attempts, accepted, scheduler } = setup([
    { id: 'fast', ssh: 'fast' },
    { id: 'slow', ssh: 'slow', poll: { interval_ms: 20000, timeout_ms: 45000 } },
  ]);
  await advance(0);
  const fast = attempts.filter(({ host }) => host.id === 'fast');
  const [slow] = attempts.filter(({ host }) => host.id === 'slow');
  assert.equal(slow.timeoutMs, 45000);
  await advance(1200);
  fast[0].finish('first fast');
  await advance(29999);
  assert.equal(attempts.length, 2);
  await advance(30000);
  assert.equal(attempts[2].host.id, 'fast');
  attempts[2].finish('second fast');
  await advance(38000);
  assert.equal(attempts.filter(({ host }) => host.id === 'slow').length, 1);
  slow.finish('first slow');
  await advance(38000);
  assert.equal(attempts[3].host.id, 'slow');
  assert.equal(attempts[3].started, 38000);
  attempts[3].finish('second slow');
  await advance(58000);
  assert.equal(attempts[4].host.id, 'slow');
  attempts[4].finish('third slow');
  await advance(60000);
  assert.deepEqual(attempts.filter(({ host }) => host.id === 'fast').map(({ started }) => started), [0, 30000, 60000]);
  assert.equal(accepted[0].result, 'first fast');
  attempts[5].finish('third fast');
  await scheduler.stop();
});

test('target replacement waits for cancellation to finish and hot reload preserves cadence', async () => {
  const { advance, attempts, accepted, config, scheduler } = setup([{ id: 'h', ssh: 'old' }]);
  await advance(0);
  await advance(1000);
  config.hosts = [{ id: 'h', ssh: 'new', poll: { interval_ms: 60000 } }];
  scheduler.configure(config);
  assert.equal(attempts[0].signal.aborted, true);
  await advance(2000);
  assert.equal(attempts.length, 1);
  attempts[0].finish('discarded');
  await advance(2000);
  assert.equal(attempts[1].host.ssh, 'new');
  assert.deepEqual(accepted, []);

  config.hosts = [{ ...config.hosts[0], poll: { interval_ms: 10000 } }];
  scheduler.configure(config);
  assert.equal(attempts[1].signal.aborted, false);
  attempts[1].finish('current');
  await advance(11999);
  assert.equal(attempts.length, 2);
  await advance(12000);
  assert.equal(attempts[2].started, 12000);
  assert.equal(accepted[0].poll.intervalMs, 60000);

  config.hosts = [];
  scheduler.configure(config);
  assert.equal(attempts[2].signal.aborted, true);
  const drained = scheduler.stop();
  attempts[2].finish('removed');
  await drained;
  await advance(100000);
  assert.deepEqual(accepted.map(({ result }) => result), ['current']);
});

test('overrides inherit defaults and extend the automatic freshness window', () => {
  const defaults = { intervalMs: 30000, timeoutMs: 35000, staleAfterMs: 45000, downAfterFailures: 10 };
  assert.equal(hostPollSettings(defaults, {}), defaults);
  assert.deepEqual(hostPollSettings(defaults, { poll: { interval_ms: 60000 } }), {
    ...defaults, intervalMs: 60000, staleAfterMs: 120000,
  });
  assert.equal(hostPollSettings(defaults, { poll: { timeout_ms: 70000, stale_after_ms: 110000 } }).staleAfterMs, 110000);
});
