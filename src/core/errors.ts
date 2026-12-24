// Error vocabulary shared by every layer.
//
// A service throws AppError for anything that is not "the challenge was
// attempted and not solved" - that case is a ServiceOutcome with status 'fail'
// (see core/contract.ts). The API layer turns an AppError into status 'error'
// plus the matching reason, so no service ever builds a response itself.
//
// Limits:
//   - a message must be short and free of secrets. core/records.ts redacts
//     what it can, but a message that embeds a token is a bug, not a redaction
//     problem.
//   - retryable is a hint for the caller, not a retry loop. Retry policy lives
//     in the module that owns the failing call.

export type ErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'gone'
  | 'service_disabled'
  | 'rate_limited'
  | 'conflict'
  | 'queue_timeout'
  | 'model_unavailable'
  | 'widget_unavailable'
  | 'proxy_unreachable'
  | 'verify_failed'
  | 'cancelled'
  | 'internal';

export interface AppErrorOptions {
  retryable?: boolean;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

/** Wraps anything unknown into an AppError, preserving one that already is. */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.length > 200 ? raw.slice(0, 200) + '...' : raw;
  return new AppError('internal', message, { cause: err });
}
