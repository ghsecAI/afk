import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { httpFailureCode } from '../gate/failure.mjs';
import { postClassifiedJson, postClassifiedStream, providerError } from './transport.mjs';

async function listen(server, t) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const frame = (event) => `data: ${JSON.stringify(event)}\n\n`;
const openStream = (res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.flushHeaders();
};

function streamCall(url, onEvent, options = {}) {
  return postClassifiedStream({
    name: 'fixture', url,
    headers: { 'Content-Type': 'application/json' }, body: { source: 'fixture-review' },
    credential: 'fixture-key-123', httpTimeoutMs: 3000, idleTimeoutMs: 1000, fail: providerError,
    onEvent, ...options,
  });
}

// Deadline timers are recognisable by their delay: one still armed after the
// call returned would abort a request that has already finished. The runtime's
// own socket timers unref themselves, so they leave the count as they are armed.
// Install once per test; a second tracker would nest on the first.
function trackDeadlines(t) {
  const armed = new Map();
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...rest) => {
    const handle = real.set(() => { armed.delete(handle); callback(); }, ms, ...rest);
    const unref = handle.unref?.bind(handle);
    if (unref) handle.unref = () => { armed.delete(handle); return unref(); };
    armed.set(handle, ms);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => { armed.delete(handle); real.clear(handle); });
  return (ms) => [...armed.values()].filter((delay) => delay === ms).length;
}

function assertNoDeadlines(armed, { httpTimeoutMs, idleTimeoutMs }) {
  assert.equal(armed(httpTimeoutMs) + armed(idleTimeoutMs), 0, 'a deadline timer outlived the call');
}

for (const header of ['x-api-key', 'api-key']) {
  test(`redirects cannot forward ${header} or review content to another origin`, async (t) => {
    let destinationRequests = 0;
    const destination = await listen(createServer((_req, res) => {
      destinationRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
    }), t);
    const source = await listen(createServer((_req, res) => {
      res.writeHead(307, { Location: destination }); res.end();
    }), t);
    await assert.rejects(postClassifiedJson({ name: 'fixture', url: source,
      headers: { [header]: 'fixture-key-123' }, body: { source: 'fixture-review' },
      credential: 'fixture-key-123', httpTimeoutMs: 2000, fail: providerError,
    }), (error) => error.code === 'transport' && !error.message.includes('fixture-key-123'));
    assert.equal(destinationRequests, 0);
  });
}

test('stream events assemble from frames split across chunks', async (t) => {
  const wire = Buffer.from([
    ': open\n\n',
    frame({ choices: [{ delta: { content: 'hel' } }] }),
    `data: {"choices":[{"delta":{"content":"lo 中"}}]}\r\n\r\n`,
    // The last frame has no line terminator at all: the end of the stream completes it.
    'data: {"choices":[{"delta":{"content":"fixture-review"}}],"usage":null}',
  ].join(''));
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    (async () => {
      // Irregular byte slices split line terminators and multi-byte characters alike.
      for (let at = 0, step = 1; at < wire.length && !res.destroyed; step = (step % 12) + 1) {
        const end = Math.min(wire.length, at + step);
        res.write(wire.subarray(at, end));
        at = end;
        await sleep(2);
      }
      res.end();
    })();
  }), t);
  const events = [];
  await streamCall(base, (event) => events.push(event));
  assert.deepEqual(events, [
    { choices: [{ delta: { content: 'hel' } }] },
    { choices: [{ delta: { content: 'lo 中' } }] },
    { choices: [{ delta: { content: 'fixture-review' } }], usage: null },
  ]);
});

test('data: [DONE] ends the read while the server keeps the connection open', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.write(frame({ seq: 1 }) + frame({ seq: 2 }) + 'data: [DONE]\n\n');
    // Never ended: only the reader stopping at [DONE] can finish this call.
  }), t);
  const events = [];
  const started = Date.now();
  await streamCall(base, (event) => events.push(event), { httpTimeoutMs: 40_000, idleTimeoutMs: 40_000 });
  assert.deepEqual(events, [{ seq: 1 }, { seq: 2 }]);
  assert.ok(Date.now() - started < 1500, 'the read must stop at [DONE], not wait for a deadline');
  assertNoDeadlines(armed, { httpTimeoutMs: 40_000, idleTimeoutMs: 40_000 });
});

test('comment lines carry no event but keep a slow stream alive', async (t) => {
  // The two data frames are 480 ms apart, further than the 300 ms idle deadline:
  // only the keep-alive comments between them reset it.
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.write(frame({ seq: 1 }));
    let beats = 0;
    const heartbeat = setInterval(() => {
      beats++;
      if (beats < 8) return res.write(': keep-alive\n\n');
      clearInterval(heartbeat);
      res.end(frame({ seq: 2 }) + 'data: [DONE]\n\n');
    }, 60);
    res.on('close', () => clearInterval(heartbeat));
  }), t);
  const events = [];
  await streamCall(base, (event) => events.push(event), { idleTimeoutMs: 300 });
  assert.deepEqual(events, [{ seq: 1 }, { seq: 2 }]);
});

test('a JSON answer to a stream request is delivered as one event', async (t) => {
  const envelope = {
    model: 'fixture-model-1',
    choices: [{ message: { content: 'fixture-review' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
  const base = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(envelope));
  }), t);
  const events = [];
  await streamCall(base, (event) => events.push(event));
  assert.deepEqual(events, [envelope]);
});

