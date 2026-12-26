#!/usr/bin/env node
// opencode-gate.mjs — external review through the operator's `opencode` CLI.
//
// Runs a structural review of a branch/commit/uncommitted diff (or a design
// document) through `opencode run`, and prints ONLY the final review between
// markers (transcript -> log file).
//
// `opencode` has no review subcommand and no sandbox flag: a review is a
// prompt plus whatever agent `--agent` names. So this gate injects its own
// agent through OPENCODE_CONFIG_CONTENT, whose permissions leave it read, glob
// and grep (lib/gate/opencode.mjs), and puts the diff in the prompt because
// the reviewer has no shell to run git with.
//
// The model is a run argument there, so the gate chooses it per change: the
// commits' own `Assisted-by` trailers say which families wrote the change, and
// the first OPENCODE_REVIEW_LADDER candidate outside them reviews it.
//
// Usage:
//   node opencode-gate.mjs                      # current branch vs default base
//   node opencode-gate.mjs --base main          # vs an explicit base
//   node opencode-gate.mjs --commit <sha>       # one commit
//   node opencode-gate.mjs --uncommitted        # staged/unstaged/untracked
//   node opencode-gate.mjs --design <path>      # review a design doc
//   node opencode-gate.mjs --implementer claude # declare who wrote the change
//   node opencode-gate.mjs --print-args         # resolve target, model and argv; no model call
//   node opencode-gate.mjs --print-prompt       # print the exact brief; no model call
//
// Opt out with OPENCODE_REVIEW_GATE=off. Skips cleanly (exit 0) when opencode
// is missing, signed out, or rate-limited. A model the install cannot resolve
// prints an opaque server error there and is an ERROR that names the model.
// Bounded by OPENCODE_REVIEW_TIMEOUT_MS (default 15 min); a review that
// outlives it ends as a non-zero ERROR, not a skip.

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
  DENIED_PERMISSIONS, DENIED_TOOLS, DEFAULT_MAX_STEPS, OPENCODE_READONLY_BOUNDARY, OPENCODE_TOOLS_CLAUSE,
  REVIEW_AGENT, authorShares, authorshipRange, candidateFamily, classifyRunError, configContent,
  parseAuthorShare, parseLadder, parseRunEvents, readAuthorship, selectReviewer,
} from '../../lib/gate/opencode.mjs';
import { workingTreeNotes } from '../../lib/gate/diff-context.mjs';
import {
  isEnvSwitchOn, isGateDisabled, isSpawnTimeout, positiveIntEnv, reviewTimeoutMs,
} from '../../lib/gate/env.mjs';
import { classifyChildOutcome, describeChildOutcome } from '../../lib/gate/child-outcome.mjs';
import { failureDirection } from '../../lib/gate/failure.mjs';
import {
  findAfkConfig, guardFor, readConfigImplementer, resolveGuard,
} from '../../lib/gate/implementer.mjs';
import { buildDesignReviewPrompt, buildReviewPrompt } from '../../lib/gate/prompt.mjs';
import { createReceiptProtocol } from '../../lib/gate/review-receipt.mjs';
import { loadReviewContext } from '../../lib/gate/review-context.mjs';
import {
  MAX_NATIVE_ARGV_CHARS, UNSAFE_SHELL_ARG, nativeArgvBound, resolveCliBin, spawnCli, spawnViaShell,
} from '../../lib/gate/spawn.mjs';
import { collectDiff, parseTarget, readDesign, readOption, validateTarget } from '../../lib/gate/target.mjs';
import { gateWorkDir } from '../../lib/gate/workdir.mjs';

const isWin = process.platform === 'win32';
const env = process.env;
const NOT_INSTALLED = 'opencode CLI not found — install it (npm i -g opencode-ai), or set OPENCODE_GATE_BIN to its path; set OPENCODE_REVIEW_GATE=off to disable this gate.';
// `run` prints this when --agent names no agent it can use, and continues with
// its default one: an agent with write and shell tools, and not the one whose
// permissions this gate relies on.
const AGENT_FALLBACK = /Falling back to default agent/;

