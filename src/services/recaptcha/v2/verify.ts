// Replay a response token into a target's own verification check.
//
// Part of the recaptcha service.
//
// Two modes:
//   - page mode: open the page that hosts the check, put the token into the
//     hidden textarea, press the check button and watch the wire.
//   - endpoint mode: POST {"recaptchaToken": ...} straight to an endpoint.
//
// Limits:
//   - a token lives about two minutes and is single use, so a replay is never
//     retried here; a rejection cannot be told apart from expiry or from
//     consumption.
//   - the solvecaptcha demo does not verify on the server: its check reads a
//     flag the widget's own callback set. When no verification request shows
//     up on the wire that is reported as such, never guessed.
//   - the token is only ever held in memory. Nothing this module returns,
//     prints or writes holds the token or a substring of it longer than 8
//     characters.

import type { Page } from 'patchright';
import { launchSession, type BrowserSession } from '../../../core/browser.js';
import { config } from '../../../core/config.js';
import { assertPublicUrl, requestPublic } from '../../../core/outbound.js';

export interface ReplayOptions {
  // The token to replay. Passed in memory; this module never reads or writes
  // files.
  token: string;
  // The page that hosts the target's own check. Required for page mode.
  pageUrl?: string;
  // A direct verification endpoint. When given, endpoint mode is used
  // instead of page mode.
  endpoint?: string;
  // Run the browser headless. Default true.
  headless?: boolean;
  // Total budget for the run. Default config.replayTimeoutMs.
  timeoutMs?: number;
  // Label of the button that triggers the check. Default 'Check Captcha'.
  buttonText?: string;
  // Replace the token with a same-length string of A before sending it, so a
  // negative control can travel the same code path.
  corrupt?: boolean;
}

export interface ReplayResult {
  // True only when a verification response arrived with HTTP 200 and a body
  // saying success.
  ok: boolean;
  // False when no verdict could be read: the target does not verify at all,
  // or the check could not be reached. That is never a rejection.
  available: boolean;
  mode: 'page' | 'endpoint';
  httpStatus: number | null;
  // The response body, truncated to 300 characters. Never holds the token.
  responseBody: string | null;
  endpointHost: string | null;
  endpointPath: string | null;
  // Page mode only: whether the page rendered a success message. Null in
  // endpoint mode.
  pageConfirmed: boolean | null;
  corrupted: boolean;
  elapsedMs: number;
  // A bare, short message. Never a token, a key, a header or a query string.
  error: string | null;
  // The verification request as seen on the wire.
  requestMethod: string | null;
  // The request body with the token replaced by the placeholder.
  requestBody: string | null;
}

// The placeholder that stands in for the token everywhere.
const REDACTED = '[token]';
// A token substring of this length or more is never shown.
const MIN_WINDOW = 9;
// The response body is kept short.
const BODY_LIMIT = 300;
// The default label of the check button.
const DEFAULT_BUTTON_TEXT = 'Check Captcha';
// How long the page is given to render its verdict after the answer.
const RENDER_WAIT_MS = 5000;

// The text a page shows after a good token. The exact wording differs per
// demo, so a small set of markers is matched.
const SUCCESS_PATTERN = /passed\s+successfully|successfully\s+verified|verification\s+successful/i;
// The text a page shows after a bad token. Only used to stop waiting.
const FAILURE_PATTERN = /verification\s+failed|captcha\s+failed|invalid\s+(token|captcha)|expired|rejected/i;

// Removes the token and every substring of it longer than 8 characters from
// a string that is about to leave this module.
function redact(value: string, token: string): string {
  if (!value) return value;
  let out = value;
  if (token && out.includes(token)) out = out.split(token).join(REDACTED);
  if (token.length >= MIN_WINDOW) {
    for (let i = 0; i + MIN_WINDOW <= token.length; i++) {
      const window = token.slice(i, i + MIN_WINDOW);
      if (out.includes(window)) out = out.split(window).join(REDACTED);
    }
  }
  return out;
}

// The host and the path of a url. The query string is never reported.
function hostPath(url: string): { host: string; path: string } | null {
  try {
    const parsed = new URL(url);
    return { host: parsed.host, path: parsed.pathname };
  } catch {
    return null;
  }
}

