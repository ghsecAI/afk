// Unit contract of the OpenAI-compatible provider over real local servers:
// streamed assembly, usage honesty, the stream_options retry, the
// non-streaming fallback, and classified in-band failures.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { deepseekUsage, makeOpenAiProvider } from './openai-provider.mjs';

const MODEL = 'fixture-model-1';
const KEY = 'fixture-key-123';

async function listen(server, t) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function readBody(request) {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  return JSON.parse(raw);
}

function provider(overrides = {}) {
  return makeOpenAiProvider({
    name: 'fixture',
    keyEnv: 'FIXTURE_API_KEY',
    baseUrlEnv: 'FIXTURE_BASE_URL',
    baseUrlDefault: 'https://fixture.invalid/v1',
    emptyHint: 'retry once with bounded knobs',
    ...overrides,
  });
}

function call(p, baseUrl, env = {}, options = {}) {
  return p.complete({
    system: 'fixture system',
    user: 'fixture review',
    model: MODEL,
    maxTokens: 64,
    httpTimeoutMs: 5000,
    env: { FIXTURE_API_KEY: KEY, FIXTURE_BASE_URL: baseUrl, ...env },
    ...options,
  });
}

function captureWarnings() {
  const lines = [];
  return { lines, warn: (message) => lines.push(message) };
}

