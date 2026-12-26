// opencode-gate tests.
//
// Every case runs against a stub `opencode` selected through OPENCODE_GATE_BIN:
// a review is a metered call. The stub records its argv, stdin and the config
// content it was handed, then prints a scripted JSON-lines stream shaped like
// the one `opencode run --format json` writes (see
// docs/designs/specs/2026-12-26-opencode-review-gate.md).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { gateTestEnv, spawnGate } from './gate-test-env.mjs';

const GATE = fileURLToPath(new URL('../skills/afk-opencode-review/opencode-gate.mjs', import.meta.url));
const LADDER = 'alpha/glm-5.3,beta/gpt-6.1-sol,gamma/claude-opus-5-5';
const INSTRUCTION = /Your review brief is the whole of standard input, ending at EOF\./;

// A repository whose commits carry the trailer shapes the gate must tell apart.
const cwd = mkdtempSync(join(tmpdir(), 'opencode-gate-fixture-'));
const tag = cwd.split(/[\\/]/).pop();
const capture = join(tmpdir(), `${tag}-capture.json`);
const stubJs = join(tmpdir(), `${tag}-stub.cjs`);
const stubBin = join(tmpdir(), `${tag}-stub.${process.platform === 'win32' ? 'cmd' : 'sh'}`);
after(() => {
  for (const path of [cwd, capture, stubJs, stubBin]) rmSync(path, { recursive: true, force: true });
});
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Fixture');
git('config', 'user.email', 'fixture@example.com');
writeFileSync(join(cwd, 'safe.txt'), 'Review fixture\n');
git('add', '.');
git('commit', '-q', '-m', 'fixture');
const commitFile = (file, text, message, trailer = '') => {
  writeFileSync(join(cwd, file), text);
  git('add', '-A');
  git('commit', '-q', '-m', message, ...(trailer ? ['-m', trailer] : []));
  return git('rev-parse', 'HEAD');
};
// `share`: glm wrote two of seven lines, so the threshold decides whether it is an author.
git('checkout', '-q', '-b', 'share');
const glmShare = commitFile('safe.txt', 'Review fixture, revised\n', 'assisted change', 'Assisted-by: glm-5.3');
commitFile('five.txt', 'a\nb\nc\nd\ne\n', 'human change');
git('checkout', '-q', '-b', 'feature', 'main');
const glm = commitFile('safe.txt', 'Review fixture, revised\n', 'assisted change', 'Assisted-by: glm-5.3');
const human = commitFile('ten.txt', `${'line\n'.repeat(10)}`, 'human change');
// Past the native argv bound and the 64 KiB pipe buffer on its own: the brief
// cannot ride argv, and a stub that never reads stdin leaves most of it unread.
const large = commitFile('large.txt', `${'opencode review fixture line\n'.repeat(2600)}`, 'large change');
git('checkout', '-q', '-b', 'other', 'main');
const codex = commitFile('other.txt', 'other\n', 'other change', 'Assisted-by: codex-6');
const secret = commitFile('secret.txt', 'secret\n', 'secret change', 'Assisted-by: glm-secret-fixture');
git('checkout', '-q', 'share');
const designPath = join(cwd, 'design.md');
writeFileSync(designPath, '# Design\n\nA design under review.\n');