// True when the body says the token was accepted.
function bodySaysSuccess(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && 'success' in parsed) {
      return (parsed as { success: unknown }).success === true;
    }
  } catch {
    // not json; fall through to the text check
  }
  return /"success"\s*:\s*true/i.test(body);
}

// A short, bare error message. Never a token.
function shortMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const first = message.split('\n')[0].trim();
  return first.length > 160 ? first.slice(0, 160) : first;
}

/** A result before the availability verdict is attached by replayToken. */
type ReplayDraft = Omit<ReplayResult, 'available'>;

// The only messages that mean a verdict was actually read and it said no.
// Everything else - no page url, no check button, no request on the wire, a
// transport fault, an invalid endpoint - means no verdict, so the run must
// not be recorded as a rejection.
const VERDICT_ERRORS = new Set(['verification was rejected', 'response did not report success']);

function baseResult(
  mode: 'page' | 'endpoint',
  corrupted: boolean,
  started: number
): ReplayDraft {
  return {
    ok: false,
    mode,
    httpStatus: null,
    responseBody: null,
    endpointHost: null,
    endpointPath: null,
    pageConfirmed: mode === 'page' ? false : null,
    corrupted,
    elapsedMs: Date.now() - started,
    error: null,
    requestMethod: null,
    requestBody: null
  };
}

// The token that is actually sent. The corrupt variant keeps the length so
// the request looks the same on the wire.
function wireToken(token: string, corrupt: boolean): string {
  return corrupt ? 'A'.repeat(token.length) : token;
}

// Endpoint mode.
//
// Node sends the request and not the browser request API: an endpoint mode run
// needs no page, no context and no browser, so the whole run stays cheap and
// the token never enters a renderer process. The trade-off is that a
// verification endpoint that needs the session cookies of the page it lives
// on cannot be reached this way; use page mode for those.
async function runEndpoint(
  endpoint: string,
  token: string,
  corrupted: boolean,
  started: number,
  timeoutMs: number
): Promise<ReplayDraft> {
  const result = baseResult('endpoint', corrupted, started);
  const target = hostPath(endpoint);
  if (!target) {
    result.error = 'invalid endpoint url';
    result.elapsedMs = Date.now() - started;
    return result;
  }
  result.endpointHost = target.host;
  result.endpointPath = target.path;
  result.requestMethod = 'POST';
  result.requestBody = redact(JSON.stringify({ recaptchaToken: token }), token).slice(0, BODY_LIMIT);

  try {
    const response = await requestPublic(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recaptchaToken: token }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    result.httpStatus = response.status;
    result.responseBody = redact(response.body, token).slice(0, BODY_LIMIT);
    result.ok = response.status === 200 && bodySaysSuccess(result.responseBody);
    if (!result.ok && result.error === null) {
      result.error = response.status === 200 ? 'response did not report success' : 'verification was rejected';
    }
  } catch (err) {
    result.error = 'endpoint request failed: ' + shortMessage(err);
  }

  result.elapsedMs = Date.now() - started;
  return result;
}

// The text of the rendered page.
async function pageText(page: Page): Promise<string> {
  try {
    return await page.evaluate(() => document.body?.innerText ?? '');
  } catch {
    return '';
  }
}

