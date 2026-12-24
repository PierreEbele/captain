// The HTTP surface: one Hono app over the task store.
//
// The app owns the wire format and nothing else: it turns a request body into
// a store call, and a store view into a JSON response. It never runs a
// service, never computes a cost and never writes a record.
//
// Rules a route keeps:
//   - every error body is { code, message, retryable } and the status comes
//     from the code, so a client can branch on the code alone
//   - a task body is flat: "type" picks the service, every other field goes
//     to that service's strict schema
//   - no route logs, and no route writes a token, a key or an Authorization
//     header into a body, a header or a message
//   - the token reaches the client only in a terminal task body
//   - without a key, a request that a web page may have sent is refused
//
// Limits:
//   - in-process: the store is in memory, so a restart loses every task
//   - one browser at a time: the queue behind /v1/tasks is the store's, and
//     a /v1/verify that needs a browser waits in the same queue
//   - no CORS, no rate limit, no multi-tenancy: this is a local API

import { timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { config } from './config.js';
import { noopProgress, type Service, type ServiceEnv, type VerifyOutcome } from './contract.js';
import { AppError, toAppError, type ErrorCode } from './errors.js';
import { keyName } from './model/decisions.js';
import { defaultChoice, isReady } from './model/providers.js';
import type { Settings } from './settings.js';
import { computeStats, readRecords } from './stats.js';
import { describeIssues, type TaskStore, type TaskView } from './tasks.js';

export interface ApiOptions {
  services: Service[];
  store: TaskStore;
  /** Bearer token. When requireAuth is true, a request without it is 401. */
  token?: string;
  requireAuth: boolean;
  /** JSONL files /v1/stats reads. */
  statsFiles?: string[];
  /** What the web panel changed: API keys and disabled services. */
  settings?: Settings;
  /** The web panel, served under /panel with its own sign-in. */
  panel?: Hono;
}

/** The HTTP status each error code answers with. */
const STATUS_BY_CODE: Record<ErrorCode, ContentfulStatusCode> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  service_disabled: 403,
  rate_limited: 429,
  not_found: 404,
  gone: 410,
  conflict: 409,
  cancelled: 409,
  queue_timeout: 503,
  model_unavailable: 502,
  widget_unavailable: 502,
  proxy_unreachable: 502,
  verify_failed: 502,
  internal: 500
};

/** The longest a ?wait= may hold a request. */
const MAX_WAIT_SECONDS = 120;

const verifySchema = z
  .object({
    token: z.string().min(1),
    url: z.url().optional(),
    endpoint: z.url().optional(),
    corrupt: z.boolean().optional()
  })
  .strict();

/** The body of an error, in the one shape every failure uses. */
function errorBody(code: ErrorCode, message: string, retryable: boolean): Record<string, unknown> {
  return { code, message, retryable };
}

/** Seconds a client should wait before it polls again. */
function retryAfterSeconds(view: TaskView): number {
  return Math.max(1, Math.ceil((view.pollAfterMs ?? 2000) / 1000));
}

/** True only for exactly "Bearer <token>". Length-safe and timing-safe. */
function bearerMatches(header: string, token: string | undefined): boolean {
  if (!token) return false;
  const expected = Buffer.from('Bearer ' + token, 'utf8');
  const actual = Buffer.from(header, 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

/**
 * True for a name that only this machine can answer to. A website can point a
 * domain of its own at 127.0.0.1, but not an IP address or one of these names.
 */
function isLocalName(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === 'host.docker.internal') return true;
  return isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
}

/**
 * Refuses what a web page can send to an API that asks for no key: a POST from
 * another origin, and any request through a domain that resolves to this machine.
 */
function refuseWebPages(c: Context): void {
  const { host, hostname } = new URL(c.req.url);
  if (!isLocalName(hostname)) {
    throw new AppError('forbidden', 'without an API key, use 127.0.0.1 or localhost as the address');
  }
  const origin = c.req.header('Origin');
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host)) {
    throw new AppError('forbidden', 'requests from another website need an API key');
  }
}