test('a JSON answer that stalls is the total deadline, never bad_json', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"partial":');
  }), t);
  // One document has no chunks to stay idle between, so only the total deadline applies.
  await assert.rejects(
    streamCall(base, () => assert.fail('a stalled body delivers no event'), { httpTimeoutMs: 60, idleTimeoutMs: 1000 }),
    (error) => error.code === 'timeout' && /timed out: total deadline of 60ms/.test(error.message),
  );
  assertNoDeadlines(armed, { httpTimeoutMs: 60, idleTimeoutMs: 1000 });
});

test('the idle deadline fails a stalled stream as a timeout naming the idle deadline', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.write(frame({ seq: 1 }));
    // Then silence: the response is never ended.
  }), t);
  const events = [];
  const started = Date.now();
  await assert.rejects(
    streamCall(base, (event) => events.push(event), { httpTimeoutMs: 5000, idleTimeoutMs: 80 }),
    (error) => error.code === 'timeout' && /timed out: idle deadline of 80ms/.test(error.message),
  );
  assert.deepEqual(events, [{ seq: 1 }]);
  assert.ok(Date.now() - started < 2000, 'the idle deadline must fire long before the total one');
  assertNoDeadlines(armed, { httpTimeoutMs: 5000, idleTimeoutMs: 80 });
});

test('the total deadline fails a slow but never-idle stream as a timeout naming the total deadline', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    const ticker = setInterval(() => {
      if (!res.destroyed) res.write(frame({ tick: true }));
    }, 20);
    res.on('close', () => clearInterval(ticker));
  }), t);
  await assert.rejects(
    streamCall(base, () => {}, { httpTimeoutMs: 150, idleTimeoutMs: 1000 }),
    (error) => error.code === 'timeout' && /timed out: total deadline of 150ms/.test(error.message),
  );
  assertNoDeadlines(armed, { httpTimeoutMs: 150, idleTimeoutMs: 1000 });
});

test('a non-OK stream status classifies through the shared status table', async (t) => {
  const armed = trackDeadlines(t);
  for (const [status, code] of [
    [400, 'http_error'], [401, 'auth'], [404, 'model_unavailable'], [429, 'rate_limit'], [503, 'upstream'],
  ]) {
    const base = await listen(createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{"error":"echo fixture-key-123"}');
    }), t);
    await assert.rejects(
      streamCall(base, () => assert.fail(`HTTP ${status} delivers no event`)),
      (error) => error.code === httpFailureCode(status) && error.code === code
        && error.message === `fixture HTTP ${status}`,
      `HTTP ${status} must classify as ${code}`,
    );
    assertNoDeadlines(armed, { httpTimeoutMs: 3000, idleTimeoutMs: 1000 });
  }
});

test('an unparseable frame is bad_json and never echoes the frame', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.end(frame({ seq: 1 }) + 'data: {"leak":"fixture-key-123", not json}\n\n');
  }), t);
  const events = [];
  await assert.rejects(
    streamCall(base, (event) => events.push(event)),
    (error) => error.code === 'bad_json' && !error.message.includes('fixture-key-123')
      && !error.message.includes('not json'),
  );
  assert.deepEqual(events, [{ seq: 1 }]);
  assertNoDeadlines(armed, { httpTimeoutMs: 3000, idleTimeoutMs: 1000 });
});

test('a frame cut off by a clean end of stream is bad_json, not a silent drop', async (t) => {
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.end(frame({ seq: 1 }) + 'data: {"truncated":');
  }), t);
  await assert.rejects(streamCall(base, () => {}), (error) => error.code === 'bad_json');
});

test('an event-stream response with no body is bad_json, not an unclassified crash', async (t) => {
  const base = await listen(createServer((_req, res) => {
    res.writeHead(204, { 'Content-Type': 'text/event-stream' });
    res.end();
  }), t);
  await assert.rejects(streamCall(base, () => {}), (error) => error.code === 'bad_json');
});

test('a stream that drops mid-frame after HTTP 200 is still a classified transport error', async (t) => {
  const armed = trackDeadlines(t);
  const base = await listen(createServer((_req, res) => {
    openStream(res);
    res.write(frame({ seq: 1 }));
    res.write('data: {"partial":"fixture-key-123"', () => res.destroy());
  }), t);
  const events = [];
  await assert.rejects(
    streamCall(base, (event) => events.push(event)),
    (error) => error.code === 'transport' && /fixture transport error/.test(error.message)
      && !error.message.includes('fixture-key-123') && !error.message.includes('partial'),
  );
  // What arrived whole before the drop was delivered; the call still fails.
  assert.deepEqual(events, [{ seq: 1 }]);
  assertNoDeadlines(armed, { httpTimeoutMs: 3000, idleTimeoutMs: 1000 });
});

test('a redirect cannot forward a streamed credential or review content to another origin', async (t) => {
  let destinationRequests = 0;
  const destination = await listen(createServer((_req, res) => {
    destinationRequests++;
    openStream(res); res.end('data: {}\n\ndata: [DONE]\n\n');
  }), t);
  const source = await listen(createServer((_req, res) => {
    res.writeHead(307, { Location: destination }); res.end();
  }), t);
  await assert.rejects(
    streamCall(source, () => assert.fail('a redirect must deliver no event')),
    (error) => error.code === 'transport' && !error.message.includes('fixture-key-123'),
  );
  assert.equal(destinationRequests, 0);
});