writeFileSync(stubJs, `const fs = require('node:fs');
const args = process.argv.slice(2);
const scenario = process.env.OPENCODE_STUB || 'success';
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, stdin, config: process.env.OPENCODE_CONFIG_CONTENT }));
const emit = (event) => process.stdout.write(JSON.stringify({ timestamp: 1, sessionID: 'ses_fixture0123456789abcdefg', ...event }) + '\\n');
const tool = (name) => emit({ type: 'tool_use', part: { type: 'tool', tool: name, state: { status: 'completed' } } });
const text = (value) => emit({ type: 'text', part: { type: 'text', text: value } });
const fail = (name, message, status = 1) => { emit({ type: 'error', error: { name, data: { message } } }); process.exit(status); };
// No event at all, only text that is not a run stream.
if (scenario === 'garbage') { process.stdout.write('not json\\n'); process.exit(0); }
// What opencode 1.18.35 really prints for a provider or model it cannot
// resolve: the error event alone, before any step.
if (scenario === 'opaque-model') { emit({ type: 'error', error: { name: 'UnknownError', data: { message: 'Unexpected server error. Check server logs for details.', ref: 'err_fixture01' } } }); process.exit(1); }
// Exits without reading a brief that is still arriving.
if (scenario.startsWith('early-')) {
  if (scenario === 'early-auth') emit({ type: 'error', error: { name: 'ProviderAuthError', data: { message: 'Not authenticated with provider alpha' } } });
  process.exit(1);
}
emit({ type: 'step_start', part: { type: 'step-start' } });
switch (scenario) {
  case 'auth': fail('ProviderAuthError', 'Not authenticated with provider alpha. Run \`opencode auth login\`.'); break;
  case 'rate-limit': fail('AI_APICallError', 'Too Many Requests (429)'); break;
  case 'unknown-model': fail('Error', 'Model alpha/none-9 is not available'); break;
  case 'upstream': fail('ProviderError', 'the upstream service exploded'); break;
  case 'denied-tool': tool('read'); tool('bash'); text('Looks fine.\\n\\nVerdict: APPROVE\\n'); break;
  case 'agent-fallback': process.stderr.write('agent "afk-reviewer" not found. Falling back to default agent\\n'); text('Looks fine.\\n\\nVerdict: APPROVE\\n'); break;
  case 'no-verdict': text('I looked at it.'); break;
  case 'empty': break;
  case 'nonzero': process.exit(2); break;
  case 'nonzero-review': text('Looks fine.\\n\\nVerdict: APPROVE\\n'); process.exit(1); break;
  case 'hang': setInterval(() => {}, 1000); break;
  case 'design': text('Reasoning holds.\\nSOUND'); break;
  case 'request-changes': text('A problem.\\nREQUEST CHANGES'); break;
  default: tool('read'); text('Reading the change.'); text('Looks fine.\\n\\nVerdict: APPROVE\\n');
}
`);
writeFileSync(stubBin, process.platform === 'win32'
  ? `@echo off\r\n"${process.execPath}" "${stubJs}" %*\r\n`
  : `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`);
chmodSync(stubBin, 0o755);

function run({ args = ['--commit', glm], scenario = 'success', env = {}, bin = stubBin } = {}) {
  rmSync(capture, { force: true });
  return spawnGate([GATE, ...args], {
    cwd,
    encoding: 'utf8',
    env: gateTestEnv({
      OPENCODE_GATE_BIN: bin,
      OPENCODE_STUB: scenario,
      OPENCODE_REVIEW_LADDER: LADDER,
      ...env,
    }),
  });
}
const sent = () => JSON.parse(readFileSync(capture, 'utf8'));
const modelArg = ({ args }) => args[args.indexOf('--model') + 1];
const withLadder = (env) => ({ OPENCODE_REVIEW_LADDER: LADDER, ...env });
const assertError = (result, pattern) => {
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^ERROR: /m);
  if (pattern) assert.match(result.stdout, pattern);
  assert.doesNotMatch(result.stdout, /^(?:Verdict: )?APPROVE$/m);
};
const assertSkip = (result, pattern) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^SKIPPED: /m);
  if (pattern) assert.match(result.stdout, pattern);
};

// ── the review ──────────────────────────────────────────────────────────────

test('a complete run yields the final text between markers, with a diff verdict', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '===== OPENCODE REVIEW (final message) =====\nLooks fine.\n\nVerdict: APPROVE\n===== END OPENCODE REVIEW =====\n');
});

