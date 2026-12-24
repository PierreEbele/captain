// The task store: the in-process engine behind the HTTP API.
//
// It creates a task, queues it, runs it through a service, keeps the run
// record and expires both after a retention window. It knows nothing about
// HTTP: the app layer turns a TaskView into a response.
//
// Rules:
//   - one task, one run, one record. A task runs exactly once, even when the
//     client polls it or retries the create
//   - the token reaches the view only once the task is terminal, and the
//     record only as its length and a sha256 prefix
//   - a waiter is resolved by a terminal task or by its own timeout, never by
//     a progress event: a long poll that returned on every round would be
//     useless to a client that is waiting for a token
//
// Limits:
//   - in-process and in memory: a restart loses every task, and the store is
//     not shared between processes
//   - config.browserConcurrency browsers at once (1 by default); the
//     browserless services run up to config.analyzeConcurrency at once
//   - an expired task leaves a small tombstone behind, so a late poll
//     answers 410 Gone instead of 404 Not Found; the tombstone is itself
//     dropped after another retention window, and then the id is a 404
//   - a record that cannot be written does not fail the task: the in-memory
//     record keeps a recordWriteError note and the task still ends
//   - close() waits at most closeTimeoutMs for running tasks, so their
//     records are written; whatever is still running after that is abandoned
//   - an Idempotency-Key is bound to the service and the input it first came
//     with; the same key with another input is a 409
//   - the scratch directory of a finished task is removed; the record is what
//     survives, not the crops

import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Reason, Service, ServiceEnv, ServiceOutcome } from './contract.js';
import { config } from './config.js';
import { AppError, toAppError } from './errors.js';
import { withModel, type ModelTarget } from './model/decisions.js';
import { appendRecord, redactValue, runRecord } from './records.js';
import { emptyUsage, type Usage } from './usage.js';

export type TaskStatus = 'pending' | 'success' | 'fail' | 'error';
export type TaskPhase = 'queued' | 'solving' | 'verifying';

/** A reason a task can report. Same vocabulary as core/contract.ts. */
export type TaskReason = Reason;

export interface TaskView {
  id: string;
  status: TaskStatus;
  /** Present while pending. */
  phase?: TaskPhase;
  /** Present while pending: how long a client should wait before polling again. */
  pollAfterMs?: number;
  /** Present while pending and once a round has started. */
  round?: number;
  maxRounds?: number;
  /** Present once terminal. */
  token?: string | null;
  reason?: TaskReason;
  /** USD, from usage.cost. Present once terminal. */
  estimatedCost?: number;
  /** Solve wall clock in milliseconds, from the start of the run (0 if it never started). Present once terminal. */
  latency?: number;
}

export interface TaskStoreOptions {
  services: Service[];
  /** ms a terminal task and its record are kept. Default config.taskRetentionMs. */
  retentionMs?: number;
  /** ms a queued task may wait before it fails with reason 'queue_timeout'. Default config.queueTimeoutMs. */
  queueTimeoutMs?: number;
  /** How many browserless services may run at once. Default config.analyzeConcurrency. */
  analyzeConcurrency?: number;
  /** How many browser services may run at once. Default config.browserConcurrency. */
  browserConcurrency?: number;
  /** Where a service's run records are appended. Default: config.outDir + '/runs.jsonl'. */
  recordPathFor?: (service: Service) => string;
  /** ms close() waits for running tasks to finish. Default 10000. */
  closeTimeoutMs?: number;
  /** Fills in what the caller left out, such as the default proxy. Runs after the idempotency check. */
  withDefaults?: (service: Service, input: unknown) => unknown;
  /** The model a service's task uses, read when the task starts. Default: the environment's. */
  modelFor?: (service: Service) => ModelTarget;
  /** Injectable clock in ms, for tests. Default Date.now. */
  now?: () => number;
}