// Page mode.
//
// The token is put into the hidden textarea of the page and the check button
// is pressed. The verification request and its answer are read off the wire,
// so the verdict comes from the server and not from the page.
async function runPage(
  pageUrl: string,
  token: string,
  corrupted: boolean,
  started: number,
  timeoutMs: number,
  headless: boolean,
  buttonText: string
): Promise<ReplayDraft> {
  const result = baseResult('page', corrupted, started);
  const deadline = started + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());

  let session: BrowserSession | null = null;
  let sawRequest = false;

  try {
    await assertPublicUrl(pageUrl);
    session = await launchSession({ headless, viewport: { width: 1280, height: 800 } });
    const page = session.page;

    // The verification request is the one that carries the token.
    const isVerification = (req: { method(): string; postData(): string | null }): boolean =>
      req.method() === 'POST' && (req.postData() ?? '').includes('recaptchaToken');

    page.on('request', (req) => {
      if (!isVerification(req)) return;
      const post = req.postData() ?? '';
      const target = hostPath(req.url());
      sawRequest = true;
      result.requestMethod = req.method();
      result.requestBody = redact(post, token).slice(0, BODY_LIMIT);
      if (target) {
        result.endpointHost = target.host;
        result.endpointPath = target.path;
      }
    });

    page.on('response', (res) => {
      if (!isVerification(res.request())) return;
      const target = hostPath(res.url());
      if (target) {
        result.endpointHost = target.host;
        result.endpointPath = target.path;
      }
      result.httpStatus = res.status();
      res
        .text()
        .then((text) => {
          result.responseBody = redact(text, token).slice(0, BODY_LIMIT);
        })
        .catch(() => {
          if (result.responseBody === null) result.responseBody = '';
        });
    });

    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });

    // The field has to be there; it is never fabricated.
    await page.waitForSelector('textarea[name="g-recaptcha-response"]', {
      state: 'attached',
      timeout: remaining()
    });

    await page.evaluate((value) => {
      const field = document.querySelector('textarea[name="g-recaptcha-response"]') as HTMLTextAreaElement | null;
      if (!field) return;
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }, token);

    const button = page.getByRole('button', { name: new RegExp(escapeRegExp(buttonText), 'i') });
    const count = await button.count();
    if (count === 0) {
      result.error = 'check button not found';
      result.elapsedMs = Date.now() - started;
      return result;
    }
    await button.first().click({ timeout: remaining() });

    // Wait for the answer of the verification request.
    const deadline2 = Math.min(deadline, Date.now() + RENDER_WAIT_MS);
    while (Date.now() < deadline2 && result.httpStatus === null) {
      await page.waitForTimeout(200);
    }

    // Give the page a moment to render its verdict.
    const renderDeadline = Math.min(deadline, Date.now() + RENDER_WAIT_MS);
    while (Date.now() < renderDeadline) {
      const text = await pageText(page);
      if (SUCCESS_PATTERN.test(text)) {
        result.pageConfirmed = true;
        break;
      }
      if (FAILURE_PATTERN.test(text)) break;
      await page.waitForTimeout(200);
    }

    // The response body is read asynchronously. Give it a moment to land, so
    // a good token is never reported as rejected just because the body was
    // still in flight when the status arrived.
    const bodyDeadline = Math.min(deadline, Date.now() + 2000);
    while (Date.now() < bodyDeadline && result.responseBody === null) {
      await page.waitForTimeout(100);
    }

    if (!sawRequest) {
      result.error = 'no verification request was observed on the wire';
    } else if (result.httpStatus === null) {
      result.error = 'no verification response arrived';
    } else if (result.httpStatus === 200 && bodySaysSuccess(result.responseBody ?? '')) {
      result.ok = true;
    } else if (result.error === null) {
      result.error = 'verification was rejected';
    }
  } catch (err) {
    result.error = shortMessage(err);
  } finally {
    if (session) {
      await session.close();
    }
  }

  result.elapsedMs = Date.now() - started;
  return result;
}

// Escapes a string for use inside a regular expression.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Replays one token and reports the verdict. The token is never retried.
export async function replayToken(options: ReplayOptions): Promise<ReplayResult> {
  const draft = await runReplay(options);
  return { ...draft, available: draft.ok || VERDICT_ERRORS.has(draft.error ?? '') };
}

async function runReplay(options: ReplayOptions): Promise<ReplayDraft> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? config.replayTimeoutMs;
  const headless = options.headless ?? true;
  const buttonText = options.buttonText ?? DEFAULT_BUTTON_TEXT;
  const corrupted = options.corrupt === true;
  const token = wireToken(options.token, corrupted);
  const mode: 'page' | 'endpoint' = options.endpoint ? 'endpoint' : 'page';

  if (!options.token) {
    const empty = baseResult(mode, corrupted, started);
    empty.error = 'empty token';
    return empty;
  }

  if (mode === 'endpoint' && options.endpoint) {
    return runEndpoint(options.endpoint, token, corrupted, started, timeoutMs);
  }

  if (!options.pageUrl) {
    const missing = baseResult('page', corrupted, started);
    missing.error = 'page mode needs a page url';
    return missing;
  }

  return runPage(options.pageUrl, token, corrupted, started, timeoutMs, headless, buttonText);
}