test('a design verdict and a REQUEST CHANGES verdict are both accepted', () => {
  const override = { OPENCODE_REVIEW_LADDER: '', OPENCODE_REVIEW_MODEL: 'alpha/glm-5.3' };
  const design = run({ args: ['--design', designPath], scenario: 'design', env: override });
  assert.equal(design.status, 0, design.stdout + design.stderr);
  assert.match(design.stdout, /^SOUND$/m);
  const refused = run({ scenario: 'request-changes' });
  assert.equal(refused.status, 0, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^REQUEST CHANGES$/m);
});

test('the diff travels in the prompt, with the read-only clause and the working-tree notes', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { args, stdin } = sent();
  assert.equal(stdin, '', 'the argv transport sends nothing on stdin');
  const prompt = args.at(-1);
  assert.match(prompt, /^You are an independent senior software reviewer/);
  assert.match(prompt, /Review the single commit [a-f0-9]{40}\./);
  assert.match(prompt, /Review fixture, revised/);
  assert.match(prompt, /## Full diff/);
  assert.match(prompt, /Shell commands, file edits, subagents, web fetch and web search are denied by your permissions/);
  assert.match(prompt, /do not start subagents/);
});

test('the transcript records the stream and the stderr of the run', () => {
  const result = run({ scenario: 'agent-fallback' });
  assertError(result, /fell back to its default agent/);
  const logFile = /transcript -> (.+)/.exec(result.stderr)[1].trim();
  const transcript = readFileSync(logFile, 'utf8');
  assert.match(transcript, /"type":"text"/);
  assert.match(transcript, /\n----- stderr -----\n[\s\S]*Falling back to default agent/);
});

// ── the invocation ──────────────────────────────────────────────────────────

test('argv is exactly the documented run invocation, with the prompt as the message and no autonomy flag', () => {
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { args } = sent();
  assert.deepEqual(args.slice(0, -1), [
    'run', '--agent', 'afk-reviewer', '--model', 'beta/gpt-6.1-sol', '--format', 'json',
    '--title', `afk review: the single commit ${glm}`,
  ]);
  for (const flag of ['--auto', '--yolo', '--pure', '--attach']) assert.ok(!args.includes(flag), flag);
  assert.ok(args.every((arg) => arg !== ''), 'no empty-valued argument');
});

test('the injected agent reaches the run through OPENCODE_CONFIG_CONTENT, beside the inherited config', () => {
  const existing = JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'alpha/glm-5.3', agent: { other: { mode: 'subagent' } } });
  const result = run({ env: withLadder({ OPENCODE_CONFIG_CONTENT: existing, OPENCODE_REVIEW_MAX_STEPS: '7' }) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const config = JSON.parse(sent().config);
  assert.equal(config.$schema, 'https://opencode.ai/config.json');
  assert.equal(config.model, 'alpha/glm-5.3');
  assert.deepEqual(config.agent.other, { mode: 'subagent' });
  assert.deepEqual(config.agent['afk-reviewer'], {
    mode: 'primary', steps: 7, description: 'Read-only external review gate bundled with the afk plugin.',
    permission: { edit: 'deny', write: 'deny', bash: 'deny', task: 'deny', todowrite: 'deny', webfetch: 'deny', websearch: 'deny' },
  });
});

test('a config that is present but unusable is an error, never overwritten', () => {
  assertError(run({ env: withLadder({ OPENCODE_CONFIG_CONTENT: '{not json' }) }), /OPENCODE_CONFIG_CONTENT is set but is not a JSON object/);
});