export interface TaskStore {
  /** Creates a task and queues it. Throws AppError('invalid_request') for an unknown service id and AppError('conflict') for a reused idempotency key with another input. */
  create(serviceId: string, input: unknown, options?: { idempotencyKey?: string }): TaskView;
  /** The polling view. Throws AppError('not_found') for an unknown id and AppError('gone') once expired. */
  get(id: string): TaskView;
  /** The full run record, in the shape runRecord() writes. Same not_found / gone errors. */
  record(id: string): Record<string, unknown>;
  /** Cancels a queued task. Throws AppError('invalid_request') when the task is no longer queued. */
  cancel(id: string): void;
  /** Resolves when the task is terminal, or with the pending view after timeoutMs. */
  wait(id: string, timeoutMs: number): Promise<TaskView>;
  /** Runs fn in the service's pool, behind its tasks and within its limit. Resolves with fn's result. */
  runInPool<T>(service: Service, fn: () => Promise<T>): Promise<T>;
  /** Aborts every task, clears the timers and waits (bounded) for the running ones to finish. */
  close(): Promise<void>;
  /** The tasks that are queued or running, without their input. */
  active(): ActiveTask[];
  /** How many tasks are queued or running, per pool. */
  queueDepth(): { browser: number; analyze: number };
}

export interface ActiveTask {
  id: string;
  service: string;
  phase: TaskPhase;
  round?: number;
  maxRounds?: number;
  createdAt: number;
}

interface Waiter {
  timer: NodeJS.Timeout;
  resolve: (view: TaskView) => void;
}

interface Task {
  id: string;
  service: Service;
  input: unknown;
  idempotencyKey?: string;
  status: TaskStatus;
  phase: TaskPhase;
  round?: number;
  maxRounds?: number;
  token?: string | null;
  reason?: TaskReason;
  usage: Usage;
  cost?: number;
  latency?: number;
  record?: Record<string, unknown>;
  /** The id of the model it ran with. */
  model?: string;
  createdAt: number;
  finishedAt?: number;
  queuedAt: number;
  startedAt?: number;
  abort: AbortController;
  waiters: Waiter[];
}

/** The zod issue fields this module reads, narrowed away from the zod internals. */
interface Issue {
  code?: string;
  path: PropertyKey[];
  expected?: string;
  keys?: string[];
}

const BROWSER_POOL = 'browser';
const ANALYZE_POOL = 'analyze';

/** An unguessable 128-bit id. */
function newId(): string {
  let value = 0n;
  for (const byte of randomBytes(16)) value = (value << 8n) | BigInt(byte);
  return 'tsk_' + value.toString(36);
}

/** A stable fingerprint of a service id and its raw input: object keys are sorted. */
function fingerprint(serviceId: string, input: unknown): string {
  const canonical = JSON.stringify(input, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : value
  );
  return createHash('sha256')
    .update(serviceId + '\n' + (canonical ?? 'null'))
    .digest('hex');
}

/** The reason an error code maps to; anything unknown is 'internal'. */
function reasonForCode(code: string): TaskReason {
  switch (code) {
    case 'model_unavailable':
      return 'model_unavailable';
    case 'widget_unavailable':
      return 'widget_unavailable';
    case 'proxy_unreachable':
      return 'proxy_unreachable';
    case 'queue_timeout':
      return 'queue_timeout';
    case 'verify_failed':
      return 'verify_failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'internal';
  }
}

/** A validation message that names the field and never quotes a value. */
export function describeIssues(error: { issues: unknown[] }): string {
  const issues = error.issues as Issue[];
  const parts = issues.map((issue) => {
    if (issue.code === 'unrecognized_keys') {
      const keys = issue.keys ?? [];
      return keys.length > 0 ? `unknown field: ${keys.join(', ')}` : 'unknown field';
    }
    const field = issue.path.map((part) => String(part)).join('.');
    return `${field || 'request'}: ${describeIssue(issue)}`;
  });
  return parts.join('; ');
}

function describeIssue(issue: Issue): string {
  switch (issue.code) {
    case 'invalid_type':
      return `expected ${issue.expected ?? 'another type'}`;
    case 'too_small':
      return 'too small';
    case 'too_big':
      return 'too big';
    case 'not_multiple_of':
      return 'not a multiple';
    case 'invalid_format':
      return 'invalid format';
    default:
      return 'invalid value';
  }
}

