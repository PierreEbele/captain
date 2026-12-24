// Tests for core/tasks.ts: the in-process engine behind the HTTP API.
//
// The fake services are promises the test resolves by hand, the clock is
// injected and the run records live under os.tmpdir(), so a test never waits
// on a real timer longer than a few milliseconds and never touches a network.
//
// Limits:
//   - the store is in memory, so every test builds its own and closes it
//   - the fakes stand in for a browser service and a browserless service:
//     they prove the queueing, not the solving

import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Service, ServiceEnv, ServiceOutcome } from './contract.js';
import { AppError } from './errors.js';
import { createTaskStore, type TaskStore, type TaskStoreOptions } from './tasks.js';

/** A strict schema, so an unknown field is a validation failure. */
const inputSchema = z.strictObject({
  siteKey: z.string().min(3),
  domain: z.string().min(1)
});

const VALID_INPUT = { siteKey: 'abc123', domain: 'example.test' };

interface ControlledRun {
  input: unknown;
  env: ServiceEnv;
  settle(outcome: ServiceOutcome): void;
  fail(error: unknown): void;
}

interface Fake {
  service: Service;
  runs: ControlledRun[];
}

/** A service whose run is a promise the test settles. */
function fakeService(id: string, browser: boolean): Fake {
  const runs: ControlledRun[] = [];
  const service: Service = {
    id,
    kind: browser ? 'solve' : 'analyze',
    requires: { browser, model: true },
    input: inputSchema,
    run(input: unknown, env: ServiceEnv): Promise<ServiceOutcome> {
      let settle!: (outcome: ServiceOutcome) => void;
      let fail!: (error: unknown) => void;
      const promise = new Promise<ServiceOutcome>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
      runs.push({ input, env, settle, fail });
      return promise;
    }
  };
  return { service, runs };
}

function successOutcome(token: string): ServiceOutcome {
  return {
    status: 'success',
    token,
    usage: { requests: 1, inputTokens: 1000, cost: 0.00002 },
    detail: { grid: '3x3' }
  };
}

/** An injected clock, so retention and latency do not depend on real time. */
function fakeClock(start = 1_700_000_000_000) {
  let at = start;
  return {
    now: () => at,
    advance(ms: number): void {
      at += ms;
    }
  };
}

/** A store with its own record directory, closed and cleaned up after the test. */
function storeFor(
  t: TestContext,
  services: Service[],
  overrides: Partial<TaskStoreOptions> = {}
): { store: TaskStore; clock: ReturnType<typeof fakeClock>; recordPathFor: (service: Service) => string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'captain-tasks-'));
  const clock = fakeClock();
  const recordPathFor = (service: Service) => path.join(dir, `${service.id}.jsonl`);
  const store = createTaskStore({ services, now: clock.now, recordPathFor, closeTimeoutMs: 50, ...overrides });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, clock, recordPathFor };
}