const { receipt, protocol, argv: receiptArgs } = createReceiptProtocol({
  label: 'OPENCODE', slug: 'opencode-gate', family: 'opencode', argv: process.argv.slice(2),
});
const { emitSkip, emitError, emitVerifiedReview, emitPreview } = protocol;

// A target that could not be parsed, or a design target naming a missing
// document, is a caller error that must surface even when the gate is off.
{
  const early = parseTarget(receiptArgs);
  if (early.kind === 'error' || early.kind === 'design') {
    const valid = validateTarget(early);
    if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
  }
}

const reviewContext = loadReviewContext({ argv: receiptArgs, target: parseTarget(receiptArgs) });
if (reviewContext.error) emitError(`cannot review — ${reviewContext.error}`, 1);
receipt.capture({ context: reviewContext });

if (isGateDisabled('OPENCODE_REVIEW_GATE')) {
  emitSkip('opencode gate disabled via OPENCODE_REVIEW_GATE.');
}

const userArgs = receiptArgs;
const printArgsOnly = userArgs.includes('--print-args');
const printPromptOnly = userArgs.includes('--print-prompt');

const target = parseTarget(userArgs);
const isDesign = target.kind === 'design';
if (isDesign || target.kind === 'error') {
  const valid = validateTarget(target);
  if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
}

// The declaration's SHAPE, as every gate reads it. `opencode` names a CLI, not
// a model family, so which candidates the declaration removes is decided per
// candidate below, against that candidate's own family.
const declaration = guardFor('opencode', userArgs);
if (!declaration.run) {
  emitSkip(`independence check — ${declaration.reason}`);
}

if (!isDesign) {
  const valid = validateTarget(target);
  if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
}

receipt.capture({ target });

let prompt;
let changedFiles = [];
let hasChanges = true;
let reviewCwd;

if (isDesign) {
  const doc = readDesign(target);
  if (doc.error) emitError(`cannot review — ${doc.error}`, 1);
  prompt = buildDesignReviewPrompt({
    scope: target.label,
    context: [
      `The design document under review is included below. ${OPENCODE_TOOLS_CLAUSE} Read any file you need to check a claim the design makes about the code. ${OPENCODE_READONLY_BOUNDARY}`,
      '',
      `## Design document (${target.path})`,
      doc.text,
    ].join('\n'),
  });
} else {
  const { diff, stat, changedFiles: files, untracked = [], worktreeRoot, error: diffError } = collectDiff(target);
  if (diffError) emitError(`cannot review — ${diffError}`, 1);
  reviewCwd = worktreeRoot;
  changedFiles = files;
  hasChanges = Boolean(diff.trim() || changedFiles.length);

  // Bytes, not String#length: a CJK diff is ~3 bytes per UTF-16 unit. A
  // truncated diff would let part of a change be approved unseen.
  const maxCtx = positiveIntEnv('OPENCODE_REVIEW_MAX_CTX_BYTES', 400000);
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (diffBytes > maxCtx) {
    emitError(
      `diff is ${diffBytes} bytes, over the ${maxCtx}-byte budget. A truncated diff cannot be reviewed honestly — the old side of a modification and any deletion would simply be missing. Scope the review (--commit <sha>) or raise OPENCODE_REVIEW_MAX_CTX_BYTES.`,
      1,
    );
  }
  prompt = buildReviewPrompt({
    scope: target.label,
    context: [
      `The diff is included below (${target.command}). ${OPENCODE_TOOLS_CLAUSE} The diff and any file list below are authoritative for what changed. ${OPENCODE_READONLY_BOUNDARY}`,
      ...workingTreeNotes({ target, untracked }),
      '',
      `## Diff stat\n${stat}`,
      '',
      `## Full diff\n${diff}`,
    ].filter(Boolean).join('\n'),
  });
}

