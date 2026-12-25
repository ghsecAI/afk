// One transport skeleton keeps every HTTP provider's failure classification
// identical: abort/timeout, transport errors with credential-safe diagnostics,
// non-OK statuses through the shared direction table's code map, bad JSON.

import { httpFailureCode } from '../gate/failure.mjs';
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from '../gate/env.mjs';

export function providerError(code, message, relay = false) {
  const error = new Error(message);
  error.code = code;
  if (relay) error.relay = true;
  return error;
}

export function transportDetail(error, credential) {
  const safe = (value) => {
    const text = String(value ?? '');
    if (credential && text.includes(credential)) return '';
    return /^[A-Za-z0-9_.-]{1,40}$/.test(text) ? text : '';
  };
  return [safe(error?.name), safe(error?.cause?.code)].filter(Boolean).join('/');
}

const statusFailure = ({ name, fail }, response) =>
  fail(httpFailureCode(response.status), `${name} HTTP ${response.status}`);

// A body that is not valid JSON is `bad_json`; a deadline that cut it short is a timeout.
async function readJson(response, { signal, timeout }, { name, fail }) {
  try {
    return await response.json();
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError') throw timeout();
    throw fail('bad_json', `${name}: response was not valid JSON`);
  }
}

// One POST under two deadlines; `respond` consumes the body with the request's
// own failure vocabulary. `httpTimeoutMs` bounds the whole call. `idleTimeoutMs`
// bounds the silence before the response starts and before its next chunk, so
// a model that streams its reasoning past the runtime's header limit completes.
async function postUnderDeadlines(request, respond) {
  const { name, url, headers, body, httpTimeoutMs, idleTimeoutMs, fail, fetchImpl, credential } = request;
  const controller = new AbortController();
  // One signal serves both deadlines, so the one that fired is recorded for the message.
  let expired = null;
  const arm = (deadline, ms) => setTimeout(() => {
    expired = { deadline, ms };
    controller.abort();
  }, ms);
  const total = arm('total', httpTimeoutMs);
  // Idle measures silence, so the reader re-arms it on every chunk it receives.
  let idle = idleTimeoutMs == null ? null : arm('idle', idleTimeoutMs);
  const vocabulary = {
    signal: controller.signal,
    touch: () => {
      if (idle == null) return;
      clearTimeout(idle);
      idle = arm('idle', idleTimeoutMs);
    },
    disarmIdle: () => {
      if (idle == null) return;
      clearTimeout(idle);
      idle = null;
    },
    timeout: () => fail('timeout', expired === null || idleTimeoutMs == null
      ? `${name} request timed out after ${httpTimeoutMs}ms`
      : `${name} request timed out: ${expired.deadline} deadline of ${expired.ms}ms`),
    transport: (error) => {
      const detail = transportDetail(error, credential);
      return fail('transport', `${name} transport error${detail ? ` (${detail})` : ''}`);
    },
  };

  try {
    let response;
    try {
      response = await (fetchImpl || globalThis.fetch)(url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') throw vocabulary.timeout();
      throw vocabulary.transport(error);
    }
    // The response headers are the first activity a streaming server sends.
    vocabulary.touch();
    return await respond(response, vocabulary);
  } finally {
    clearTimeout(total);
    vocabulary.disarmIdle();
  }
}

export async function postClassifiedJson(request) {
  return postUnderDeadlines(request, async (response, vocabulary) => {
    if (!response.ok) throw statusFailure(request, response);
    return readJson(response, vocabulary, request);
  });
}

// The body of a rejected request, read for the caller's retry decision only: it
// can echo the request, so it never reaches a message. A body that cannot be
// read must not mask the status that was already received.
async function rejectedBodyText(response) {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

const isEventStream = (response) => String(response.headers?.get('content-type') ?? '')
  .toLowerCase()
  .includes('text/event-stream');

async function readEvents(request, response, vocabulary) {
  const { name, fail, onEvent, reviseBody } = request;
  if (!response.ok) {
    const revised = reviseBody && reviseBody(response.status, await rejectedBodyText(response));
    if (revised) return { retry: revised };
    throw statusFailure(request, response);
  }
  if (!isEventStream(response)) {
    // A server that ignored `stream: true` answers one JSON document: the whole
    // body is the one event, under the total deadline alone as before.
    vocabulary.disarmIdle();
    onEvent(await readJson(response, vocabulary, request));
    return;
  }
  // Only a null-body status has no stream to read; it is not the JSON asked for either.
  if (!response.body) throw fail('bad_json', `${name}: response had no body`);
  await readFrames(response, vocabulary, request);
}

// Server-sent events: the `data:` lines of one event are joined by newlines and
// the event ends at a blank line.
async function readFrames(response, { signal, touch, timeout, transport }, { name, fail, onEvent }) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  let done = false;
  const frame = (payload) => {
    if (payload.trim() === '[DONE]') {
      done = true;
      return;
    }
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      throw fail('bad_json', `${name}: event stream frame was not valid JSON`);
    }
    onEvent(event);
  };
  const line = (text) => {
    if (text === '') {
      if (data.length) {
        const payload = data.join('\n');
        data = [];
        frame(payload);
      }
      return;
    }
    const colon = text.indexOf(':');
    // A line that starts with ':' is a keep-alive comment: activity, never data.
    if ((colon === -1 ? text : text.slice(0, colon)) !== 'data') return;
    const value = colon === -1 ? '' : text.slice(colon + 1);
    data.push(value.startsWith(' ') ? value.slice(1) : value);
  };
  const consume = (text, final) => {
    const lines = (pending + text).split('\n');
    pending = final ? '' : lines.pop();
    for (const each of lines) {
      if (done) return;
      line(each);
    }
  };

  try {
    while (!done) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') throw timeout();
        throw transport(error);
      }
      if (chunk.done) break;
      touch();
      // A '\r' is a line terminator on its own, so a '\r\n' split across chunks still ends one line.
      consume(decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, '\n'), false);
    }
    if (!done) {
      // The stream may end without a final line terminator or blank line: a frame that arrived whole is still an event.
      consume(decoder.decode(), true);
      line('');
    }
  } finally {
    // An unread stream holds the connection open; a cancel that fails has nothing left to protect.
    await reader.cancel().catch(() => {});
  }
}

// Streaming sibling of postClassifiedJson: the same POST and classification,
// with each event of the response handed to the synchronous `onEvent`; a throw
// from it fails the call. `reviseBody(status, errorBody)` may replace the
// request body once when the server rejects a field.
export async function postClassifiedStream({
  name, url, headers, body, httpTimeoutMs, idleTimeoutMs = DEFAULT_HTTP_IDLE_TIMEOUT_MS,
  fail, fetchImpl, credential, onEvent, reviseBody = null,
}) {
  for (const revision of [reviseBody, null]) {
    const request = {
      name, url, headers, body, httpTimeoutMs, idleTimeoutMs, fail, fetchImpl, credential, onEvent,
      reviseBody: revision,
    };
    const outcome = await postUnderDeadlines(request, (response, vocabulary) => readEvents(request, response, vocabulary));
    if (!outcome?.retry) return;
    body = outcome.retry;
  }
}