/** Lets every pending microtask run, so a queued task can start. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isAppError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof AppError && error.code === code;
}

test('create returns a pending view and the terminal view carries token, cost and latency', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, clock } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  assert.equal(created.status, 'pending');
  assert.equal(created.phase, 'queued');
  assert.equal(created.pollAfterMs, 2000);
  assert.equal('token' in created, false);
  assert.equal('reason' in created, false);
  assert.equal('estimatedCost' in created, false);
  assert.equal('latency' in created, false);
  assert.equal(fake.runs.length, 1);

  clock.advance(250);
  fake.runs[0].settle(successOutcome('TOKEN-abc-123'));
  const done = await store.wait(created.id, 1000);

  assert.equal(done.status, 'success');
  assert.equal(done.token, 'TOKEN-abc-123');
  assert.equal(done.estimatedCost, 0.00002);
  assert.equal(done.latency, 250);
  assert.equal('phase' in done, false);
  assert.equal('pollAfterMs' in done, false);
  assert.equal('round' in done, false);
  assert.equal('maxRounds' in done, false);

  // The scratch directory of a finished task is removed.
  assert.equal(existsSync(fake.runs[0].env.workDir), false);
});

test('an unknown service id is an invalid request', (t) => {
  const { store } = storeFor(t, []);
  assert.throws(() => store.create('nosuch', VALID_INPUT), isAppError('invalid_request'));
});

test('an invalid input is rejected, naming the field but not the value', (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  let message = '';
  assert.throws(
    () => store.create('recaptcha-v2', { siteKey: ['leaky-value-xyz'], domain: 'example.test' }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'invalid_request');
      message = error.message;
      return true;
    }
  );
  assert.match(message, /siteKey/);
  assert.equal(message.includes('leaky-value-xyz'), false);
  assert.equal(fake.runs.length, 0);

  let unknownKey = '';
  assert.throws(
    () => store.create('recaptcha-v2', { ...VALID_INPUT, maxRound: 3 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'invalid_request');
      unknownKey = error.message;
      return true;
    }
  );
  assert.match(unknownKey, /maxRound/);
});

test('an idempotency key returns the same task and runs the service once', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const first = store.create('recaptcha-v2', VALID_INPUT, { idempotencyKey: 'key-1' });
  const second = store.create('recaptcha-v2', VALID_INPUT, { idempotencyKey: 'key-1' });

  assert.equal(second.id, first.id);
  assert.equal(fake.runs.length, 1);

  fake.runs[0].settle(successOutcome('TOKEN-idem'));
  const done = await store.wait(first.id, 500);
  assert.equal(done.status, 'success');
  assert.equal(done.token, 'TOKEN-idem');
});

test('the browser pool runs one task at a time', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const first = store.create('recaptcha-v2', VALID_INPUT);
  const second = store.create('recaptcha-v2', VALID_INPUT);

  // The second task waits: the browser is busy.
  assert.equal(fake.runs.length, 1);
  assert.equal(store.queueDepth().browser, 2);
  assert.equal(store.get(second.id).status, 'pending');

  fake.runs[0].settle(successOutcome('TOKEN-1'));
  await tick();
  assert.equal(fake.runs.length, 2);

  fake.runs[1].settle(successOutcome('TOKEN-2'));
  assert.equal((await store.wait(first.id, 500)).status, 'success');
  assert.equal((await store.wait(second.id, 500)).status, 'success');
});

test('the analyze pool runs analyzeConcurrency tasks at once', (t) => {
  const fake = fakeService('slide', false);
  const { store } = storeFor(t, [fake.service], { analyzeConcurrency: 2 });

  store.create('slide', VALID_INPUT);
  store.create('slide', VALID_INPUT);

  assert.equal(fake.runs.length, 2);
  assert.equal(store.queueDepth().analyze, 2);
  assert.equal(store.queueDepth().browser, 0);
});

test('a queued task can be cancelled, a running one cannot', (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const running = store.create('recaptcha-v2', VALID_INPUT);
  const queued = store.create('recaptcha-v2', VALID_INPUT);
  assert.equal(fake.runs.length, 1);

  store.cancel(queued.id);
  const cancelled = store.get(queued.id);
  assert.equal(cancelled.status, 'error');
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(cancelled.token, null);
  const record = store.record(queued.id);
  assert.equal(record.status, 'error');
  assert.equal(record.reason, 'cancelled');

  assert.throws(() => store.cancel(running.id), isAppError('invalid_request'));
});

test('browserConcurrency runs that many browser tasks at once', (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service], { browserConcurrency: 2 });
  for (let i = 0; i < 3; i++) store.create('recaptcha-v2', VALID_INPUT);
  assert.equal(fake.runs.length, 2);
  assert.deepEqual(store.queueDepth(), { browser: 3, analyze: 0 });
});

test('a thrown model_unavailable becomes an error task with a capped detail', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[0].fail(new AppError('model_unavailable', 'model server unreachable: ' + 'x'.repeat(500)));
  const done = await store.wait(created.id, 500);

  assert.equal(done.status, 'error');
  assert.equal(done.reason, 'model_unavailable');
  assert.equal(done.token, null);

  const detail = store.record(created.id).detail as Record<string, unknown>;
  assert.equal(typeof detail.error, 'string');
  assert.equal((detail.error as string).length, 200);
  assert.match(detail.error as string, /^model server unreachable: /);
});

test('wait resolves on completion and a progress event does not resolve it', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  let settled = false;
  const waiting = store.wait(created.id, 20).then((view) => {
    settled = true;
    return view;
  });

  fake.runs[0].env.progress.phase('solving');
  fake.runs[0].env.progress.round(2, 5);
  await tick();
  assert.equal(settled, false);

  fake.runs[0].settle(successOutcome('TOKEN-2'));
  const done = await waiting;
  assert.equal(done.status, 'success');
  assert.equal(done.token, 'TOKEN-2');
});

test('wait returns the pending view when its timeout elapses', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  const pending = await store.wait(created.id, 5);

  assert.equal(pending.status, 'pending');
  assert.equal(pending.phase, 'queued');
  assert.equal('token' in pending, false);
});

test('an unknown id is not found, and a task without a record has none yet', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  assert.throws(() => store.get('tsk_nope'), isAppError('not_found'));
  assert.throws(() => store.record('tsk_nope'), isAppError('not_found'));
  await assert.rejects(store.wait('tsk_nope', 5), isAppError('not_found'));

  const created = store.create('recaptcha-v2', VALID_INPUT);
  assert.throws(() => store.record(created.id), isAppError('not_found'));
});

test('a task past its retention window is gone, before it is not', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, clock } = storeFor(t, [fake.service], { retentionMs: 5000 });

  const created = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[0].settle(successOutcome('TOKEN-3'));
  assert.equal((await store.wait(created.id, 500)).status, 'success');

  assert.equal(store.get(created.id).status, 'success');
  assert.equal(store.record(created.id).status, 'success');
  assert.equal((await store.wait(created.id, 5)).status, 'success');

  clock.advance(5001);
  assert.throws(() => store.get(created.id), isAppError('gone'));
  assert.throws(() => store.record(created.id), isAppError('gone'));
  await assert.rejects(store.wait(created.id, 5), isAppError('gone'));
});

test('the record of a success keeps the token length and hash prefix, never the token', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, recordPathFor } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  const token = 'TOKEN-secret-value-987';
  fake.runs[0].settle(successOutcome(token));
  await store.wait(created.id, 500);

  const record = store.record(created.id);
  assert.equal(record.tokenLength, token.length);
  assert.equal(typeof record.tokenSha256Prefix, 'string');
  assert.equal((record.tokenSha256Prefix as string).length, 12);
  assert.equal('token' in record, false);
  assert.equal(JSON.stringify(record).includes(token), false);

  const file = readFileSync(recordPathFor(fake.service), 'utf8');
  assert.equal(file.includes(token), false);
  assert.equal(file.trim().split('\n').length, 1);
});

test('one record per task is appended to the record path of its service', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, recordPathFor } = storeFor(t, [fake.service]);

  const first = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[0].settle(successOutcome('TOKEN-a'));
  await store.wait(first.id, 500);

  const second = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[1].settle(successOutcome('TOKEN-b'));
  await store.wait(second.id, 500);

  const lines = readFileSync(recordPathFor(fake.service), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
});

test('queueDepth reports both pools', (t) => {
  const browser = fakeService('recaptcha-v2', true);
  const analyze = fakeService('slide', false);
  const { store } = storeFor(t, [browser.service, analyze.service], { analyzeConcurrency: 2 });

  assert.deepEqual(store.queueDepth(), { browser: 0, analyze: 0 });

  store.create('recaptcha-v2', VALID_INPUT);
  assert.deepEqual(store.queueDepth(), { browser: 1, analyze: 0 });

  store.create('slide', VALID_INPUT);
  assert.deepEqual(store.queueDepth(), { browser: 1, analyze: 1 });
});

test('a record that cannot be written does not stop the task from ending', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service], { recordPathFor: () => '/dev/null/x/y.jsonl' });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const created = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[0].settle(successOutcome('TOKEN-norec'));
  const done = await store.wait(created.id, 500);
  await tick();

  assert.equal(done.status, 'success');
  assert.equal(done.token, 'TOKEN-norec');
  assert.equal(typeof store.record(created.id).recordWriteError, 'string');
  assert.deepEqual(unhandled, []);
});

test('a record read from the store is redacted like the one on disk', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, recordPathFor } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  fake.runs[0].settle({
    ...successOutcome('TOKEN-redact'),
    detail: { proxy: 'http://user:hunter2@proxy.test:8080', nested: ['Bearer abcdefgh12345678'] }
  });
  await store.wait(created.id, 500);

  const record = store.record(created.id);
  assert.deepEqual(record.detail, {
    proxy: 'http://[redacted]@proxy.test:8080',
    nested: ['Bearer [redacted]']
  });
  assert.deepEqual(record, JSON.parse(readFileSync(recordPathFor(fake.service), 'utf8')));
});

test('an idempotency key with another input is a conflict, key order aside', (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const first = store.create('recaptcha-v2', VALID_INPUT, { idempotencyKey: 'key-2' });
  const reordered = store.create(
    'recaptcha-v2',
    { domain: VALID_INPUT.domain, siteKey: VALID_INPUT.siteKey },
    { idempotencyKey: 'key-2' }
  );
  assert.equal(reordered.id, first.id);
  assert.throws(
    () => store.create('recaptcha-v2', { ...VALID_INPUT, domain: 'other.test' }, { idempotencyKey: 'key-2' }),
    isAppError('conflict')
  );
});

test('a pool job waits for the running browser task', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store } = storeFor(t, [fake.service]);

  const created = store.create('recaptcha-v2', VALID_INPUT);
  let ran = false;
  const job = store.runInPool(fake.service, async () => {
    ran = true;
    return 'done';
  });
  await tick();
  assert.equal(ran, false);

  fake.runs[0].settle(successOutcome('TOKEN-job'));
  await store.wait(created.id, 500);
  assert.equal(await job, 'done');
  assert.equal(ran, true);
});

test('latency counts from the start of the run and is 0 for a task that never started', async (t) => {
  const fake = fakeService('recaptcha-v2', true);
  const { store, clock } = storeFor(t, [fake.service]);

  const first = store.create('recaptcha-v2', VALID_INPUT);
  const queued = store.create('recaptcha-v2', VALID_INPUT);
  clock.advance(100);
  store.cancel(queued.id);
  assert.equal(store.get(queued.id).latency, 0);

  clock.advance(100);
  fake.runs[0].settle(successOutcome('TOKEN-lat'));
  assert.equal((await store.wait(first.id, 500)).latency, 200);
});