prompt += `\n${reviewContext.section}`;

if (printPromptOnly) {
  emitPreview(`${prompt}\n`);
  process.exit(0);
}

// Before the model is chosen: nothing to review means no reviewer is needed,
// and a benign skip must not depend on site configuration being complete.
if (!hasChanges) emitSkip(`No changes found for ${target.label}.`);

// ── who wrote the change, and who may review it ────────────────────────────

const share = parseAuthorShare(env.OPENCODE_REVIEW_AUTHOR_SHARE);
if (!share.ok) emitError(`cannot review — ${share.reason}`, 1);
const ladderSpec = parseLadder(env.OPENCODE_REVIEW_LADDER);
// Malformed is not the same as unset: a value that is present but unusable is
// refused even when OPENCODE_REVIEW_MODEL makes the ladder irrelevant, because
// it is a configuration error that would otherwise surface only on the day
// the override is removed.
if (!ladderSpec.ok && !ladderSpec.unset) emitError(`cannot review — ${ladderSpec.reason}`, 1);

const scope = authorshipRange(target);
const history = scope.readable ? readAuthorship(scope.range) : { ok: true, records: [] };
if (!history.ok) emitError(`cannot read the authorship of ${target.label} — ${history.reason}`, 1);
const shares = authorShares(history.records, share.value);

// Brands only, never a raw trailer value: both streams are read by a driver
// that screens the marker block, and a trailer is free text.
const describeAuthors = () => (shares.brands.length
  ? shares.brands.map((entry) => (entry.brand === null
    ? `an unreadable trailer ${entry.share}%${entry.author ? ' (author)' : ''}`
    : `"${entry.brand}" ${entry.share}%${entry.author ? ' (author)' : ''}`)).join(', ')
  : 'no Assisted-by trailers');
process.stderr.write(scope.readable
  ? `[opencode-gate] authorship of ${shares.totalLines} changed lines (threshold ${share.value}%) -> ${describeAuthors()}\n`
  : '[opencode-gate] authorship -> no commits to read for this target; the model must be set explicitly\n');

const declared = readOption(userArgs, '--implementer').value;
const configImplementer = readConfigImplementer(findAfkConfig());
const selection = selectReviewer({
  readable: scope.readable,
  ...shares,
  threshold: share.value,
  ladder: ladderSpec.ok ? ladderSpec.ladder : [],
  override: (env.OPENCODE_REVIEW_MODEL || '').trim(),
  allowSameFamily: isEnvSwitchOn('OPENCODE_REVIEW_ALLOW_SAME_FAMILY'),
  // The shared guard, applied per candidate: a declared family removes its own
  // candidates the same way it declines a sibling gate.
  eligible: (candidate) => resolveGuard({
    gateFamily: candidateFamily(candidate), flagValue: declared, configValue: configImplementer, env,
  }),
});
if (!selection.ok) {
  if (selection.skip) emitSkip(`independence check — ${selection.skip}`);
  emitError(`cannot select a reviewer independent of the change — ${selection.reason}`, 1);
}
receipt.capture({ selection: {
  model: selection.model,
  effort: null,
  sources: { model: selection.source, effort: 'none' },
} });
process.stderr.write(`[opencode-gate] model -> ${selection.model} (from OPENCODE_REVIEW_${selection.source === 'ladder' ? 'LADDER' : 'MODEL'})\n`);

const maxSteps = positiveIntEnv('OPENCODE_REVIEW_MAX_STEPS', DEFAULT_MAX_STEPS);
const config = configContent({ existing: env.OPENCODE_CONFIG_CONTENT, steps: maxSteps });
if (!config.ok) emitError(`cannot review — ${config.reason}`, 1);

// ── the invocation ─────────────────────────────────────────────────────────

