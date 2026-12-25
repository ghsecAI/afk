# HTTP review calls: streaming and an idle deadline

## Problem

The REST review gates and the agent relay call OpenAI-compatible models
through `postClassifiedJson`: one non-streaming POST under one total deadline
(`AFK_REVIEW_TIMEOUT_MS`, 15 minutes by default). The runtime's global `fetch`
enforces its own limit of about 300 seconds on the wait for response headers,
and a reasoning model sends none until the whole completion is ready. On large
snapshots every gate of a run failed with a transport headers timeout long
before its own deadline, so raising the review timeout could not help.

## Decision

1. **Stream.** `makeOpenAiProvider().complete()` sends `stream: true` and
   `stream_options: { include_usage: true }` and folds the events into the same
   result shape as before: `delta.content` is concatenated (text parts only for
   the array form; `reasoning_content` and `reasoning` are never read),
   `finish_reason` comes from whichever chunk carries it, usage from the last
   chunk that has one, `model` and `system_fingerprint` from the chunks.
2. **One skeleton, two wire shapes.** `postClassifiedStream` in
   `lib/http/transport.mjs` shares the POST, the deadlines and the failure
   classification with `postClassifiedJson`. The classification is unchanged:
   a deadline is `timeout` and its message names the deadline and its limit,
   any other fetch or read error is `transport` with credential-safe detail, a
   non-OK status goes through `httpFailureCode`, an unparseable frame is
   `bad_json`.
3. **Two deadlines.** The total deadline stays `httpTimeoutMs`. The new idle
   deadline `AFK_HTTP_IDLE_MS` (default `300000`, read with `positiveIntEnv`)
   bounds the silence before the response starts and between response chunks
   and is re-armed on every chunk, keep-alive comments included. Both timers
   are cleared on every exit path.
4. **Tolerant reader.** Frames are assembled across chunk boundaries, `\r\n`
   is accepted, comment lines carry no data, `data: [DONE]` ends the read, and
   a stream that ends without a final blank line still delivers its last whole
   frame; a frame cut off by a clean end is `bad_json`, never dropped. A server
   that answers `application/json` because it ignored `stream: true` is read as
   one event under the total deadline alone, so such providers keep working.
5. **One retry.** A 400 whose body names `stream_options` is sent once more
   without it; the retry is announced on stderr because it is why that
   completion reports no usage.
6. **Usage honesty.** No event carrying usage yields `usage: null`, the same
   way a missing `finish_reason` yields `null`, never zeros that look measured.
7. **A way back.** `AFK_HTTP_STREAM=off` sends the older single-response
   request. A provider config may opt out with `stream: false`; the direction
   audit does, because its request is pinned byte for byte and its envelope is
   audited whole.
8. **An error inside a 200 stream** fails the call. An HTTP-equivalent status
   in the error goes through the same status table as a real status line;
   without one the code is `http_error`. Provider text never enters the message.

The Anthropic-protocol provider is unchanged.

## Files

| Path | Change | Reason |
| --- | --- | --- |
| `lib/http/transport.mjs` | edit | shared deadline skeleton, `postClassifiedStream` |
| `lib/http/openai-provider.mjs` | edit | streaming by default, event folding, usage, retry |
| `lib/gate/env.mjs` | edit | `DEFAULT_HTTP_IDLE_TIMEOUT_MS`, `httpIdleTimeoutMs` |
| `lib/direction/transport.mjs` | edit | `stream: false` for the pinned audit request |
| `lib/direction/audit.mjs` | edit | `lib/gate/env.mjs` joins the audited import closure |
| `skills/afk-agent-relay/lib/role.mjs` | edit | states that `usage: null` passes through |
| `scripts/gate-test-env.mjs` | edit | gate tests do not inherit `AFK_HTTP_*` |
| `lib/http/transport.test.mjs`, `lib/http/openai-provider.test.mjs`, `lib/gate/gate.test.mjs`, `scripts/http-gates.test.mjs`, `scripts/gate-test-env.test.mjs`, `skills/afk-agent-relay/tests/entry.test.mjs` | edit | tests first |
| `README.md`, the GLM, DeepSeek and MiMo skill docs, the relay skill doc | edit | documented knobs |
| `.claude-plugin/marketplace.json` and the synced manifests | edit | version bump (`npm run sync`) |

## Limits and risks

| Risk or limit | Handling |
| --- | --- |
| No provider was called while making this change | Whether each provider accepts `stream_options` is unverified. A provider that rejects it by name gets the one retry; one that rejects `stream` itself needs `AFK_HTTP_STREAM=off`. |
| The runtime's own 300-second body limit | Measured here on Node 24 against a local server: a stream that sends nothing, whether after headers only or after one chunk, fails at about 300.7 seconds with a body timeout, before any larger idle deadline. The idle default therefore equals the old failure point, a smaller value only fails faster, and a larger one does not extend that limit. Streaming helps when the server emits reasoning deltas or keep-alive comments at least that often, which is the case the recorded run needed. |
| Direction-audit qualification | `lib/http/transport.mjs`, `lib/http/openai-provider.mjs` and `lib/direction/transport.mjs` are fingerprinted, and `lib/gate/env.mjs` is added to `RUNTIME_FILES`. The shipped qualification was already stale before this change; opt-in direction audits keep reporting `qualification_stale` until `scripts/qualify-direction-transport.mjs` is run again. |
| Usage disappears on the retry | A completion that could not request usage reports `null`. The relay passes it through; the review gates do not read usage. |

## Verification

- `lib/http/transport.test.mjs`: frames split across chunks, early `[DONE]`,
  comment lines, a JSON answer, both deadlines with their messages, status
  mapping, `bad_json` for a bad or truncated frame, a dropped connection after
  200, the redirect guard, and no deadline timer left armed on any exit path.
- `lib/http/openai-provider.test.mjs`: delta assembly with reasoning ignored,
  usage from the final frame through either normalizer, `null` usage, the
  reasoning-only `empty` failure, the single retry, the ignored-`stream`
  envelope, the non-streaming fallback, an in-band error, `AFK_HTTP_IDLE_MS`.
- `scripts/http-gates.test.mjs`: a gate reviews a server-sent event stream end
  to end, `AFK_HTTP_STREAM=off` sends the old request, a stalled stream times
  out naming the idle deadline.
- `npm test`, `npm run lint:skills`, `npm run lint:links`,
  `npm run scan:provenance`, `npm run check:version`.
