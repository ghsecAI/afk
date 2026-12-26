---
name: afk-opencode-review
description: "afk-opencode-review: Part of the afk pipeline. Independent read-only review through the operator's opencode CLI, an optional external role whose model is picked outside the change's author families. Triggers include \"/afk-opencode-review\", \"run opencode review\", and \"opencode gate\"."
---

# afk-opencode-review

Read [AFK environment](../afk/references/environment.md) before resolving
configuration, local state or bundled helper paths.
Before invoking this gate, read [external review](../afk/references/external-review.md)
and [review convergence](../afk/references/review-convergence.md). They own role
selection, authorship declaration, admission, repair allowance and closure.
Before supplying context/receipts or reusing receipts, read
[review evidence](../afk/references/review-evidence.md). Before `--design`, read
[external design review](../afk/references/design-review.md#external-design-review).
Reuse only the same installed revision already read and still in context;
otherwise reread it. Apply these routes for standalone invocations too.

For standalone review, run only the requested gate and return its verdict.
Follow [external review](../afk/references/external-review.md) for the distinction
between standalone invocation and driver-managed AFK sequencing.

In driver-managed AFK, opencode is an **optional** independent review by a
*different* model, through the operator's own `opencode` CLI. Run it only when
an explicit `.afk/config.md` `gates:` or `priority:` profile names `opencode`,
or when the operator invokes this skill directly. It never joins the built-in
role sequence or fallback pool. `opencode` names a CLI, not a model family, so
its independence is judged per run, against the model that reviews that change.

## The model is chosen per change

`opencode run --model` accepts any configured provider model, so the gate pins
none. It reads the change's own `Assisted-by` trailers, counts each family's
share of the lines changed, and takes the first `OPENCODE_REVIEW_LADDER`
candidate outside the families at or above `OPENCODE_REVIEW_AUTHOR_SHARE`
(default 30%).

- A family is the leading letters of the model id: `glm-5.3`, `GLM-5.3` and
  `alpha/glm-5.3` are all `glm`. Comparison is literal and aliases are not
  reconciled (`codex` and `gpt` do not match each other), so write a trailer
  with the model id the ladder spells.
- Git reads trailers from a commit message's last paragraph only.
- A commit without the trailer is human work: its lines count in the total and
  for no family.
- When no candidate is independent, the gate errors and names the authors. It
  never falls back silently.

Before a paid call, `--print-args` reports the pick. When opencode shares a
sequence with another role, use it to confirm the two roles do not resolve to
the same family; if they do, narrow the ladder or set `OPENCODE_REVIEW_MODEL`.

## Review context

Read [review evidence](../afk/references/review-evidence.md) before using
`--review-context`, `--review-phase` or `--review-receipt`.
Use `--print-prompt` to inspect the supplied section before a provider call.
Required history is validated and never silently truncated.

## Run it

Read [environment](../afk/references/environment.md) to resolve
`opencode-gate.mjs` beside this skill and bootstrap when needed.

```text
node "<helper-dir>/opencode-gate.mjs"
```

Run it in the background with a generous timeout and save stdout for the run
record. Pass through `--base <branch>`, `--commit <sha>`, `--uncommitted`, or
`--design <path>`. Use `--print-args` for the resolved model and argv, or
`--print-prompt` for the brief, without a model call. Do not poll in a sleep
loop.

Read [authorship declaration](../afk/references/external-review.md#authorship-declaration)
before choosing `--implementer`; design mode names the design author. A
declared family removes its own candidates from the ladder, exactly as it
declines any other gate.

**No commits to read.** `--uncommitted` and `--design` have no commits to
attribute, so their author families are unknown. The gate requires
`OPENCODE_REVIEW_MODEL` there and errors without it.

The gate accepts a verdict only from a complete run of its own reviewer:
`opencode` exits 0, the stream carries no error event, no denied tool was
called, and stderr shows no fallback to the default agent. The final text must
end on the verdict line. Anything else — a timeout, an abnormal exit, a
substituted agent, an empty or verdict-less answer, an oversized diff, a
missing or invalid `--design` target — is a non-zero `ERROR` with no partial
verdict. `opencode` missing, not signed in, or rate-limited is `SKIPPED` — the
reviewer is unavailable and the next family takes its place, per the shared
skip-vs-error table. A model the install does not offer is an `ERROR` instead:
opencode 1.18 reports it as an opaque server error, the same text a genuine
upstream fault prints, and its message says to check `opencode models`.

Read the verdict between the
`===== OPENCODE REVIEW (final message) =====` markers. Treat only column-0
marker lines as markers; the last END marker wins. A `SKIPPED` result is not a
verdict; record it and follow [external review](../afk/references/external-review.md) for fallback.

The gate runs `opencode run --agent afk-reviewer --model <provider/model>
--format json`. The reviewer receives the diff (or design document) in its
prompt and may read the working tree with `read`, `glob` and `grep`. Read-only
is **not enforced by construction** over the whole tool surface. The injected
agent denies file edits, shell, subagents and web tools by configuration — a
denied tool is removed from the model's tool list rather than refused at call
time (opencode 1.18) — and the gate discards a run that used one or that fell
back to the default agent. But the reviewer still loads the project's own
opencode configuration, and tools contributed by project MCP servers, language
servers or skills sit outside that list. Prefer a by-construction gate (Claude,
Codex) where both qualify.

No event of the run names the model that answered, so the gate cannot verify
identity. The receipt records the session id of the store record that does.
`--auto` and `--yolo` are never passed: a permission request is refused.

## Handle findings

Apply [review convergence](../afk/references/review-convergence.md) before triage,
repairs or re-review. Keep the issue's current finding record and allowance;
apply consuming `.afk/config.md` invariants as extra must-check lenses.

## Stop rule

Use the [canonical closure and stop rules](../afk/references/review-convergence.md)
to decide whether this revision earns the role stamp.

Report `CLEAN`, or `OUTSTANDING` with what remains. A clean pass is not
authority to merge.

## Setup

Install opencode (`npm i -g opencode-ai`) and sign in to a provider once with
`opencode auth login`. `opencode models` lists the `provider/model` ids this
install offers. The gate reads no credential file. Disable with
`OPENCODE_REVIEW_GATE=off`.

Config knobs:

- `OPENCODE_REVIEW_LADDER` (no default): the ordered candidate list,
  `provider/model,provider/model,…`. It is site configuration: unset, empty or
  malformed is an `ERROR`, never a default.
- `OPENCODE_REVIEW_MODEL` (optional): one `provider/model` that overrides the
  ladder. It is refused when its family authored the change, unless
  `OPENCODE_REVIEW_ALLOW_SAME_FAMILY=1` accepts a same-family review. It is
  required for `--uncommitted` and `--design` targets.
- `OPENCODE_REVIEW_AUTHOR_SHARE` (default `30`): the percent of changed lines
  that makes a family an author. An integer from 1 to 100; any other value is
  an `ERROR`.
- `OPENCODE_REVIEW_MAX_STEPS` (default `60`): the reviewer agent's step cap.
  At the cap opencode forces a text-only answer, which the gate still holds to
  the verdict line.
- `OPENCODE_REVIEW_MAX_CTX_BYTES` (default `400000`; a larger diff is an `ERROR`)
- `OPENCODE_REVIEW_TIMEOUT_MS` (default `900000`; shared fallback
  `AFK_REVIEW_TIMEOUT_MS`)
- `OPENCODE_REVIEW_MAX_BUFFER_BYTES` (default `67108864`, 64 MiB): the output
  buffer bound; output past it aborts the run as an `ERROR`, never a truncated
  verdict.
- `OPENCODE_GATE_BIN` (default `opencode`, resolved through `PATH`)
- `OPENCODE_GATE_FORCE_STDIN` (`1`): forces the stdin transport on any
  platform. It exists so that path is testable off Windows — a brief past the
  argv bound and a Windows script shim both take it — and it makes the review
  indirect (the brief travels on standard input). Never set it for a real
  review.

`OPENCODE_CONFIG_CONTENT` is not a gate knob: the gate merges its reviewer
agent into whatever it holds and refuses to run when the value is not a JSON
object.

Data handling: the reviewer receives the raw diff, as Claude and Kimi do —
nothing is excluded or redacted. opencode keeps the session under its own data
directory, and loads the repository's opencode configuration and instruction
files.