const timeoutMs = reviewTimeoutMs('opencode');
const title = `afk review: ${target.label}`;
// `run` reads standard input to EOF when it is not a terminal and appends it
// to its message, so the brief travels there whenever argv cannot carry it.
const STDIN_INSTRUCTION = 'Your review brief is the whole of standard input, ending at EOF. Follow it exactly. Do NOT modify, create, stage, commit or delete any file - review only.';
const runArgs = (message) => ['run', '--agent', REVIEW_AGENT, '--model', selection.model, '--format', 'json', '--title', title, message];

const selectedBin = resolveCliBin((env.OPENCODE_GATE_BIN || '').trim() || 'opencode');
// Changing the review cwd must not change an explicit caller-selected executable.
const bin = reviewCwd && selectedBin && !isAbsolute(selectedBin) && /[\\/]/.test(selectedBin)
  ? resolve(selectedBin) : selectedBin;

// OPENCODE_GATE_FORCE_STDIN exists because a brief past the argv bound and the
// Windows shim path are otherwise unreachable in the platforms tests run on.
// It forces the TRANSPORT, never the platform.
const forceStdin = isEnvSwitchOn('OPENCODE_GATE_FORCE_STDIN');
const promptOnStdin = forceStdin || nativeArgvBound(bin, runArgs(prompt)) > MAX_NATIVE_ARGV_CHARS;

if (printArgsOnly) {
  emitPreview(`${JSON.stringify({
    bin,
    reviewCwd: reviewCwd ?? null,
    model: selection.model,
    modelSource: selection.source,
    authors: shares.brands.filter((entry) => entry.author).map((entry) => entry.brand),
    authorShareThresholdPercent: share.value,
    kind: target.kind,
    base: target.base ?? null,
    commit: target.commit ?? null,
    label: target.label,
    command: target.command ?? null,
    hasChanges,
    changedFiles,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    // The invocation SHAPE is part of the contract: each transport below is
    // silent when it fails to deliver the brief, and looks like a reviewer
    // that did not answer.
    transport: promptOnStdin ? 'stdin' : 'argv',
    agent: REVIEW_AGENT,
    deniedPermissions: [...DENIED_PERMISSIONS],
    maxSteps,
    // The merged content is not printed: an inherited OPENCODE_CONFIG_CONTENT
    // may hold anything, and the agent above is what this gate adds to it.
    args: runArgs(promptOnStdin ? STDIN_INSTRUCTION : `<${Buffer.byteLength(prompt, 'utf8')}B structural review prompt>`),
    reviewPhase: reviewContext.phase,
    reviewContextDigest: reviewContext.digest,
    timeoutMs,
  }, null, 2)}\n`);
  process.exit(0);
}

const workDir = gateWorkDir('opencode-gate-');
if (workDir.error) emitError(workDir.error, 1);
const logFile = join(workDir.path, 'opencode.log');

const maxBufferBytes = positiveIntEnv('OPENCODE_REVIEW_MAX_BUFFER_BYTES', 64 * 1024 * 1024);
const spawnOpts = {
  cwd: reviewCwd,
  // SPREAD, never a bare object: `env` REPLACES the environment, and losing
  // PATH would make every run an ENOENT, classified below as "not installed".
  env: { ...env, OPENCODE_CONFIG_CONTENT: config.content },
  encoding: 'utf8',
  maxBuffer: maxBufferBytes,
  timeout: timeoutMs,
  killSignal: 'SIGKILL',
};
process.stderr.write(
  `[opencode-gate] ${bin} run --agent ${REVIEW_AGENT} --model ${selection.model} --format json`
  + ` (${changedFiles.length} files, ${Buffer.byteLength(prompt, 'utf8')}B prompt via ${promptOnStdin ? 'stdin' : 'argv'})\n`,
);
process.stderr.write(`[opencode-gate] timeout -> ${timeoutMs}ms\n`);
process.stderr.write(`[opencode-gate] transcript -> ${logFile}\n`);