test('the brief moves to stdin, with a fixed instruction as the message, when argv cannot carry it', () => {
  for (const [options, why] of [
    [{ args: ['--commit', large] }, 'past the native argv bound'],
    [{ env: withLadder({ OPENCODE_GATE_FORCE_STDIN: '1' }) }, 'forced'],
  ]) {
    const result = run(options);
    assert.equal(result.status, 0, `${why}: ${result.stdout}${result.stderr}`);
    const { args, stdin } = sent();
    assert.match(args.at(-1), INSTRUCTION, why);
    assert.ok(!args.some((arg) => arg.includes('senior software reviewer')), `${why}: no brief bytes on argv`);
    assert.match(stdin, /^You are an independent senior software reviewer/, why);
    assert.match(stdin, /overall verdict: APPROVE \/ APPROVE WITH COMMENTS \/ REQUEST CHANGES\./, why);
    // Head and tail both: a brief cut short anywhere would still carry its opening line.
    assert.match(stdin, /Output only the review\.\nReview phase: initial\./, `${why}: the brief arrives whole`);
  }
});

test('--print-args reports the selection, transport and argv without a model call', () => {
  for (const [options, transport, model, source] of [
    [{ args: ['--commit', glm, '--print-args'] }, 'argv', 'beta/gpt-6.1-sol', 'ladder'],
    [{ args: ['--commit', glm, '--print-args'], env: withLadder({ OPENCODE_GATE_FORCE_STDIN: '1' }) }, 'stdin', 'beta/gpt-6.1-sol', 'ladder'],
    [{ args: ['--commit', large, '--print-args'] }, 'stdin', 'alpha/glm-5.3', 'ladder'],
    [{ args: ['--commit', glm, '--print-args'], env: { OPENCODE_REVIEW_MODEL: 'alpha/glm-5.3', OPENCODE_REVIEW_ALLOW_SAME_FAMILY: 'yes' } }, 'argv', 'alpha/glm-5.3', 'override'],
  ]) {
    const result = run(options);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.transport, transport);
    assert.equal(parsed.model, model);
    assert.equal(parsed.modelSource, source);
    assert.equal(parsed.agent, 'afk-reviewer');
    assert.deepEqual(parsed.deniedPermissions, ['edit', 'write', 'bash', 'task', 'todowrite', 'webfetch', 'websearch']);
    assert.equal(parsed.args[0], 'run');
    assert.equal(parsed.args[1], '--agent');
    assert.equal(parsed.args[2], 'afk-reviewer');
    assert.equal(parsed.args[4], model);
    assert.deepEqual(parsed.args.slice(5, 7), ['--format', 'json']);
    assert.ok(!result.stdout.includes('senior software reviewer'), 'the brief is elided');
    assert.equal(existsSync(capture), false, 'nothing was spawned');
  }
});

