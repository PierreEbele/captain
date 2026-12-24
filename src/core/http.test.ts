// Tests for core/http.ts: the wire format of the API.
//
// No network, no browser, no port: the app is driven through app.request().
// The service is a fake, the clock is injected and the run records land under
// os.tmpdir(). Every store is closed when its test ends.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { Service, ServiceOutcome, VerifyOutcome } from './contract.js';
import { createApp } from './http.js';
import { createTaskStore, type TaskStore } from './tasks.js';

const TOKEN = 'tok_secret_value';

interface FakeService extends Service<{ value?: string }> {
  /** The verdict a verify call answers with. */
  verifyOutcome: VerifyOutcome;
  /** Lets the gated run finish. */
  release(): void;
}

/** A fake service: a strict schema, a gated run and a controllable verify. */
function fakeService(id = 'fake'): FakeService {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const service: FakeService = {
    id,
    kind: 'analyze',
    requires: { browser: false, model: false },
    input: z.object({ value: z.string().optional() }).strict(),
    async run(input: { value?: string }): Promise<ServiceOutcome> {
      await gate;
      return {
        status: 'success',
        token: TOKEN + (input.value ?? ''),
        usage: { requests: 0, inputTokens: 0, cost: 0 },
        detail: {}
      };
    },
    async verify(): Promise<VerifyOutcome> {
      return service.verifyOutcome;
    },
    verifyOutcome: { ok: true, available: true, detail: {} },
    release
  };
  return service;
}

/** A fake service without a verify. */
function plainService(id = 'plain'): Service {
  return {
    id,
    kind: 'analyze',
    requires: { browser: false, model: false },
    input: z.object({ value: z.string().optional() }).strict(),
    async run(): Promise<ServiceOutcome> {
      return {
        status: 'success',
        token: null,
        usage: { requests: 0, inputTokens: 0, cost: 0 },
        detail: {}
      };
    }
  };
}

interface Harness {
  app: ReturnType<typeof createApp>;
  store: TaskStore;
  fake: ReturnType<typeof fakeService>;
  recordPath: string;
  dir: string;
}

function harness(options?: { services?: Service[]; requireAuth?: boolean; token?: string }): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'captain-http-test-'));
  const recordPath = path.join(dir, 'runs.jsonl');
  const fake = fakeService();
  const services = options?.services ?? [fake];
  let clock = 0;
  const store = createTaskStore({
    services,
    analyzeConcurrency: 1,
    closeTimeoutMs: 50,
    now: () => ++clock,
    recordPathFor: () => recordPath
  });
  const app = createApp({
    services,
    store,
    requireAuth: options?.requireAuth ?? false,
    token: options?.token,
    statsFiles: [recordPath]
  });
  return { app, store, fake, recordPath, dir };
}

