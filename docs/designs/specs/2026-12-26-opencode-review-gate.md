# opencode review gate: a plan-billed, author-aware reviewer

## Problem

afk's external gates come in two kinds: subscription CLIs driven headless
(Codex, Claude, Kimi, Gemini) and REST fallbacks (GLM, DeepSeek, MiMo).
`opencode` — the CLI this plugin's hosts already run — has no gate, so an
operator whose models are billed through it falls back to a
snapshot-over-REST review.

Two properties make `opencode` different from the other CLI gates and shape
the design:

- **Its model is chosen per run.** `opencode run --model <provider/model>`
  accepts any configured provider. A gate with one pinned model would either
  pin a model the site does not have or inherit whatever the interactive
  session selected. Here the gate derives the change's author families from
  the commits themselves and picks the first model outside them.
- **Its read-only boundary is configuration.** There is no `review`
  subcommand and no sandbox flag; the tool list is what an agent's
  `permission` block says it is. The gate injects its own agent so it never
  depends on one defined in the reviewed project.

## Observed CLI behaviour

Three sources, kept apart on purpose.

**Reported measurements (opencode 1.18.x), relied on and not re-run here:**

- a tool an agent denies is removed from the model's tool list entirely, so
  the model never spends a call on it;
- the session record in opencode's store carries the model that actually ran.

**Read from the installed opencode 1.18.35 bundle (Linux x64, 2026-12-26),
no model call:**

| Surface | Observation |
| --- | --- |
| `opencode run --help` | `--agent <name>`, `--model` in `provider/model` form, `--format default\|json`, `--title`, the message as positionals |
| stdin | when stdin is not a TTY, `run` reads it to EOF and appends it to the message |
| `--format json` | one JSON object per stdout line: `{ type, timestamp, sessionID, ... }` with `type` one of `step_start`, `step_finish`, `tool_use` (`part.tool`), `text` (`part.text`, emitted once the part is finished) and `error` (`error`) |
| identity | no JSON event names the model; the session id rides every event |
| exit code | 1 after any `error` event, otherwise 0 |
| `--agent` | an agent that is missing or not a primary agent prints `Falling back to default agent` on stderr and continues with the default agent |
| permissions | without `--auto`/`--yolo` (never passed here) a permission request is auto-rejected |
| `OPENCODE_CONFIG_CONTENT` | parsed as JSON and merged last, at local scope |
| config keys | agents live under `agent` (a name-keyed object); an agent takes `mode`, `steps`, `permission`, `prompt`, `description`; per-agent `permission` overrides the top-level one |
| permission keys | `read`, `edit`, `glob`, `grep`, `list`, `bash`, `task`, `external_directory`, `lsp`, `skill` take a rule; `todowrite`, `question`, `webfetch`, `websearch`, `doom_loop` take a flat action; unknown keys are rules for tools of that name |
| `edit` | the `edit`, `write` and `patch` tools all resolve to the `edit` permission |

The published schema at `opencode.ai/config.json` already marks the `agent`
key deprecated in favour of `agents`. That drift is the reason for the
substitution detection in decision 5.

**Run against the installed opencode 1.18.35 in an empty directory, with a
model no provider offers (so no model call could happen):**

- with the injected `OPENCODE_CONFIG_CONTENT` and
  `--agent afk-reviewer`: exit 1, stderr empty, and exactly one stdout line,
  `{"type":"error","timestamp":…,"sessionID":"ses_…","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_…"}}}`.
  No fallback notice and no config complaint: the installed version accepts
  the `agent` key and resolves the injected agent.
- without the agent and without the config: the same line. The opaque error
  belongs to the unresolvable model, not to anything this gate injects.
- So a model the install cannot offer does not say so. It fails before its
  first step with the text a genuine server fault also prints, which is why
  decision 12 keeps it an `ERROR` and only names the likely cause.

## Decisions

1. **`opencode` is an explicit-profile role family.** Like DeepSeek, MiMo and
   Gemini it is valid in `gates:`, `priority:` and handoff role flags, is a
   receipt family, and is never a built-in fallback. It is a CLI family, not
   a model family: `--implementer opencode` stays unrecognised, and the
   authors of a change made through opencode are declared by their models'
   families.
2. **Invocation.**
   `opencode run --agent afk-reviewer --model <provider/model> --format json
   --title <title> <prompt>`, spawned without a shell. The review is the last
   `text` event and must end on the shared verdict line. The transcript
   (stdout, then stderr) goes to a log file in the gate's work directory, as
   the Kimi gate does. The run is bounded by `OPENCODE_REVIEW_TIMEOUT_MS`
   (default 15 minutes, `AFK_REVIEW_TIMEOUT_MS` as the shared fallback).
3. **The prompt moves to stdin when argv cannot carry it.** A prompt past
   the shared native argv bound, or one that would have to cross a Windows
   script shim, is sent on stdin with a one-line instruction in the message
   positional; opencode appends stdin to the message, so the model receives
   the same brief. `OPENCODE_GATE_FORCE_STDIN=1` forces that path on any
   platform so it stays testable off Windows.