export function createTaskStore(options: TaskStoreOptions): TaskStore {
  const serviceById = new Map(options.services.map((service) => [service.id, service]));
  const retentionMs = options.retentionMs ?? config.taskRetentionMs;
  const queueTimeoutMs = options.queueTimeoutMs ?? config.queueTimeoutMs;
  const analyzeConcurrency = Math.max(1, options.analyzeConcurrency ?? config.analyzeConcurrency);
  const browserConcurrency = Math.max(1, options.browserConcurrency ?? config.browserConcurrency);
  const recordPathFor =
    options.recordPathFor ?? ((): string => path.join(config.outDir, 'runs.jsonl'));
  const now = options.now ?? Date.now;

  const tasks = new Map<string, Task>();
  const expired = new Map<string, { view: TaskView; at: number }>();
  const idempotency = new Map<string, { id: string; hash: string }>();
  // Queued pool jobs (runInPool), by the id they hold in the pool queue.
  const jobs = new Map<string, () => Promise<void>>();
  // Everything running right now, so close() can wait for it.
  const inflight = new Set<Promise<void>>();
  const closeTimeoutMs = options.closeTimeoutMs ?? 10_000;

  const pools: Record<string, Pool> = {
    [BROWSER_POOL]: { limit: browserConcurrency, queue: [], running: new Set<string>() },
    [ANALYZE_POOL]: { limit: analyzeConcurrency, queue: [], running: new Set<string>() }
  };

  let closed = false;

  function poolFor(service: Service): Pool {
    return service.requires.browser ? pools[BROWSER_POOL] : pools[ANALYZE_POOL];
  }

  /** The polling view of a task. Terminal tasks carry the token, cost and latency. */
  function view(task: Task): TaskView {
    const out: TaskView = { id: task.id, status: task.status };
    if (task.status === 'pending') {
      out.phase = task.phase;
      out.pollAfterMs = task.phase === 'verifying' ? 1000 : 2000;
      if (task.round !== undefined) out.round = task.round;
      if (task.maxRounds !== undefined) out.maxRounds = task.maxRounds;
      return out;
    }
    out.token = task.token ?? null;
    if (task.reason !== undefined) out.reason = task.reason;
    out.estimatedCost = task.cost ?? 0;
    out.latency = task.latency ?? 0;
    return out;
  }

  /** Wakes every waiter of a task. Only a terminal task gets here. */
  function notify(task: Task): void {
    if (task.status === 'pending') return;
    const waiters = task.waiters.splice(0, task.waiters.length);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(view(task));
    }
  }

  /** Writes the one record of a task and keeps it in memory. */
  function writeRecord(
    task: Task,
    status: 'success' | 'fail' | 'error',
    reason: TaskReason | undefined,
    token: string | null,
    usage: Usage,
    detail: Record<string, unknown>
  ): void {
    const record = runRecord({
      service: task.service.id,
      status,
      reason: reason ?? null,
      token,
      usage,
      latencyMs: task.latency ?? 0,
      detail,
      extra: { id: task.id, ...(task.model ? { model: task.model } : {}) }
    });
    task.record = record;
    // A record that cannot be written must not keep the task from ending.
    try {
      appendRecord(recordPathFor(task.service), record);
    } catch (err) {
      record.recordWriteError = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }

  /** Makes a task terminal, writes its record and wakes its waiters. */
  function finish(
    task: Task,
    status: 'success' | 'fail' | 'error',
    reason: TaskReason | undefined,
    token: string | null,
    usage: Usage,
    detail: Record<string, unknown>
  ): void {
    if (task.status !== 'pending') return;
    task.status = status;
    task.reason = reason;
    task.token = token;
    task.usage = usage;
    task.cost = usage.cost;
    task.finishedAt = now();
    task.latency = task.startedAt === undefined ? 0 : task.finishedAt - task.startedAt;
    writeRecord(task, status, reason, token, usage, detail);
    notify(task);
    pump(poolFor(task.service));
  }

  /** Starts as many queued tasks as the pool has room for. */
  function pump(pool: Pool): void {
    if (closed) return;
    while (pool.running.size < pool.limit && pool.queue.length > 0) {
      const id = pool.queue.shift();
      if (id === undefined) break;
      const job = jobs.get(id);
      if (job) {
        jobs.delete(id);
        pool.running.add(id);
        const running = job().finally(() => {
          pool.running.delete(id);
          inflight.delete(running);
          pump(pool);
        });
        inflight.add(running);
        continue;
      }
      const task = tasks.get(id);
      if (!task || task.status !== 'pending') continue;
      if (now() - task.queuedAt > queueTimeoutMs) {
        pool.queue = pool.queue.filter((queued) => queued !== id);
        finish(task, 'error', 'queue_timeout', null, emptyUsage(), {
          error: `queued for more than ${queueTimeoutMs} ms`
        });
        continue;
      }
      const running = execute(task, pool).finally(() => inflight.delete(running));
      inflight.add(running);
    }
  }

  /** Runs one task through its service. */
  async function execute(task: Task, pool: Pool): Promise<void> {
    pool.running.add(task.id);
    task.startedAt = now();
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'captain-task-'));
    const env: ServiceEnv = {
      signal: task.abort.signal,
      progress: {
        phase(name) {
          task.phase = name;
        },
        round(current, max) {
          task.round = current;
          task.maxRounds = max;
        }
      },
      workDir,
      config
    };
    try {
      const target = task.service.requires.model ? options.modelFor?.(task.service) : undefined;
      task.model = target?.model;
      const outcome: ServiceOutcome = await withModel(target, () => task.service.run(task.input, env));
      finish(task, outcome.status, outcome.reason, outcome.token ?? null, outcome.usage, outcome.detail);
    } catch (err) {
      const appError = toAppError(err);
      finish(task, 'error', reasonForCode(appError.code), null, emptyUsage(), {
        error: appError.message.slice(0, 200)
      });
    } finally {
      pool.running.delete(task.id);
      // A leftover scratch directory is not worth failing a finished run over.
      try {
        // CAPTAIN_KEEP_WORKDIR=1 keeps the scratch directory, which is where the
        // round images are written. It is for looking at a run, not for use.
        if (process.env.CAPTAIN_KEEP_WORKDIR !== '1') rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignored on purpose
      }
      pump(pool);
    }
  }

  /** Expires the old tasks and times out the tasks that waited too long. */
  function sweep(): void {
    const at = now();
    for (const task of [...tasks.values()]) {
      if (task.finishedAt === undefined) continue;
      if (at - task.finishedAt <= retentionMs) continue;
      forget(task);
    }
    for (const [id, tombstone] of [...expired]) {
      if (at - tombstone.at > retentionMs) expired.delete(id);
    }
    for (const pool of Object.values(pools)) {
      const stuck = pool.queue.filter((id) => {
        const task = tasks.get(id);
        return task !== undefined && at - task.queuedAt > queueTimeoutMs;
      });
      if (stuck.length === 0) continue;
      pool.queue = pool.queue.filter((id) => !stuck.includes(id));
      for (const id of stuck) {
        const task = tasks.get(id);
        if (!task) continue;
        finish(task, 'error', 'queue_timeout', null, emptyUsage(), {
          error: `queued for more than ${queueTimeoutMs} ms`
        });
      }
    }
  }

  /** Drops a finished task, keeping a tombstone so a late poll answers 410. */
  function forget(task: Task): void {
    tasks.delete(task.id);
    const gone = view(task);
    gone.token = null;
    expired.set(task.id, { view: gone, at: now() });
    if (task.idempotencyKey !== undefined) idempotency.delete(task.idempotencyKey);
  }

  const sweeper = setInterval(sweep, 1000);
  sweeper.unref();

  /** The task behind an id, or the error the caller should see. */
  function require(id: string): Task {
    const task = tasks.get(id);
    if (!task) {
      if (expired.has(id)) throw new AppError('gone', 'the task has expired');
      throw new AppError('not_found', 'no such task');
    }
    if (task.finishedAt !== undefined && now() - task.finishedAt > retentionMs) {
      forget(task);
      throw new AppError('gone', 'the task has expired');
    }
    return task;
  }

  return {
    create(serviceId: string, input: unknown, opts?: { idempotencyKey?: string }): TaskView {
      const service = serviceById.get(serviceId);
      if (!service) throw new AppError('invalid_request', `unknown service: ${serviceId}`);

      const key = opts?.idempotencyKey;
      const hash = key === undefined ? '' : fingerprint(serviceId, input);
      if (key !== undefined) {
        const seen = idempotency.get(key);
        if (seen !== undefined) {
          const task = tasks.get(seen.id);
          if (task) {
            if (seen.hash !== hash) {
              throw new AppError('conflict', 'the Idempotency-Key was used with another request');
            }
            return view(task);
          }
          idempotency.delete(key);
        }
      }

      const parsed = service.input.safeParse(options.withDefaults?.(service, input) ?? input);
      if (!parsed.success) {
        throw new AppError('invalid_request', describeIssues(parsed.error));
      }

      const task: Task = {
        id: newId(),
        service,
        input: parsed.data,
        idempotencyKey: key,
        status: 'pending',
        phase: 'queued',
        usage: emptyUsage(),
        createdAt: now(),
        queuedAt: now(),
        abort: new AbortController(),
        waiters: []
      };
      tasks.set(task.id, task);
      if (key !== undefined) idempotency.set(key, { id: task.id, hash });

      // The view of a fresh task is the state at creation, before the service
      // can report its first phase.
      const created = view(task);
      const pool = poolFor(service);
      pool.queue.push(task.id);
      pump(pool);
      return created;
    },

    get(id: string): TaskView {
      sweep();
      return view(require(id));
    },

    record(id: string): Record<string, unknown> {
      sweep();
      const task = require(id);
      if (!task.record) throw new AppError('not_found', 'the task has no record yet');
      return redactValue(task.record) as Record<string, unknown>;
    },

    cancel(id: string): void {
      const task = require(id);
      if (task.status !== 'pending' || task.startedAt !== undefined) {
        throw new AppError('invalid_request', 'the task is no longer queued');
      }
      const pool = poolFor(task.service);
      pool.queue = pool.queue.filter((queued) => queued !== task.id);
      finish(task, 'error', 'cancelled', null, emptyUsage(), { error: 'cancelled while queued' });
    },

    async wait(id: string, timeoutMs: number): Promise<TaskView> {
      sweep();
      const task = require(id);
      if (task.status !== 'pending') return view(task);
      return new Promise<TaskView>((resolve) => {
        const timer = setTimeout(() => {
          const index = task.waiters.indexOf(waiter);
          if (index >= 0) task.waiters.splice(index, 1);
          resolve(view(task));
        }, timeoutMs);
        timer.unref();
        const waiter: Waiter = { timer, resolve };
        task.waiters.push(waiter);
      });
    },

    runInPool<T>(service: Service, fn: () => Promise<T>): Promise<T> {
      const pool = poolFor(service);
      return new Promise<T>((resolve, reject) => {
        const id = 'job_' + newId();
        jobs.set(id, async () => {
          try {
            resolve(await fn());
          } catch (err) {
            reject(err);
          }
        });
        pool.queue.push(id);
        pump(pool);
      });
    },

    async close(): Promise<void> {
      closed = true;
      clearInterval(sweeper);
      for (const task of tasks.values()) {
        if (task.status === 'pending') task.abort.abort();
        const waiters = task.waiters.splice(0, task.waiters.length);
        for (const waiter of waiters) {
          clearTimeout(waiter.timer);
          waiter.resolve(view(task));
        }
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, closeTimeoutMs);
      });
      await Promise.race([Promise.allSettled([...inflight]), timeout]);
      clearTimeout(timer);
    },

    active(): ActiveTask[] {
      return [...tasks.values()]
        .filter((task) => task.status === 'pending')
        .map(({ id, service, phase, round, maxRounds, createdAt }) => ({ id, service: service.id, phase, round, maxRounds, createdAt }));
    },

    queueDepth(): { browser: number; analyze: number } {
      return {
        browser: pools[BROWSER_POOL].queue.length + pools[BROWSER_POOL].running.size,
        analyze: pools[ANALYZE_POOL].queue.length + pools[ANALYZE_POOL].running.size
      };
    }
  };
}

interface Pool {
  limit: number;
  queue: string[];
  running: Set<string>;
}