/** Lets the microtask queue drain, so a finished run reaches the store. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function createBody(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers }
  };
}

test('a created task is accepted, polls as pending and ends with the token', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const created = await h.app.request('/v1/tasks', createBody({ type: 'fake', value: '1' }));
  assert.equal(created.status, 202);
  const location = created.headers.get('Location');
  assert.ok(location && location.startsWith('/v1/tasks/'));
  assert.equal(created.headers.get('Retry-After'), '2');

  const pending = (await created.json()) as Record<string, unknown>;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.phase, 'queued');
  assert.equal(pending.token, undefined);
  assert.equal(pending.reason, undefined);
  assert.equal(pending.estimatedCost, undefined);
  assert.equal(pending.latency, undefined);

  const polled = await h.app.request(location);
  assert.equal(polled.status, 200);
  const polledBody = (await polled.json()) as Record<string, unknown>;
  assert.equal(polledBody.status, 'pending');
  assert.equal(polledBody.token, undefined);
  assert.equal(polled.headers.get('Retry-After'), '2');

  h.fake.release();
  await settle();

  const done = await h.app.request(location);
  assert.equal(done.status, 200);
  const body = (await done.json()) as Record<string, unknown>;
  assert.equal(body.status, 'success');
  assert.equal(body.token, TOKEN + '1');
  assert.equal(body.phase, undefined);
  assert.equal(body.pollAfterMs, undefined);
  assert.equal(body.round, undefined);
  assert.equal(body.maxRounds, undefined);
  assert.equal(done.headers.get('Retry-After'), null);
});

test('an unknown field, an unknown type and a malformed body are invalid requests', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const unknownField = await h.app.request('/v1/tasks', createBody({ type: 'fake', nope: 1 }));
  assert.equal(unknownField.status, 400);
  const fieldBody = (await unknownField.json()) as Record<string, unknown>;
  assert.equal(fieldBody.code, 'invalid_request');
  assert.equal(fieldBody.retryable, false);

  const unknownType = await h.app.request('/v1/tasks', createBody({ type: 'nope' }));
  assert.equal(unknownType.status, 400);
  assert.equal(((await unknownType.json()) as Record<string, unknown>).code, 'invalid_request');

  const malformed = await h.app.request('/v1/tasks', createBody('{not json'));
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as Record<string, unknown>).code, 'invalid_request');

  const notAnObject = await h.app.request('/v1/tasks', createBody([1, 2]));
  assert.equal(notAnObject.status, 400);
});

test('a wait holds the request until the task is terminal', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  h.fake.release();
  const waited = await h.app.request('/v1/tasks?wait=1', createBody({ type: 'fake' }));
  assert.equal(waited.status, 200);
  const body = (await waited.json()) as Record<string, unknown>;
  assert.equal(body.status, 'success');
  assert.equal(body.token, TOKEN);
});

test('an idempotency key returns the same task', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const first = await h.app.request(
    '/v1/tasks',
    createBody({ type: 'fake' }, { 'Idempotency-Key': 'key-1' })
  );
  const second = await h.app.request(
    '/v1/tasks',
    createBody({ type: 'fake' }, { 'Idempotency-Key': 'key-1' })
  );
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  const firstBody = (await first.json()) as Record<string, unknown>;
  const secondBody = (await second.json()) as Record<string, unknown>;
  assert.equal(secondBody.id, firstBody.id);
});

test('a queued task is cancelled, a finished one is not', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const running = await h.app.request('/v1/tasks', createBody({ type: 'fake', value: 'a' }));
  const runningBody = (await running.json()) as Record<string, unknown>;
  const queued = await h.app.request('/v1/tasks', createBody({ type: 'fake', value: 'b' }));
  const queuedBody = (await queued.json()) as Record<string, unknown>;

  const cancelled = await h.app.request('/v1/tasks/' + String(queuedBody.id), { method: 'DELETE' });
  assert.equal(cancelled.status, 204);

  const late = await h.app.request('/v1/tasks/' + String(runningBody.id), { method: 'DELETE' });
  assert.equal(late.status, 400);
  assert.equal(((await late.json()) as Record<string, unknown>).code, 'invalid_request');

  h.fake.release();
  await settle();
  const finished = await h.app.request('/v1/tasks/' + String(runningBody.id), { method: 'DELETE' });
  assert.equal(finished.status, 400);
});

test('the run record carries the token meta and never the token', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  h.fake.release();
  const created = await h.app.request('/v1/tasks?wait=1', createBody({ type: 'fake' }));
  const body = (await created.json()) as Record<string, unknown>;
  const record = await h.app.request('/v1/runs/' + String(body.id));
  assert.equal(record.status, 200);
  const text = await record.text();
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.equal(typeof parsed.tokenLength, 'number');
  assert.equal(typeof parsed.tokenSha256Prefix, 'string');
  assert.equal(text.includes(TOKEN), false);
  assert.equal(parsed.token, undefined);

  const missing = await h.app.request('/v1/runs/tsk_missing');
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as Record<string, unknown>).code, 'not_found');
});

test('verify reports ok, a rejection and an unavailable verdict', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const ok = await h.app.request('/v1/verify', createBody({ token: TOKEN }));
  assert.equal(ok.status, 200);
  const okBody = (await ok.json()) as Record<string, unknown>;
  assert.equal(okBody.ok, true);
  assert.equal(okBody.available, true);
  assert.equal(okBody.reason, null);
  assert.equal(JSON.stringify(okBody).includes(TOKEN), false);

  h.fake.verifyOutcome = { ok: false, available: true, detail: { httpStatus: 200 } };
  const rejected = await h.app.request('/v1/verify', createBody({ token: TOKEN }));
  const rejectedBody = (await rejected.json()) as Record<string, unknown>;
  assert.equal(rejectedBody.ok, false);
  assert.equal(rejectedBody.reason, 'verify_rejected');

  h.fake.verifyOutcome = { ok: false, available: false, detail: { error: 'no verdict' } };
  const unavailable = await h.app.request('/v1/verify', createBody({ token: TOKEN }));
  const unavailableBody = (await unavailable.json()) as Record<string, unknown>;
  assert.equal(unavailableBody.available, false);
  assert.equal(unavailableBody.reason, 'verify_unavailable');

  const unknownField = await h.app.request('/v1/verify', createBody({ token: TOKEN, nope: 1 }));
  assert.equal(unknownField.status, 400);
  assert.equal(((await unknownField.json()) as Record<string, unknown>).code, 'invalid_request');
});

test('a service without verify cannot take a verify request', async (t) => {
  const h = harness({ services: [plainService()] });
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const response = await h.app.request('/v1/verify', createBody({ token: TOKEN }));
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as Record<string, unknown>).code, 'invalid_request');
});

test('health and stats answer with their documented shapes', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  h.fake.release();
  await h.app.request('/v1/tasks?wait=1', createBody({ type: 'fake' }));

  const health = await h.app.request('/v1/health');
  assert.equal(health.status, 200);
  const healthBody = (await health.json()) as Record<string, unknown>;
  assert.equal(healthBody.ok, true);
  assert.deepEqual(healthBody.services, ['fake']);
  assert.deepEqual(healthBody.queue, { browser: 0, analyze: 0 });
  assert.equal(typeof (healthBody.model as Record<string, unknown>).configured, 'boolean');

  const stats = await h.app.request('/v1/stats');
  assert.equal(stats.status, 200);
  const statsBody = (await stats.json()) as Record<string, unknown>;
  assert.equal(statsBody.records, 1);
  const byService = statsBody.byService as Record<string, { total: number }>;
  assert.equal(byService.fake.total, 1);
});

test('a bearer token is required when auth is on, except for health', async (t) => {
  const h = harness({ requireAuth: true, token: 'sekret' });
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const denied = await h.app.request('/v1/stats');
  assert.equal(denied.status, 401);
  const deniedBody = (await denied.json()) as Record<string, unknown>;
  assert.equal(deniedBody.code, 'unauthorized');
  assert.equal(deniedBody.retryable, false);

  const wrong = await h.app.request('/v1/stats', { headers: { Authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401);

  const allowed = await h.app.request('/v1/stats', {
    headers: { Authorization: 'Bearer sekret' }
  });
  assert.equal(allowed.status, 200);

  const health = await h.app.request('/v1/health');
  assert.equal(health.status, 200);
});

test('without a key, a request from another website is refused', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });
  const post = (origin?: string) =>
    h.app.request(
      'http://127.0.0.1:8787/v1/tasks',
      createBody({ type: 'fake' }, { 'Content-Type': 'text/plain', ...(origin ? { Origin: origin } : {}) })
    );

  for (const origin of ['https://example.com', 'http://127.0.0.1:3000', 'null']) {
    const refused = await post(origin);
    assert.equal(refused.status, 403, origin);
    assert.equal(((await refused.json()) as { code: string }).code, 'forbidden');
  }
  assert.equal(h.store.queueDepth().analyze, 0);

  assert.equal((await post('http://127.0.0.1:8787')).status, 202);
  assert.equal((await post()).status, 202);
});

test('without a key, only a local address reaches the API', async (t) => {
  const h = harness();
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });
  const status = async (host: string, route = '/v1/stats') => (await h.app.request(`http://${host}${route}`)).status;

  for (const host of ['127.0.0.1:8787', 'localhost:8787', '[::1]:8787', 'host.docker.internal:8787']) {
    assert.equal(await status(host), 200, host);
  }
  assert.equal(await status('example.com:8787'), 403);
  assert.equal(await status('localhost.example.com:8787'), 403);
  assert.equal(await status('example.com:8787', '/v1/health'), 200);
});

test('a valid key is enough from any origin and address', async (t) => {
  const h = harness({ requireAuth: true, token: 'secret-token' });
  t.after(async () => {
    await h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  const created = await h.app.request(
    'https://captain.example.com/v1/tasks',
    createBody({ type: 'fake' }, { Authorization: 'Bearer secret-token', Origin: 'https://example.com' })
  );
  assert.equal(created.status, 202);
});
