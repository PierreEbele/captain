// The GeeTest v4 service: a live slide solve in a real browser.
//
// The service starts the local widget proxy, opens a captain page that runs the
// GeeTest widget under the target hostname, solves the slide (solve.ts), and
// optionally sends the result to the target's own check. Analysis of a single
// image without a browser stays in the geetest-v4-slider-analysis service.
//
// Limits:
//   - slide challenges only (riskType defaults to "slide")
//   - the token is the widget's validate data as JSON (lot_number,
//     captcha_output, pass_token, gen_time): what a site's backend sends to
//     GeeTest with its secret key. The detail never carries it
//   - verifyEndpoint is called as GeeTest's demo does: GET with the validate
//     fields and captcha_id as query parameters, success when the JSON says
//     result "success" or success true

import { z } from 'zod';
import type { OutcomeStatus, Reason, Service, ServiceEnv, ServiceOutcome } from '../../../../core/contract.js';
import { AppError } from '../../../../core/errors.js';
import { requestPublic } from '../../../../core/outbound.js';
import { isHostname, proxyAttempts, startWidgetProxy, type WidgetProxy } from '../../../../core/proxy.js';
import { tokenMeta } from '../../../../core/records.js';
import { geetestPageHtml, openGeetestPage, type GeetestPage } from './page.js';
import { solveSlide, type SlideSolveResult } from './solve.js';

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

const geetestInputSchema = z
  .object({
    captchaId: z.string().regex(/^[0-9a-f]{32}$/, 'captchaId is not a GeeTest v4 captcha id'),
    domain: z.string().trim().toLowerCase().optional(),
    url: z.url({ protocol: /^https?$/ }).optional(),
    riskType: z.string().regex(/^[a-z_]{1,32}$/, 'riskType is not a GeeTest risk type').optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    verifyEndpoint: z.url().optional(),
    proxy: z.url().optional(),
    userAgent: z.string().optional(),
    pace: z.number().positive().max(4).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    const fromUrl = value.url ? hostOf(value.url) : undefined;
    const domain = value.domain ?? fromUrl;
    if (domain === undefined) ctx.addIssue({ code: 'custom', path: ['domain'], message: 'domain or url is required' });
    else if (value.domain !== undefined && fromUrl !== undefined && value.domain !== fromUrl) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: 'url does not match domain' });
    } else if (!isHostname(domain)) {
      ctx.addIssue({ code: 'custom', path: ['domain'], message: 'domain is not a valid hostname' });
    }
  })
  .transform(({ url, domain, ...rest }) => ({ ...rest, domain: (domain ?? hostOf(url as string)) as string }));

export type GeetestInput = z.infer<typeof geetestInputSchema>;

function shortMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > 200 ? message.slice(0, 200) + '...' : message;
}

/** Sends the validate data to the target's check, GeeTest-demo style. */
export async function verifyValidate(
  endpoint: string,
  captchaId: string,
  validate: string,
  timeoutMs: number
): Promise<{ ok: boolean; httpStatus: number | null; responseBody: string | null; error: string | null }> {
  const url = new URL(endpoint);
  const fields = JSON.parse(validate) as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, String(value));
  url.searchParams.set('captcha_id', captchaId);
  try {
    const { status, body } = await requestPublic(url, { signal: AbortSignal.timeout(timeoutMs) });
    let ok = false;
    // Only the verdict is kept: GeeTest's demo echoes the caller's IP, user
    // agent and timezone, which must not reach a run record.
    let responseBody: string | null = null;
    try {
      const parsed = JSON.parse(body) as { result?: unknown; reason?: unknown; success?: unknown };
      ok = parsed.result === 'success' || parsed.success === true;
      responseBody = JSON.stringify({ result: parsed.result, reason: parsed.reason, success: parsed.success });
    } catch {
      ok = false;
    }
    return { ok: status >= 200 && status < 300 && ok, httpStatus: status, responseBody, error: null };
  } catch (err) {
    return { ok: false, httpStatus: null, responseBody: null, error: shortMessage(err) };
  }
}

export const geetestV4Service: Service<GeetestInput> = {
  id: 'geetest-v4-slider',
  kind: 'solve',
  requires: { browser: true, model: true },
  input: geetestInputSchema,
  async run(input: GeetestInput, env: ServiceEnv): Promise<ServiceOutcome> {
    if (env.signal.aborted) throw new AppError('cancelled', 'the geetest run was cancelled');
    env.progress.phase('solving');
    const riskType = input.riskType ?? 'slide';
    const detail: Record<string, unknown> = {
      domain: input.domain,
      captchaId: input.captchaId,
      riskType,
      attempts: [],
      verification: null
    };

    let proxy: WidgetProxy | null = null;
    let widget: GeetestPage | null = null;
    let solved: SlideSolveResult;
    try {
      let lastError: unknown;
      let used = 0;
      for (const upstream of proxyAttempts(input.proxy, env.config.widgetRetries)) {
        if (env.signal.aborted) throw new AppError('cancelled', 'the geetest run was cancelled');
        used += 1;
        try {
          proxy = await startWidgetProxy({
            targetHost: input.domain,
            page: geetestPageHtml(input.captchaId, riskType),
            port: 0,
            certDir: env.config.widgetCertDir,
            upstreamProxy: upstream
          });
        } catch (err) {
          throw new AppError('proxy_unreachable', 'widget proxy did not start: ' + shortMessage(err));
        }
        try {
          widget = await openGeetestPage({
            targetHost: input.domain,
            proxyPort: proxy.port,
            headless: env.config.headless,
            viewport: env.config.viewport,
            userAgent: input.userAgent,
            timeoutMs: env.config.widgetTimeoutMs
          });
          break;
        } catch (err) {
          lastError = err;
          await proxy.close();
          proxy = null;
        }
      }
      detail.widgetAttempts = used;
      if (!widget) {
        throw new AppError(
          'widget_unavailable',
          'widget page did not load after ' + used + ' attempt(s): ' + shortMessage(lastError)
        );
      }
      solved = await solveSlide({ widget, maxAttempts: input.maxAttempts, signal: env.signal, pace: input.pace });
    } finally {
      if (widget) detail.teardown = await widget.close();
      if (proxy) await proxy.close();
    }

    detail.attempts = solved.attempts;
    if (solved.error) detail.error = solved.error;

    let token: string | null = solved.validate;
    let status: OutcomeStatus;
    let reason: Reason | undefined;
    if (solved.outcome === 'success' && token) status = 'success';
    else if (solved.outcome === 'attempts_exhausted') {
      status = 'fail';
      reason = 'rounds_exhausted';
    } else if (solved.outcome === 'unsupported') {
      status = 'fail';
      reason = 'no_grid';
    } else if (solved.outcome === 'cancelled') {
      status = 'error';
      reason = 'cancelled';
    } else {
      status = 'error';
      reason = 'internal';
    }
    detail.tokenMeta = tokenMeta(token);

    if (token && input.verifyEndpoint) {
      env.progress.phase('verifying');
      const verified = await verifyValidate(input.verifyEndpoint, input.captchaId, token, env.config.replayTimeoutMs);
      detail.verification = { available: true, ...verified, endpointHost: new URL(input.verifyEndpoint).host };
      if (!verified.ok) {
        status = verified.httpStatus === null ? 'error' : 'fail';
        reason = verified.httpStatus === null ? 'verify_failed' : 'verify_rejected';
        token = null;
      }
    }

    return { status, token, reason, usage: solved.usage, detail };
  }
};