/** The JSON body of a request, or an invalid_request error. */
async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    throw new AppError('invalid_request', 'the body could not be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AppError('invalid_request', 'the body is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AppError('invalid_request', 'the body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** The ?wait= in seconds, capped. Undefined when the parameter is absent. */
function parseWait(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new AppError('invalid_request', 'wait must be a number of seconds');
  }
  return Math.min(value, MAX_WAIT_SECONDS);
}

export function createApp(options: ApiOptions): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    const appError = toAppError(err);
    return c.json(errorBody(appError.code, appError.message, appError.retryable), STATUS_BY_CODE[appError.code]);
  });

  app.notFound((c) => c.json(errorBody('not_found', 'no such route', false), 404));

  // Auth: every route but the health check needs the bearer token or an API
  // key from the panel. The panel has its own sign-in. The
  // comparison is timing-safe because this is the only thing standing between
  // a non-loopback bind and an open solver.
  app.use('*', async (c, next) => {
    if (c.req.path === '/' || c.req.path === '/v1/health') return next();
    if (options.panel && (c.req.path === '/panel' || c.req.path.startsWith('/panel/'))) return next();
    if (!options.requireAuth && !options.settings?.read().requireKey) {
      refuseWebPages(c);
      return next();
    }
    const header = c.req.header('Authorization') ?? '';
    const key = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (!bearerMatches(header, options.token) && !(key && options.settings?.useKey(key))) {
      return c.json(errorBody('unauthorized', 'a valid bearer token is required', false), 401);
    }
    return next();
  });

  if (options.panel) {
    app.get('/', (c) => c.redirect('/panel/'));
    app.route('/panel', options.panel);
  }

  const enabled = (service: Service): boolean => !options.settings?.read().disabledServices.includes(service.id);

  // Create a task. The body is flat: "type" picks the service.
  app.post('/v1/tasks', async (c) => {
    const body = await readJsonObject(c);
    const type = body.type;
    if (typeof type !== 'string' || type.length === 0) {
      throw new AppError('invalid_request', 'the body needs a type');
    }
    const service = options.services.find((candidate) => candidate.id === type);
    if (!service) throw new AppError('invalid_request', 'unknown service: ' + type);

    if (!enabled(service)) throw new AppError('service_disabled', type + ' is turned off in the panel');

    const wait = parseWait(c.req.query('wait'));
    const { type: _type, ...input } = body;
    const view = options.store.create(service.id, input, {
      idempotencyKey: c.req.header('Idempotency-Key')
    });
    c.header('Location', '/v1/tasks/' + view.id);

    if (wait !== undefined) {
      const waited = await options.store.wait(view.id, wait * 1000);
      if (waited.status === 'pending') {
        c.header('Retry-After', String(retryAfterSeconds(waited)));
        return c.json(waited, 202);
      }
      return c.json(waited, 200);
    }
    if (view.status === 'pending') c.header('Retry-After', String(retryAfterSeconds(view)));
    return c.json(view, 202);
  });

  // Poll a task.
  app.get('/v1/tasks/:id', (c) => {
    const view = options.store.get(c.req.param('id'));
    if (view.status === 'pending') c.header('Retry-After', String(retryAfterSeconds(view)));
    return c.json(view, 200);
  });

  // Cancel a queued task.
  app.delete('/v1/tasks/:id', (c) => {
    options.store.cancel(c.req.param('id'));
    return c.body(null, 204);
  });

  // The full run record.
  app.get('/v1/runs/:id', (c) => c.json(options.store.record(c.req.param('id')), 200));

  // Replay a token into a target's own check.
  app.post('/v1/verify', async (c) => {
    const body = await readJsonObject(c);
    const parsed = verifySchema.safeParse(body);
    if (!parsed.success) throw new AppError('invalid_request', describeIssues(parsed.error));

    const service = options.services.find((candidate) => typeof candidate.verify === 'function');
    const verify = service?.verify?.bind(service);
    if (!service || !verify) {
      throw new AppError('invalid_request', 'no service can verify a token');
    }

    const check = async (): Promise<VerifyOutcome> => {
      const workDir = mkdtempSync(path.join(os.tmpdir(), 'captain-verify-'));
      const env: ServiceEnv = {
        signal: new AbortController().signal,
        progress: noopProgress,
        workDir,
        config
      };
      try {
        return await verify(parsed.data, env);
      } finally {
        try {
          rmSync(workDir, { recursive: true, force: true });
        } catch {
          // ignored on purpose
        }
      }
    };
    // A verify that drives a browser takes its turn in the browser pool.
    const outcome = service.requires.browser
      ? await options.store.runInPool(service, check)
      : await check();

    // The detail is the service's, minus any token it might carry.
    const detail = { ...outcome.detail };
    delete detail.token;
    const reason = outcome.ok ? null : outcome.available ? 'verify_rejected' : 'verify_unavailable';
    return c.json({ ok: outcome.ok, available: outcome.available, reason, detail }, 200);
  });

  // Statistics over the JSONL records.
  app.get('/v1/stats', (c) => {
    const { records } = readRecords(options.statsFiles ?? []);
    return c.json(computeStats(records), 200);
  });

  const modelReady = (): boolean => {
    if (options.settings) return isReady(options.settings, defaultChoice(options.settings).provider);
    const name = keyName();
    return !name || Boolean(process.env[name]);
  };

  // Liveness.
  app.get('/v1/health', (c) =>
    c.json(
      {
        ok: true,
        services: options.services.filter(enabled).map((service) => service.id),
        queue: options.store.queueDepth(),
        model: { configured: modelReady() }
      },
      200
    )
  );

  return app;
}