4. **The reviewer agent is injected.** The gate builds
   `OPENCODE_CONFIG_CONTENT` holding one agent, `afk-reviewer`: `mode`
   `primary`; `permission` denying `edit`, `write`, `bash`, `task`,
   `todowrite`, `webfetch` and `websearch`; and a step cap
   (`OPENCODE_REVIEW_MAX_STEPS`, default 60). `read`, `glob` and `grep` stay
   available. An existing `OPENCODE_CONFIG_CONTENT` is parsed, the agent is
   added beside its keys, and the result is re-serialised; a value that is
   not a JSON object is an `ERROR`, never overwritten. The gate reads no
   opencode credential, auth or store file; local presence means the binary
   resolves through `resolveCliBin`.
5. **A substituted agent is detected, not trusted.** The gate discards a run
   whose stderr shows opencode falling back to its default agent, and a run
   whose stream shows a tool the injected agent denies (`edit`, `write`,
   `patch`, `bash`, `task`, `todowrite`, `webfetch`, `websearch`). Without
   this a config-key rename would turn every review into a default-agent
   review with write and shell tools, presented as read-only.
6. **Authors come from `Assisted-by` trailers.** One `git log` call prints,
   per commit, a marker line carrying its `Assisted-by` trailers, then that
   commit's numstat; a commit's trailers and its lines therefore always stay
   paired. Share is lines changed (additions plus deletions), merge commits
   and binary files skipped. A brand at or above `OPENCODE_REVIEW_AUTHOR_SHARE`
   (default 30) percent of all lines is an author. Commits without the
   trailer are human and count only in the denominator. A commit with several
   trailers attributes its lines to each; the same brand twice on one commit
   counts once. A single-commit target is read with `--no-walk`: `git log
   --no-merges <merge>` hides the merge and walks on into its ancestors, which
   would attribute an older commit's trailers to the target.
7. **A model's family is its brand**: the leading letters of the model id,
   lower-cased, after any `provider/` prefix (`glm-5.3` → `glm`,
   `DeepSeek-V4-Pro` → `deepseek`, `gemini4` → `gemini`). The rule reads the
   ladder and the trailers alike, so a family is matched only when both spell
   it the same way (`kimi-code/k3` brands as `k`, and a ladder entry that
   spells the family another way does not match it: that is the unknown-author
   error below, never a pass).
   It lives beside the other identity rules in
   `lib/gate/model-identity.mjs`.
8. **Model selection.**
   - `OPENCODE_REVIEW_LADDER="provider/model,…"` is site configuration with
     no default; unset is an `ERROR` that says so, unless the override below
     is set. The pick is the first candidate whose brand is not an author.
   - A ladder that is present but malformed (an empty segment, an id without
     a provider, a repeated candidate) is an `ERROR` even with an override:
     a typo is a configuration error, not an unset variable.
   - `OPENCODE_REVIEW_MODEL=provider/model` overrides explicitly. If its
     brand is an author the gate refuses unless
     `OPENCODE_REVIEW_ALLOW_SAME_FAMILY=1`.
   - If every candidate is an author the gate errors, naming the authors and
     the ladder; it never falls back silently.
   - A trailer whose brand matches no ladder candidate is unknown: ignored
     under the threshold, an `ERROR` at or above it, because independence
     from a family the gate cannot locate cannot be shown. A trailer whose
     value has no leading brand token is treated the same way.
   - The unknown rule governs the ladder pick only. An explicit override is
     the operator's own choice, as it must be for an uncommitted target where
     no author is known at all; the gate refuses only a same-brand author.
   - A target with no diff is a benign `SKIPPED` before any of this: nothing
     to review needs no model and no ladder.
9. **The authorship declaration still applies.** `--implementer`, the config
   `implementer:` line and `CLAUDECODE` keep their sibling semantics: a
   malformed or unrecognised declaration is the shared `independence check`
   skip, and a declared family removes its candidates from the pick. A
   candidate's family is read from its brand, or from the whole id when the
   brand names none. In the override path the same guard decides against the
   override's family: `--implementer glm` declines a GLM override as it
   declines the GLM gate, and `OPENCODE_REVIEW_ALLOW_SAME_FAMILY` forgives a
   trailer, never a declaration. When the declaration alone rules out every
   non-author candidate the gate skips, as every sibling does for that
   declaration; when the author families do, it is an `ERROR`.
10. **Unknown authorship needs an explicit model.** `--uncommitted` and
    `--design` targets have no commits to read; the gate requires
    `OPENCODE_REVIEW_MODEL` there.
11. **Receipts.** The receipt records the requested model and whether it came
    from the ladder or the override. The model capture gains an optional
    `session` field holding the session id from the events — the locator of
    the store record that names the model that ran. No event names the model,
    so identity stays `unavailable` and the checker holds `opencode` to the
    Codex/Kimi rule: a completed review is exit code 0, not a verified
    identity.
