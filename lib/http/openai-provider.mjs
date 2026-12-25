// One client prevents relay and gate transports from disagreeing on failures.

import { httpFailureCode } from '../gate/failure.mjs';
import { httpIdleTimeoutMs, isGateDisabled } from '../gate/env.mjs';
import { postClassifiedJson, postClassifiedStream, providerError, transportDetail } from './transport.mjs';

export function defaultUsage(json) {
  const usage = json?.usage || {};
  return {
    input: usage.prompt_tokens || 0,
    output: usage.completion_tokens || 0,
    cacheRead: usage?.prompt_tokens_details?.cached_tokens || 0,
  };
}

export function deepseekUsage(json) {
  const usage = json?.usage || {};
  let cached = usage?.prompt_tokens_details?.cached_tokens || 0;
  if (!cached) cached = usage?.prompt_cache_hit_tokens || 0;
  return {
    input: usage.prompt_tokens || 0,
    output: usage.completion_tokens || 0,
    cacheRead: cached,
  };
}

// The text of one delta or message: a string, or the array-of-parts form in
// which only text parts are the answer.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text').map((part) => String(part?.text ?? '')).join('');
}

// A stream sends `usage: null` on every chunk that has none, so only a
// non-empty object counts as the provider having reported usage.
function carriedUsage(event) {
  const usage = event?.usage;
  return usage !== null && typeof usage === 'object' && !Array.isArray(usage)
    && Object.keys(usage).length > 0;
}

// A 200 can still carry the provider's refusal. An HTTP-equivalent status in it
// goes through the same table as a real status line; without one the round is
// unclean. Provider text never enters the message: it can echo the request.
function inBandFailure(error, cfg, key, fail) {
  const status = [error?.status, error?.api_error_status, error?.code]
    .find((value) => Number.isInteger(value) && value >= 400 && value < 600);
  const detail = transportDetail({ name: error?.type, cause: { code: error?.code } }, key);
  const suffix = `${status ? ` (HTTP ${status})` : ''}${detail ? ` (${detail})` : ''}`;
  return fail(status ? httpFailureCode(status) : 'http_error', `${cfg.name}: error in response stream${suffix}`);
}

// Folds the events of one completion into the result both wire shapes share: a
// non-streaming envelope is a stream of one event.
function foldEvents(cfg, key, fail) {
  const state = { text: '', finishReason: null, reportedModel: '', systemFingerprint: '', usageEvent: null };
  const record = (field, value) => {
    if (typeof value === 'string' && value.trim()) state[field] = value.trim();
  };
  return {
    accept(event) {
      if (event?.error != null) throw inBandFailure(event.error, cfg, key, fail);
      const choice = event?.choices?.[0];
      // `delta` is a stream chunk; `message` is a whole envelope from a server that ignored `stream`.
      // `reasoning_content` and `reasoning` are deliberately not read.
      state.text += textOf(cfg.extractText ? cfg.extractText(event) : (choice?.delta ?? choice?.message)?.content);
      if (typeof choice?.finish_reason === 'string') state.finishReason = choice.finish_reason;
      record('reportedModel', event?.model);
      record('systemFingerprint', event?.system_fingerprint);
      if (carriedUsage(event)) state.usageEvent = event;
    },
    result() {
      if (!state.text.trim()) {
        const hint = cfg.emptyHint ? `; ${cfg.emptyHint}` : '';
        throw fail('empty', `${cfg.name}: empty completion${hint}`);
      }
      // No event carried usage: report that, not zeros that look measured.
      const usage = state.usageEvent === null ? null
        : (cfg.normalizeUsage ? cfg.normalizeUsage(state.usageEvent) : defaultUsage(state.usageEvent));
      return {
        text: state.text,
        usage,
        reportedModel: state.reportedModel,
        systemFingerprint: state.systemFingerprint,
        finishReason: state.finishReason,
      };
    },
  };
}

export function makeOpenAiProvider(cfg) {
  const fail = (code, message) => providerError(code, message, cfg.relayErrors === true);
  return {
    name: cfg.name,
    kind: 'openai',
    keyEnv: cfg.keyEnv,

    hasKey(env) {
      return Boolean(String(env?.[cfg.keyEnv] ?? '').trim());
    },

    available(env) {
      return this.hasKey(env)
        ? { ok: true }
        : { ok: false, reason: `${cfg.keyEnv} not set` };
    },

    defaultModel(env) {
      const model = String(env?.[cfg.modelEnv] ?? '').trim();
      if (model) return model;
      if (cfg.modelDefault) return cfg.modelDefault;
      throw fail(
        'no_model',
        `${cfg.name}: no model configured — set AGENT_RELAY_*_MODEL or ${cfg.modelEnv}`,
      );
    },

    async complete({
      system, user, model, maxTokens, env, fetchImpl, httpTimeoutMs = 120000,
      warn = (message) => process.stderr.write(message),
    }) {
      const key = String(env?.[cfg.keyEnv] ?? '').trim();
      if (!key) throw fail('no_key', `${cfg.keyEnv} not set`);

      const baseUrl = (
        String(env?.[cfg.baseUrlEnv] ?? '').trim() || cfg.baseUrlDefault
      ).replace(/\/+$/, '');
      const url = `${baseUrl}/chat/completions`;
      const overrideEnv = cfg.tokenParamOverrideEnv === undefined
        ? 'AGENT_RELAY_TOKEN_PARAM'
        : cfg.tokenParamOverrideEnv;
      const tokenOverride = overrideEnv ? String(env?.[overrideEnv] ?? '').trim() : '';
      const tokenParam = tokenOverride || cfg.tokenParam || 'max_tokens';
      // Streaming keeps the response headers from waiting on the whole
      // completion, which the runtime cuts after about five minutes. `cfg.stream`
      // is a provider's own opt-out; AFK_HTTP_STREAM is the operator's.
      const streaming = cfg.stream !== false && !isGateDisabled('AFK_HTTP_STREAM', env);
      const body = {
        model,
        [tokenParam]: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        ...(cfg.buildExtraBody ? cfg.buildExtraBody(env) : {}),
        ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
      };
      const headers = {
        ...(cfg.buildHeaders
          ? cfg.buildHeaders(key, env)
          : { Authorization: `Bearer ${key}` }),
        'Content-Type': 'application/json',
      };
      const request = {
        name: cfg.name,
        url,
        headers,
        body,
        httpTimeoutMs,
        fail,
        fetchImpl,
        credential: key,
      };
      const fold = foldEvents(cfg, key, fail);

      if (!streaming) {
        fold.accept(await postClassifiedJson(request));
        return fold.result();
      }
      await postClassifiedStream({
        ...request,
        idleTimeoutMs: httpIdleTimeoutMs({ env, warn }),
        onEvent: fold.accept,
        // A provider that rejects `stream_options` names it in a 400; the same
        // request without the field still streams, so it is sent exactly once more.
        reviseBody: (status, errorBody) => {
          if (status !== 400 || !/stream_options/.test(errorBody)) return null;
          // Announced: it is the reason this completion reports no usage.
          warn(`[http] ${cfg.name}: HTTP 400 named stream_options; retrying once without it\n`);
          return { ...body, stream_options: undefined };
        },
      });
      return fold.result();
    },
  };
}