// NO SHELL while the brief rides argv: Node concatenates argv UNESCAPED under
// one (DEP0190), so cmd.exe would tear the multi-line prompt apart. The
// shell path therefore always carries the brief on stdin, and only a Windows
// script shim takes it.
let args = runArgs(promptOnStdin ? STDIN_INSTRUCTION : prompt);
let res;
if (promptOnStdin) {
  // spawnCli hands a shim the payload as an inherited descriptor, never Node's
  // `input`, which deadlocks under cmd.exe.
  res = spawnCli(bin, args, { ...spawnOpts, input: prompt });
} else {
  res = spawnSync(bin, args, { ...spawnOpts, shell: false });
  if (isWin && res.error && res.error.code === 'EINVAL') {
    args = runArgs(STDIN_INSTRUCTION);
    process.stderr.write(`[opencode-gate] script shim detected; brief on stdin, via shell\n`);
    res = spawnViaShell(bin, args, { ...spawnOpts, input: prompt });
  }
}

receipt.capture({ execution: { exitCode: res.status ?? null, signal: res.signal ?? null, completion: null } });

const out = res.stdout || '';
const err = res.stderr || '';
try {
  const fd = openSync(logFile, 'w');
  writeSync(fd, `${out}\n----- stderr -----\n${err}`);
  closeSync(fd);
} catch {
  // The transcript is a convenience; losing it must not fail the review.
}

// (0) A missing executable is unavailability; an argument no shell can carry
// is operator input to fix, never a reason to hand the review elsewhere.
if (res.error && res.error.code === UNSAFE_SHELL_ARG) {
  emitError(
    `cannot review this target: ${res.error.message}. This CLI is installed as a Windows script shim, `
    + 'which forces a shell; rename the ref, or install the CLI as a native binary so its arguments never pass through cmd.exe.',
    1,
  );
}
if (res.error && res.error.code === 'ENOENT') emitSkip(NOT_INSTALLED);
if (!out.trim() && /is not recognized as|command not found|no such file/i.test(err)) emitSkip(NOT_INSTALLED);

// (a) The process did not end on its own terms. A timeout is an ERROR, never
// a SKIPPED: the driver reads a skip as "unavailable, fall back", and a hang
// says nothing about availability. Both fields are printed — ENOBUFS arrives
// with SIGKILL also set.
if (isSpawnTimeout(res)) {
  emitError(
    `opencode review timed out after ${Math.round(timeoutMs / 1000)}s with no verdict. `
    + `Raise OPENCODE_REVIEW_TIMEOUT_MS or AFK_REVIEW_TIMEOUT_MS, or narrow the target. Transcript: ${logFile}`,
    1,
  );
}
const outcome = classifyChildOutcome(res);
// Where the platform surfaces the broken pipe, a run that exited before the
// brief arrived reports EPIPE: the one launch error that is not one, because
// only the run's own error event can say why it left — an auth failure there
// is a skip, not an unclassified launch failure.
const epipe = res.error?.code === 'EPIPE';
if (outcome && !epipe && outcome.kind !== 'nonzero') {
  const bufferNote = res.error?.code === 'ENOBUFS'
    ? ` Output exceeded the ${maxBufferBytes}-byte buffer; raise OPENCODE_REVIEW_MAX_BUFFER_BYTES.` : '';
  emitError(`${describeChildOutcome('opencode', outcome)}; no review was accepted.${bufferNote} Transcript: ${logFile}`, 1);
}

const stream = parseRunEvents(out);
if (stream.malformed) {
  process.stderr.write(`[opencode-gate] ${stream.malformed} non-JSON stdout line(s) ignored; see transcript\n`);
}