test('--print-prompt prints the exact brief and calls no model', () => {
  const result = run({ args: ['--commit', human, '--print-prompt'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Review the single commit [a-f0-9]{40}\./);
  assert.match(result.stdout, /\+line\n\+line\n/);
  assert.equal(existsSync(capture), false);
});

test('a missing CLI is a skip that names the install', () => {
  assertSkip(run({ bin: join(cwd, 'no-such-opencode') }), /opencode CLI not found/);
});

// ── model selection ─────────────────────────────────────────────────────────

test('the model is the first ladder candidate outside the change\'s author families', () => {
  const assisted = run();
  assert.equal(assisted.status, 0, assisted.stdout + assisted.stderr);
  assert.equal(modelArg(sent()), 'beta/gpt-6.1-sol', 'glm wrote this commit');
  const humanRun = run({ args: ['--commit', human] });
  assert.equal(humanRun.status, 0, humanRun.stdout + humanRun.stderr);
  assert.equal(modelArg(sent()), 'alpha/glm-5.3', 'a human commit leaves the ladder untouched');
});

test('the author share threshold decides a minor contribution and is never relaxed by a typo', () => {
  // `share` holds two glm lines of seven.
  const minor = run({ args: ['--base', 'main'] });
  assert.equal(minor.status, 0, minor.stdout + minor.stderr);
  assert.equal(modelArg(sent()), 'alpha/glm-5.3');
  assert.match(minor.stderr, /authorship of 7 changed lines \(threshold 30%\) -> "glm" 28\.6%/);
  const major = run({ args: ['--base', 'main'], env: withLadder({ OPENCODE_REVIEW_AUTHOR_SHARE: '10' }) });
  assert.equal(major.status, 0, major.stdout + major.stderr);
  assert.equal(modelArg(sent()), 'beta/gpt-6.1-sol');
  assertError(run({ env: withLadder({ OPENCODE_REVIEW_AUTHOR_SHARE: '0' }) }), /OPENCODE_REVIEW_AUTHOR_SHARE must be an integer from 1 to 100/);
});

test('the ladder is site configuration: unset, malformed, or exhausted are errors', () => {
  assertError(run({ env: { OPENCODE_REVIEW_LADDER: '' } }), /OPENCODE_REVIEW_LADDER is unset or empty; it is site configuration and has no default/);
  assertError(run({ env: { OPENCODE_REVIEW_LADDER: 'glm-5.3' } }), /OPENCODE_REVIEW_LADDER entry 1 is not a provider\/model id/);
  assertError(run({ env: { OPENCODE_REVIEW_LADDER: 'alpha/glm-5.3,relay/glm-4.6' } }),
    /every OPENCODE_REVIEW_LADDER candidate \(alpha\/glm-5\.3, relay\/glm-4\.6\) belongs to an author family \("glm" 100%\)/);
  // Malformed is not unset: an override does not hide it.
  assertError(run({ env: { OPENCODE_REVIEW_LADDER: 'glm-5.3', OPENCODE_REVIEW_MODEL: 'alpha/gpt-6.1-sol' } }), /OPENCODE_REVIEW_LADDER entry 1 is not a provider\/model id/);
});

test('an explicit model overrides the ladder and is refused for an author family unless allowed', () => {
  const refused = run({ env: { OPENCODE_REVIEW_LADDER: '', OPENCODE_REVIEW_MODEL: 'alpha/glm-5.3' } });
  assertError(refused, /OPENCODE_REVIEW_MODEL alpha\/glm-5\.3 is in the author family "glm" \(100% of changed lines/);
  assert.match(refused.stdout, /OPENCODE_REVIEW_ALLOW_SAME_FAMILY=1/);
  const allowed = run({ env: { OPENCODE_REVIEW_LADDER: '', OPENCODE_REVIEW_MODEL: 'delta/glm-4.6', OPENCODE_REVIEW_ALLOW_SAME_FAMILY: 'on' } });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.equal(modelArg(sent()), 'delta/glm-4.6');
  assertError(run({ env: { OPENCODE_REVIEW_LADDER: '', OPENCODE_REVIEW_MODEL: 'glm-5.3' } }), /OPENCODE_REVIEW_MODEL must be a provider\/model id; got "glm-5\.3"/);
});

test('an author family no candidate names cannot be shown independent', () => {
  const result = run({ args: ['--commit', codex] });
  assertError(result, /author family "codex" \(100% of changed lines\) matches no OPENCODE_REVIEW_LADDER candidate/);
  // The override is the operator's own choice, so the unknown rule does not bind it.
  const override = run({ args: ['--commit', codex], env: withLadder({ OPENCODE_REVIEW_MODEL: 'alpha/glm-5.3' }) });
  assert.equal(override.status, 0, override.stdout + override.stderr);
});

test('messages carry the trailer\'s brand, never its raw value', () => {
  const result = run({ args: ['--commit', secret], env: { OPENCODE_REVIEW_LADDER: 'alpha/glm-5.3,relay/glm-4.6' } });
  assertError(result, /belongs to an author family \("glm" 100%\)/);
  assert.doesNotMatch(result.stdout, /glm-secret-fixture/);
  assert.doesNotMatch(result.stderr, /glm-secret-fixture/);
});

test('a target with no commits to read needs the explicit model', () => {
  const uncommitted = run({ args: ['--uncommitted'], env: { OPENCODE_REVIEW_LADDER: LADDER } });
  assertError(uncommitted, /no commits to read, so its author families are unknown; set OPENCODE_REVIEW_MODEL/);
  const design = run({ args: ['--design', designPath], env: { OPENCODE_REVIEW_LADDER: LADDER } });
  assertError(design, /no commits to read, so its author families are unknown; set OPENCODE_REVIEW_MODEL/);
});

test('an uncommitted target reviews the working tree, new files included, under the explicit model', () => {
  writeFileSync(join(cwd, 'safe.txt'), 'Review fixture, edited in the working tree\n');
  writeFileSync(join(cwd, 'brand-new.txt'), 'untracked content\n');
  try {
    const result = run({ args: ['--uncommitted'], env: { OPENCODE_REVIEW_LADDER: '', OPENCODE_REVIEW_MODEL: 'alpha/glm-5.3' } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const prompt = sent().args.at(-1);
    assert.match(prompt, /edited in the working tree/);
    assert.match(prompt, /are new and are NOT in the diff below/);
    assert.match(prompt, /"brand-new\.txt"/);
  } finally {
    git('checkout', '-q', '--', 'safe.txt');
    rmSync(join(cwd, 'brand-new.txt'), { force: true });
  }
});

test('a design target reviews the document text under the explicit model', () => {
  const result = run({ args: ['--design', designPath, '--print-prompt'], env: { OPENCODE_REVIEW_LADDER: '' } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /independent senior software architect/);
  assert.match(result.stdout, /## Design document \(.*design\.md\)\n# Design\n\nA design under review\./);
  assert.doesNotMatch(result.stdout, /## Full diff/);
});

test('a bad target is an error, and an empty one is a benign skip that needs no ladder', () => {
  assertError(run({ args: ['--commit', 'does-not-exist'], env: { OPENCODE_REVIEW_LADDER: '' } }), /does not resolve to a commit/);
  assertSkip(run({ args: ['--base', 'share'], env: { OPENCODE_REVIEW_LADDER: '' } }), /No changes found for the changes on the current branch versus share/);
});

test('the gate can be switched off', () => {
  assertSkip(run({ env: withLadder({ OPENCODE_REVIEW_GATE: 'off' }) }), /opencode gate disabled via OPENCODE_REVIEW_GATE/);
});

// ── the authorship declaration ──────────────────────────────────────────────

test('a declared implementer removes its own candidates and skips only when nothing independent is left', () => {
  const skip = run({ env: withLadder({ OPENCODE_REVIEW_LADDER: 'alpha/glm-5.3,beta/gpt-6.1-sol' }), args: ['--commit', glm, '--implementer', 'gpt'] });
  assertSkip(skip, /independence check — the implementer is codex — this gate would be reviewing its own work\./);
  const moved = run({ args: ['--commit', glm, '--implementer', 'gpt'] });
  assert.equal(moved.status, 0, moved.stdout + moved.stderr);
  assert.equal(modelArg(sent()), 'gamma/claude-opus-5-5');
  const untouched = run({ args: ['--commit', human, '--implementer', 'claude'] });
  assert.equal(untouched.status, 0, untouched.stdout + untouched.stderr);
  assert.equal(modelArg(sent()), 'alpha/glm-5.3');
});

test('a declaration the shared guard refuses is the shared independence skip', () => {
  assertSkip(run({ args: ['--commit', human, '--implementer', 'bogus'] }), /independence check — unrecognised --implementer "bogus"/);
  assertSkip(run({ args: ['--commit', human, '--implementer'] }), /independence check — --implementer was passed with no value/);
  assertSkip(run({ args: ['--commit', human, '--implementer', 'codex', '--implementer', 'claude'] }), /independence check — --implementer was declared more than once/);
});

test('the config declaration and the driver signal remove their candidates too', () => {
  mkdirSync(join(cwd, '.afk'));
  try {
    writeFileSync(join(cwd, '.afk', 'config.md'), 'implementer: gpt\n');
    const fromConfig = run({ args: ['--commit', glm] });
    assert.equal(fromConfig.status, 0, fromConfig.stdout + fromConfig.stderr);
    assert.equal(modelArg(sent()), 'gamma/claude-opus-5-5');
    writeFileSync(join(cwd, '.afk', 'config.md'), 'implementer: claude\n');
    const driver = run({ args: ['--commit', glm], env: { CLAUDECODE: '1' } });
    assert.equal(driver.status, 0, driver.stdout + driver.stderr);
    assert.equal(modelArg(sent()), 'beta/gpt-6.1-sol');
    // The declaration reaches the explicit model too: an operator's pinned
    // choice is still a reviewer of the declared family.
    const pinned = run({ args: ['--commit', human, '--implementer', 'claude'], env: { OPENCODE_REVIEW_MODEL: 'gamma/claude-opus-5-5' } });
    assertSkip(pinned, /independence check — the implementer is claude — this gate would be reviewing its own work\./);
  } finally {
    rmSync(join(cwd, '.afk'), { recursive: true, force: true });
  }
});

// ── failure directions ──────────────────────────────────────────────────────

test('an unavailable reviewer is a skip: sign-in, quota, a model the account cannot use', () => {
  assertSkip(run({ scenario: 'auth' }), /opencode is not signed in to the selected provider/);
  assertSkip(run({ scenario: 'rate-limit' }), /opencode is rate-limited or out of quota/);
  assertSkip(run({ scenario: 'unknown-model' }), /is not available through opencode/);
});

test('a model the install cannot resolve is an opaque server error: an error, with the cause the stream withholds', () => {
  // Not a skip: the same text is what a genuine upstream fault prints, and a
  // skip would hand the review to another family and hide it.
  const result = run({ scenario: 'opaque-model' });
  assertError(result, /opencode reported an error \(upstream\)/);
  assert.match(result.stdout, /check `opencode models` against "beta\/gpt-6\.1-sol"/);
  // The same error after a step started is an upstream fault without that hint.
  const late = run({ scenario: 'upstream' });
  assertError(late, /opencode reported an error \(upstream\)/);
  assert.doesNotMatch(late.stdout, /check `opencode models` against/);
});

test('a run that exits before reading the brief still reports its own error, and never a review', () => {
  // The platform may or may not surface the broken pipe; either way the error
  // event decides the direction, and an unread brief yields no verdict.
  assertSkip(run({ args: ['--commit', large], scenario: 'early-auth' }), /opencode is not signed in to the selected provider/);
  assertError(run({ args: ['--commit', large], scenario: 'early-silent' }), /exited before reading the review brief|exited 1 without an error event/);
});

test('an upstream fault is an error that names the transcript', () => {
  assertError(run({ scenario: 'upstream' }), /opencode reported an error \(upstream\)/);
});

test('a run outside the injected agent is discarded, whatever its text says', () => {
  assertError(run({ scenario: 'agent-fallback' }), /fell back to its default agent/);
  assertError(run({ scenario: 'denied-tool' }), /the reviewer called "bash", a tool the injected agent denies/);
});

test('an answer without a verdict, an empty one, or an unclean exit is an error', () => {
  assertError(run({ scenario: 'no-verdict' }), /answered without the mandated verdict line/);
  assertError(run({ scenario: 'empty' }), /returned an empty review/);
  assertError(run({ scenario: 'nonzero' }), /exited 2 without an error event/);
  assertError(run({ scenario: 'nonzero-review' }), /exited 1 without an error event/);
  assertError(run({ scenario: 'garbage' }), /produced no run events/);
});

test('a review that outlives the timeout is an error, not a skip', () => {
  assertError(run({ scenario: 'hang', env: withLadder({ OPENCODE_REVIEW_TIMEOUT_MS: '1000' }) }), /opencode review timed out after 1s with no verdict/);
});