// One server-sent event stream: each event is one frame, then [DONE].
function sse(events, { done = true } = {}) {
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`;
}

function answer(res, wire) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(wire);
}

test('complete() streams by default and assembles content across deltas, ignoring reasoning', async (t) => {
  let body;
  const base = await listen(createServer(async (request, res) => {
    body = await readBody(request);
    answer(res, sse([
      { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
      { choices: [{ delta: { reasoning_content: 'private reasoning' } }] },
      { choices: [{ delta: { reasoning: 'more private reasoning' } }] },
      { choices: [{ delta: { content: 'AP' } }] },
      { choices: [{ delta: { content: 'PRO' } }] },
      { choices: [{ delta: { content: [{ type: 'reasoning', reasoning: 'hidden' }, { type: 'text', text: 'VE' }] } }] },
      { model: MODEL, system_fingerprint: 'fp_fixture', choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]));
  }), t);
  const warnings = captureWarnings();
  const result = await call(provider(), base, {}, warnings);
  assert.deepEqual(result, {
    text: 'APPROVE',
    usage: null,
    reportedModel: MODEL,
    systemFingerprint: 'fp_fixture',
    finishReason: 'stop',
  });
  // A clean stream has nothing to announce.
  assert.deepEqual(warnings.lines, []);
  assert.equal(body.model, MODEL);
  assert.equal(body.max_tokens, 64);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'fixture system' },
    { role: 'user', content: 'fixture review' },
  ]);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
});

test('usage comes from the last frame that carries one, read by the configured normalizer', async (t) => {
  const handler = (request, res) => answer(res, sse([
    { choices: [{ delta: { content: 'fixture-review' } }], usage: { prompt_tokens: 5, completion_tokens: 0 } },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 } },
  ]));
  const plain = await listen(createServer(handler), t);
  const cached = await listen(createServer(handler), t);
  assert.deepEqual((await call(provider(), plain)).usage, { input: 10, output: 5, cacheRead: 0 });
  assert.deepEqual((await call(provider({ normalizeUsage: deepseekUsage }), cached)).usage,
    { input: 10, output: 5, cacheRead: 4 });
});

test('finish_reason comes from whichever chunk carries it; none leaves it null', async (t) => {
  const stopped = await listen(createServer((_request, res) => answer(res, sse([
    { choices: [{ delta: { content: 'fixture-review' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ], { done: false }))), t);
  assert.equal((await call(provider(), stopped)).finishReason, 'stop');

  const unfinished = await listen(createServer((_request, res) => answer(res, sse([
    { choices: [{ delta: { content: 'fixture-review' } }] },
  ]))), t);
  assert.equal((await call(provider(), unfinished)).finishReason, null);
});

test('a reasoning-only stream is the existing empty completion, with its hint', async (t) => {
  const base = await listen(createServer((_request, res) => answer(res, sse([
    { choices: [{ delta: { reasoning_content: 'only reasoning, no answer' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))), t);
  await assert.rejects(
    call(provider(), base),
    (error) => error.code === 'empty' && /empty completion; retry once with bounded knobs/.test(error.message),
  );
});

test('a stream that never reports usage returns null, not measured zeros', async (t) => {
  for (const usage of [null, {}]) {
    const base = await listen(createServer((_request, res) => answer(res, sse([
      { choices: [{ delta: { content: 'fixture-review' } }], usage },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
    ]))), t);
    const result = await call(provider({ normalizeUsage: deepseekUsage }), base);
    assert.equal(result.text, 'fixture-review');
    assert.equal(result.usage, null, `usage ${JSON.stringify(usage)} carries no count`);
  }
});

test('a 400 naming stream_options is retried exactly once without it', async (t) => {
  const bodies = [];
  const base = await listen(createServer(async (request, res) => {
    bodies.push(await readBody(request));
    if (bodies.length === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: { message: 'Unrecognized request argument supplied: stream_options', type: 'invalid_request_error' },
      }));
    }
    answer(res, sse([
      { choices: [{ delta: { content: 'fixture-review' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ]));
  }), t);
  const warnings = captureWarnings();
  const result = await call(provider(), base, {}, warnings);
  assert.equal(result.text, 'fixture-review');
  assert.deepEqual(result.usage, { input: 2, output: 1, cacheRead: 0 });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].stream_options, { include_usage: true });
  assert.equal(bodies[1].stream, true);
  assert.equal(Object.hasOwn(bodies[1], 'stream_options'), false);
  // The retry is announced rather than silent, and the upstream text stays out of it.
  assert.deepEqual(warnings.lines, ['[http] fixture: HTTP 400 named stream_options; retrying once without it\n']);
});

test('an unrelated 400 is not retried, and a second 400 ends the retry', async (t) => {
  const requests = [];
  const rejected = (body) => createServer(async (request, res) => {
    await readBody(request);
    requests.push(request.url);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: body } }));
  });
  const quiet = captureWarnings();
  const unrelated = await listen(rejected('messages is required'), t);
  await assert.rejects(
    call(provider(), unrelated, {}, quiet),
    (error) => error.code === 'http_error' && error.message === 'fixture HTTP 400',
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(quiet.lines, []);

  requests.length = 0;
  const once = captureWarnings();
  const twice = await listen(rejected('stream_options is not supported by this fixture'), t);
  await assert.rejects(
    call(provider(), twice, {}, once),
    (error) => error.code === 'http_error' && error.message === 'fixture HTTP 400',
  );
  assert.equal(requests.length, 2);
  assert.equal(once.lines.length, 1);
});

test('a server that ignored stream: true still answers with one envelope', async (t) => {
  const envelope = {
    model: MODEL,
    system_fingerprint: 'fp_fixture',
    choices: [{ message: { reasoning_content: 'private reasoning', content: 'fixture-review' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
  const base = await listen(createServer((_request, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(envelope));
  }), t);
  const result = await call(provider(), base);
  assert.deepEqual(result, {
    text: 'fixture-review',
    usage: { input: 3, output: 2, cacheRead: 0 },
    reportedModel: MODEL,
    systemFingerprint: 'fp_fixture',
    finishReason: 'stop',
  });
});

test('the non-streaming fallback sends the old request and returns the same result shape', async (t) => {
  const envelope = { model: MODEL, choices: [{ message: { content: 'fixture-review' }, finish_reason: 'stop' }] };
  const bodies = [];
  const base = await listen(createServer(async (request, res) => {
    bodies.push(await readBody(request));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(envelope));
  }), t);
  const expected = { text: 'fixture-review', usage: null, reportedModel: MODEL, systemFingerprint: '', finishReason: 'stop' };

  assert.deepEqual(await call(provider({ stream: false }), base), expected);
  assert.deepEqual(await call(provider(), base, { AFK_HTTP_STREAM: 'off' }), expected);
  for (const body of bodies) {
    assert.equal(Object.hasOwn(body, 'stream'), false);
    assert.equal(Object.hasOwn(body, 'stream_options'), false);
  }
});

test('an error object inside a 200 stream fails with the mapped code and no provider text', async (t) => {
  const failing = (error) => createServer(async (request, res) => {
    await readBody(request);
    answer(res, `data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
  });
  const plain = await listen(failing({
    message: 'upstream echoed fixture-key-123 and private detail',
    type: 'server_error',
    code: null,
  }), t);
  await assert.rejects(
    call(provider(), plain),
    (error) => error.code === 'http_error' && /server_error/.test(error.message)
      && !error.message.includes('fixture-key-123') && !error.message.includes('private detail'),
  );

  const limited = await listen(failing({ message: 'private detail', type: 'rate_limit_error', status: 429 }), t);
  await assert.rejects(
    call(provider(), limited),
    (error) => error.code === 'rate_limit' && !error.message.includes('private detail'),
  );
});

test('AFK_HTTP_IDLE_MS bounds the silence of a stalled stream; an unusable value warns and keeps the default', async (t) => {
  const base = await listen(createServer(async (request, res) => {
    await readBody(request);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`);
    // Then silence: the response is never ended.
  }), t);
  const started = Date.now();
  await assert.rejects(
    call(provider(), base, { AFK_HTTP_IDLE_MS: '80' }),
    (error) => error.code === 'timeout' && /idle deadline of 80ms/.test(error.message),
  );
  assert.ok(Date.now() - started < 2000);

  const flowing = await listen(createServer(async (request, res) => {
    await readBody(request);
    answer(res, sse([
      { choices: [{ delta: { content: 'fixture-review' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]));
  }), t);
  const warnings = captureWarnings();
  const result = await call(provider(), flowing, { AFK_HTTP_IDLE_MS: 'soon' }, warnings);
  assert.equal(result.text, 'fixture-review');
  assert.equal(warnings.lines.length, 1);
  assert.match(warnings.lines[0], /ignoring unusable AFK_HTTP_IDLE_MS="soon"/);
});