// (b) An error event is the run's own report, read before the exit code.
const failure = stream.errors.at(-1);
if (failure) {
  const code = classifyRunError(failure.error);
  const detail = JSON.stringify(failure.error ?? null).replace(/\s+/g, ' ').trim().slice(0, 300);
  const direction = failureDirection(code);
  if (direction === 'skip' && code === 'auth') {
    emitSkip(`opencode is not signed in to the selected provider — run \`opencode auth login\`, or set OPENCODE_REVIEW_GATE=off to disable this gate. ${detail}`);
  }
  if (direction === 'skip' && code === 'rate_limit') {
    emitSkip(`opencode is rate-limited or out of quota — this gate cannot run right now; the next gate in priority should take its place. ${detail}`);
  }
  if (direction === 'skip') {
    emitSkip(`Model "${selection.model}" is not available through opencode — check \`opencode models\` and OPENCODE_REVIEW_LADDER / OPENCODE_REVIEW_MODEL. ${detail}`);
  }
  // Measured on opencode 1.18.35: a provider or model the install cannot
  // resolve fails before its first step with an opaque server error, which is
  // also what a genuine upstream fault looks like. It stays an ERROR; naming
  // the likely cause is the most the stream allows.
  const unresolvableModel = code === 'upstream' && !stream.events.some((event) => event.type !== 'error');
  const hint = unresolvableModel
    ? ` The run failed before its first step; a model this install does not offer reports exactly this (opencode 1.18) — check \`opencode models\` against "${selection.model}".` : '';
  emitError(`opencode reported an error (${code}): ${detail}${hint} Transcript: ${logFile}`, res.status || 1);
}

// A brief the run never finished reading cannot have been reviewed, whatever
// text follows: opencode exits this way when it rejects the invocation.
if (epipe) {
  emitError(`opencode exited before reading the review brief; no review was accepted. Transcript: ${logFile}`, 1);
}

// (c) The review must be the injected agent's. stderr first: a run that fell
// back to the default agent was never read-only, whatever its text says. A
// review ABOUT this gate could match its own text in tool output; that path
// is an ERROR either way, never a verdict.
if (AGENT_FALLBACK.test(err)) {
  emitError(
    'opencode did not find the injected reviewer agent and fell back to its default agent, which holds '
    + 'write and shell tools. The review is discarded rather than presented as read-only. This means the '
    + 'agent configuration key changed in the installed opencode version; update this gate. Transcript: '
    + `${logFile}`,
    1,
  );
}
const deniedTool = stream.tools.find((tool) => DENIED_TOOLS.includes(tool));
if (deniedTool) {
  emitError(
    `the reviewer called ${JSON.stringify(deniedTool)}, a tool the injected agent denies; the run was not `
    + 'confined to the agent this gate injected, so the review is discarded. Transcript: '
    + `${logFile}`,
    1,
  );
}

// No event names the model: the session id is the locator of the store record
// that does, which is what makes the identity auditable by hand.
receipt.capture({ model: {
  observed: null,
  verification: 'unavailable',
  reason: 'the opencode run stream names no model; its session record does',
  ...(stream.sessionId ? { session: stream.sessionId } : {}),
} });

// (d) Exit 1 with no error event is a run that stopped without saying why.
if (outcome) {
  emitError(`${describeChildOutcome('opencode', outcome)} without an error event; any output is not a verdict. Transcript: ${logFile}`, outcome.status ?? 1);
}
if (!stream.events.length) {
  emitError(`opencode produced no run events (exit ${res.status}) for model "${selection.model}"; no review was accepted. Transcript: ${logFile}`, res.status || 1);
}

emitVerifiedReview(stream.review, {
  requireVerdict: true,
  mode: isDesign ? 'design' : 'diff',
  emptyMessage: `opencode returned an empty review for model "${selection.model}" (the step cap may have been reached, or a read it needed was denied). Transcript: ${logFile}`,
  missingVerdictMessage: `opencode answered without the mandated verdict line; the review is discarded rather than presented as a verdict. Transcript: ${logFile}`,
});
process.exit(res.status ?? 1);