12. **Failure direction reuses the shared table.** An `error` event is
    classified as `auth`, `rate_limit` or `model_unavailable` when its text
    says so (a `SKIPPED`), and as an unclean round otherwise (an `ERROR`).
    A model the install cannot resolve prints an opaque server error (see
    above), so it lands on the `ERROR` side, with the model named; classifying
    that text as unavailable would also skip every genuine server fault.
    A timeout, an abnormal exit, a missing binary and an invalid config value
    keep their sibling directions: error, error, skip, error. A run that
    exits before reading the brief is read the way the agy runner reads one:
    its error event still decides, and otherwise no text it left is a review.

The diff (or design document) is in the prompt, with the working-tree notes
the other read-tool gates use, because the reviewer has no shell to run git
with. An oversized diff is an `ERROR`, never a truncation.

## Not in this change

- **Verifying identity from opencode's store.** Reading it needs `node:sqlite`
  (not in the Node 20 baseline) or a second CLI process with no stable read
  command. The session id in the receipt is what makes that audit possible
  by hand.
- **Disabling the project's own opencode configuration.** The reviewer loads
  it. Tools contributed by project MCP servers, LSPs and skills are outside
  the denied list, which is why read-only is not claimed by construction over
  the whole tool surface. `OPENCODE_DISABLE_PROJECT_CONFIG` was not measured
  and would also drop project-level providers.
- **Alias-aware brand matching.** `codex` and `gpt`, or `opus` and `claude`,
  are not reconciled. Literal comparison fails closed: a significant
  unmatched brand is an `ERROR`, never a silent pass.
- **Per-run model or effort qualifiers on the `-opencode` role flag.** The
  model is site configuration.
- **Other attribution trailers.** Only `Assisted-by` is read. A repository
  that attributes model work with `Co-authored-by` has no authors this gate
  can see, and every candidate stays eligible.

## Files

| Path | Change | Reason |
| --- | --- | --- |
| `skills/afk-opencode-review/{SKILL.md,opencode-gate.mjs}` | add | gate |
| `lib/gate/opencode.mjs` | add | authorship parsing, shares, ladder selection, agent/config merge, event parsing |
| `lib/gate/opencode.test.mjs`, `scripts/opencode-gate.test.mjs` | add | unit and end-to-end tests, the latter against a stub CLI |
| `lib/gate/model-identity.mjs` | edit | `modelBrand` |
| `lib/gate/spawn.mjs` | edit | share the native argv bound with the Kimi gate |
| `lib/gate/env.mjs` | edit | one reader for the gates' on switches |
| `lib/gate/review-receipt.mjs` | edit | `opencode` family, optional `session`, completion and identity rules |
| `lib/evaluation/{scenarios,native-control}.mjs` | edit | recognise the gate skill; the issue-112 campaign keeps its frozen forms |
| `scripts/gate-test-env.mjs` | edit | scrub opencode environment in tests |
| `skills/afk-kimi-review/kimi-gate.mjs`, `skills/afk-codex-review/codex-gate.mjs` | edit | import the shared helpers instead of their own copies |
| `skills/afk/SKILL.md`, `skills/afk/references/*.md` | edit | family lists and the role rule |
| `README.md`, `templates/afk-config.example.md` | edit | setup docs |
| `lib/gate/diff-context.mjs` | edit | consumer list |
| tests under `scripts/` and `lib/` | edit | parity, receipts, routing |
| version manifests | generated | `npm run sync` after the 1.4.4 → 1.4.5 bump |

## Test plan

Stub `opencode` only; CI makes no live call. Every test that reaches a spawn
pins `OPENCODE_GATE_BIN` to the stub or to a path that cannot exist.

- shares: trailers paired with their own numstat against a real temporary
  repository, several trailers on one commit, merges and binaries skipped,
  the exact threshold, human commits in the denominator only;
- brand extraction; ladder parsing; threshold parsing;
- ladder pick, override refusal and allowance, unknown brand under and at the
  threshold, exhaustion, unreadable authorship, the declaration guard in both
  paths;
- config-content merge with the variable absent, valid and invalid;
- event parsing: final text, verdict, session id, error and tool events;
- end to end: argv shape, injected agent on the child environment, verdict
  between markers, transcript, timeout, substitution, failure directions,
  both transports, receipts, `--print-args` and `--print-prompt`.

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| A later opencode renames the `agent` config key | the agent is not found | substitution detection discards the run instead of reviewing with the default agent |
| An unresolvable ladder entry | an opaque `ERROR` on every run, one sticky retry, then fallback | the error names the model and `opencode models`; the operator corrects the ladder |
| Other real `error` event texts differ from the assumed shapes | an unavailable reviewer errors instead of skipping | the error names the transcript; only a class on the skip side may skip |
| A trailer spells a model unlike the ladder does | an unknown author errors, or a literal mismatch passes | doctrine asks for the model id as the ladder spells it; both directions are documented |
| A trailer sits outside the message's last paragraph | git does not report it, and its family stays eligible | the doctrine's commit convention puts trailers in the last paragraph |
| stdin transport unexercised against a real run | a long prompt or a Windows shim fails to deliver the brief | forced in tests; reported as unverified until a live run |
| Changing `model-identity.mjs` and `review-receipt.mjs` | the direction-audit qualification reports `qualification_stale` | already stale on `main`; requalification is the existing procedure |
