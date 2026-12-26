// Unit tests for the opencode gate's pure logic: authorship parsing, shares,
// brand extraction, ladder selection, the injected agent's config merge and
// the run stream's event parsing. The authorship reader runs against a real
// temporary repository, because its format string exists to interrogate git's
// actual output; everything else is pure.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { modelBrand } from './model-identity.mjs';
import {
  DEFAULT_AUTHOR_SHARE_PERCENT, DEFAULT_MAX_STEPS, DENIED_PERMISSIONS, REVIEW_AGENT,
  authorshipLogArgs, authorshipRange, authorShares, candidateFamily, classifyRunError, configContent,
  parseAuthorShare,
  parseAuthorshipLog, parseLadder, parseModelId, parseRunEvents, readAuthorship, reviewerAgent,
  selectReviewer,
} from './opencode.mjs';

const sha = (char) => char.repeat(40);
const commit = (id, lines, ...trailers) => ({ id, trailers, lines });
const shares = (records, threshold = DEFAULT_AUTHOR_SHARE_PERCENT) => authorShares(records, threshold);
const authored = (...records) => shares(records);
const pick = (options) => selectReviewer({ readable: true, ...options });
const LADDER = ['alpha/glm-5.3', 'beta/gpt-6.1-sol', 'gamma/claude-opus-5-5'];
const REFUSED = { candidate: 'alpha/glm-5.3', brand: 'glm', cause: 'author' };

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// One temporary repository with every authorship shape the reader must tell
// apart: a human commit, an assisted commit, a commit with two trailers, a
// binary-only commit, and a side branch merged back in.
function withAuthorshipRepo(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'opencode-authorship-'));
  try {
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.com');
    writeFileSync(join(cwd, 'a.txt'), 'one\ntwo\nthree\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'base');
    git(cwd, 'checkout', '-q', '-b', 'feature');
    const amend = (file, content, message, trailers = '') => {
      writeFileSync(join(cwd, file), content);
      git(cwd, 'add', '.');
      // Git reads trailers from the commit's last paragraph only, so several
      // trailers share one paragraph, as a real commit message puts them.
      git(cwd, 'commit', '-q', '-m', message, '-m', trailers);
      return git(cwd, 'rev-parse', 'HEAD');
    };
    const ids = {
      human: amend('a.txt', 'one\nTWO\nfour\n', 'human change'),
      glm: amend('b.txt', 'a\nb\nc\nd\ne\nf\n', 'assisted change', 'Assisted-by: glm-5.3'),
      several: amend('c.txt', 'x\ny\nz\n', 'two assistants', 'Assisted-by: DeepSeek-V4-Pro\nAssisted-by: kimi-code/k3'),
    };
    ids.binary = amend('blob.bin', Buffer.from([0, 1, 2, 0, 0, 3]), 'binary change', 'Assisted-by: kimi-code/k3');
    git(cwd, 'checkout', '-q', '-b', 'side', 'main');
    ids.side = amend('s.txt', 's\ns\n', 'side change', 'Assisted-by: kimi-code/k3');
    git(cwd, 'checkout', '-q', 'feature');
    git(cwd, 'merge', '-q', '--no-ff', 'side', '-m', 'merge side');
    ids.merge = git(cwd, 'rev-parse', 'HEAD');
    const read = (...range) => readAuthorship(range, { cwd });
    return fn({ cwd, ids, log: read('main..HEAD'), read });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// ── brand ───────────────────────────────────────────────────────────────────

test('a model brand is the leading token of its model id, digits and provider dropped', () => {
  for (const [value, brand] of [
    ['glm-5.3', 'glm'], ['DeepSeek-V4-Pro', 'deepseek'], ['GLM-5.3', 'glm'],
    ['claude-haiku-4-5-20251001', 'claude'], ['gemini4', 'gemini'], ['gpt-6.1-sol', 'gpt'],
    ['alpha/glm-5.3', 'glm'], ['alpha/beta/glm-5.3', 'glm'], [' gpt-6.1-sol ', 'gpt'],
    ['kimi-code/k3', 'k'], ['relay/glm-5.3', 'glm'],
    ['(glm-5.3)', ''], ['glm', 'glm'], ['', ''], [null, ''], [undefined, ''],
  ]) assert.equal(modelBrand(value), brand, String(value));
});

// ── parsing git's output ────────────────────────────────────────────────────

test('each marker line owns the numstat lines that follow it until the next marker', () => {
  const text = [
    `\u001e${sha('a')}\u001eglm-5.3\0glm-5.3`, '', '3\t1\ta.txt', '-\t-\tb.bin', '12\t0\tc.txt',
    `\u001e${sha('b')}\u001e`, '', '2\t2\td.txt',
    `\u001e${sha('c')}\u001e gpt-6.1-sol `, '', '0\t0\te.txt', '',
  ].join('\n');
  assert.deepEqual(parseAuthorshipLog(text), [
    { id: sha('a'), trailers: ['glm-5.3', 'glm-5.3'], lines: 16 },
    { id: sha('b'), trailers: [], lines: 4 },
    { id: sha('c'), trailers: ['gpt-6.1-sol'], lines: 0 },
  ]);
  assert.deepEqual(parseAuthorshipLog(''), []);
  // A marker without its closing byte names no commit; nothing after it is counted.
  assert.deepEqual(parseAuthorshipLog(`\u001e${sha('d')}\n1\t1\tx\n`), []);
  // Lines a commit does not own are not lines.
  assert.deepEqual(parseAuthorshipLog('5\t5\torphan.txt\n'), []);
});

test('the reader asks git for non-merge commits, raw numstat and NUL-separated trailers', () => {
  const args = authorshipLogArgs(['main..HEAD']);
  assert.deepEqual(args.slice(0, -2), ['log', '--no-merges', '--numstat', '--no-ext-diff', '--no-textconv']);
  assert.equal(args.at(-2), `--format=\u001e%H\u001e%(trailers:key=Assisted-by,valueonly,separator=%x00,unfold)`);
  assert.deepEqual(args.slice(-1), ['main..HEAD']);
  assert.deepEqual(authorshipLogArgs(['-n', '1', sha('a')]).slice(-3), ['-n', '1', sha('a')]);
});

test('real git output pairs trailers with their own lines and skips merges and binaries', () => {
  withAuthorshipRepo(({ log, ids }) => {
    assert.equal(log.ok, true, log.reason);
    const byId = new Map(log.records.map((record) => [record.id, record]));
    // Commit order is git's; identity is what the reader must get right.
    assert.deepEqual([...byId.keys()].sort(), [ids.several, ids.binary, ids.glm, ids.human, ids.side].sort());
    assert.deepEqual(byId.get(ids.human), { id: ids.human, trailers: [], lines: 4 });
    assert.deepEqual(byId.get(ids.glm), { id: ids.glm, trailers: ['glm-5.3'], lines: 6 });
    assert.deepEqual(byId.get(ids.several), { id: ids.several, trailers: ['DeepSeek-V4-Pro', 'kimi-code/k3'], lines: 3 });
    assert.deepEqual(byId.get(ids.binary), { id: ids.binary, trailers: ['kimi-code/k3'], lines: 0 });
    assert.deepEqual(byId.get(ids.side), { id: ids.side, trailers: ['kimi-code/k3'], lines: 2 });
    assert.equal(byId.has(ids.merge), false, 'the merge commit contributes no lines');
  });
});

test('a target names the commits it covers: a branch its range, one commit only itself, the rest none', () => {
  assert.deepEqual(authorshipRange({ kind: 'branch', base: 'origin/main' }), { readable: true, range: ['origin/main..HEAD'] });
  assert.deepEqual(authorshipRange({ kind: 'commit', commit: 'abc123' }), { readable: true, range: ['--no-walk', 'abc123'] });
  for (const kind of ['uncommitted', 'design', 'error']) {
    assert.deepEqual(authorshipRange({ kind }), { readable: false, range: [] }, kind);
  }
});

test('a merge commit read on its own names no commits instead of walking into its ancestors', () => {
  withAuthorshipRepo(({ cwd, ids, read }) => {
    assert.equal(read('--no-walk', ids.merge).records.length, 0);
    // Without --no-walk, git hides the merge and prints the nearest non-merge ancestor.
    assert.deepEqual(read('-n', '1', ids.merge).records.map((record) => record.id), [ids.binary]);
    const single = read('--no-walk', ids.several);
    assert.deepEqual(single.records.map((record) => record.trailers), [['DeepSeek-V4-Pro', 'kimi-code/k3']]);
    assert.equal(git(cwd, 'rev-list', '--count', 'main..HEAD'), '6');
  });
});

test('a failed git read is reported, never read as an empty history', () => {
  withAuthorshipRepo(({ read }) => {
    assert.equal(read('no-such-ref..HEAD').ok, false);
  });
});

// ── shares ──────────────────────────────────────────────────────────────────

test('shares attribute a multi-trailer commit to each family and leave human lines in the total', () => {
  withAuthorshipRepo(({ log }) => {
    const result = shares(log.records);
    assert.equal(result.totalLines, 15);
    assert.equal(result.trailerCommits, 4);
    // Largest share first, whatever order git printed the commits in. The
    // brand is the model part's leading letters, so `kimi-code/k3` is "k".
    assert.deepEqual(result.brands, [
      { brand: 'glm', lines: 6, commits: 1, share: 40, author: true },
      { brand: 'k', lines: 5, commits: 3, share: 33.3, author: true },
      { brand: 'deepseek', lines: 3, commits: 1, share: 20, author: false },
    ]);
  });
});

test('the threshold is inclusive and exact: thirty of one hundred lines is an author', () => {
  assert.equal(shares([commit('1', 30, 'glm-5.3'), commit('2', 70)]).brands[0].author, true);
  const below = shares([commit('1', 29, 'glm-5.3'), commit('2', 71)]).brands[0];
  assert.equal(below.author, false);
  assert.equal(below.share, 29);
  // Whole-number arithmetic: three of ten lines is exactly thirty percent.
  assert.equal(shares([commit('1', 3, 'glm-5.3'), commit('2', 7)]).brands[0].author, true);
  assert.equal(shares([commit('1', 3, 'glm-5.3'), commit('2', 7)], 31).brands[0].author, false);
});

test('the same brand twice on one commit counts once, and a trailer naming no brand is kept apart', () => {
  const result = shares([commit('1', 10, 'glm-5.3', 'GLM-5.3'), commit('2', 10, '(unknown model)'), commit('3', 80)]);
  assert.deepEqual(result.brands.map(({ brand, lines, commits }) => [brand, lines, commits]), [['glm', 10, 1], [null, 10, 1]]);
});

test('no changed lines means no author, whatever the trailers say', () => {
  const result = shares([commit('1', 0, 'glm-5.3'), commit('2', 0, 'gpt-6.1-sol')]);
  assert.equal(result.totalLines, 0);
  assert.deepEqual(result.brands.map(({ brand, share, author }) => [brand, share, author]),
    [['glm', 0, false], ['gpt', 0, false]]);
});

test('the share threshold is a whole percent from 1 to 100 with no silent fallback', () => {
  assert.deepEqual(parseAuthorShare(undefined), { ok: true, value: 30 });
  assert.deepEqual(parseAuthorShare('  '), { ok: true, value: 30 });
  for (const value of ['1', '30', '100', ' 45 ']) {
    assert.deepEqual(parseAuthorShare(value), { ok: true, value: Number(value) }, value);
  }
  for (const value of ['0', '101', '-5', '2.5', '30%', 'abc']) {
    const parsed = parseAuthorShare(value);
    assert.equal(parsed.ok, false, value);
    assert.match(parsed.reason, /OPENCODE_REVIEW_AUTHOR_SHARE must be an integer from 1 to 100/);
  }
});

// ── the ladder ──────────────────────────────────────────────────────────────

test('a model id is a provider and a model with no whitespace', () => {
  assert.deepEqual(parseModelId('alpha/glm-5.3'), { providerID: 'alpha', modelID: 'glm-5.3' });
  assert.deepEqual(parseModelId(' alpha/beta/glm-5.3 '), { providerID: 'alpha', modelID: 'beta/glm-5.3' });
  for (const bad of ['glm-5.3', '/glm-5.3', 'alpha/', 'alpha//x', 'alpha/glm 5.3', '', null]) {
    assert.equal(parseModelId(bad), null, String(bad));
  }
});

test('the ladder is an ordered list of provider/model ids and is never defaulted', () => {
  const valid = parseLadder('alpha/glm-5.3, beta/gpt-6.1-sol');
  assert.equal(valid.ok, true);
  assert.equal(valid.unset, false);
  assert.deepEqual(valid.ladder, ['alpha/glm-5.3', 'beta/gpt-6.1-sol']);
  for (const raw of [undefined, '', '   ']) {
    const parsed = parseLadder(raw);
    assert.equal(parsed.ok, false, String(raw));
    assert.equal(parsed.unset, true);
    assert.deepEqual(parsed.ladder, []);
    assert.match(parsed.reason, /OPENCODE_REVIEW_LADDER is unset or empty; it is site configuration and has no default/);
  }
  for (const raw of ['alpha/glm-5.3,', ',alpha/glm-5.3', 'alpha/glm-5.3,,beta/gpt-6.1-sol', 'glm-5.3', 'alpha/glm 5.3']) {
    const parsed = parseLadder(raw);
    assert.equal(parsed.ok, false, raw);
    assert.equal(parsed.unset, false);
    assert.match(parsed.reason, /OPENCODE_REVIEW_LADDER entry \d+ is not a provider\/model id/);
  }
  const repeated = parseLadder('alpha/glm-5.3,beta/gpt-6.1-sol,alpha/glm-5.3');
  assert.equal(repeated.ok, false);
  assert.match(repeated.reason, /OPENCODE_REVIEW_LADDER repeats "alpha\/glm-5\.3"/);
});

// ── selection ───────────────────────────────────────────────────────────────

test('the pick is the first ladder candidate outside the author families', () => {
  const result = pick({ ...authored(commit('1', 100, 'glm-5.3')), ladder: LADDER });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'beta/gpt-6.1-sol');
  assert.equal(result.source, 'ladder');
  assert.deepEqual(result.refused, [REFUSED]);
  const first = pick({ ...authored(commit('1', 100, 'gpt-6.1-sol', 'claude-opus-5-5')), ladder: LADDER });
  assert.equal(first.model, 'alpha/glm-5.3', 'authors later in the ladder need no refusal recorded');
  assert.deepEqual(first.refused, []);
  const clean = pick({ ...authored(commit('1', 100)), ladder: LADDER });
  assert.equal(clean.model, LADDER[0]);
  assert.deepEqual(clean.refused, []);
});

test('a trailer below the threshold does not remove its family', () => {
  const result = pick({ ...authored(commit('1', 20, 'glm-5.3'), commit('2', 80)), ladder: LADDER });
  assert.equal(result.model, 'alpha/glm-5.3');
  assert.deepEqual(result.refused, []);
});

test('an unset ladder is an error that says it is site configuration', () => {
  const result = pick({ ...authored(commit('1', 100)), ladder: [] });
  assert.equal(result.ok, false);
  assert.equal(result.skip, undefined);
  assert.match(result.reason, /OPENCODE_REVIEW_LADDER is unset or empty; it is site configuration and has no default/);
  assert.match(result.reason, /OPENCODE_REVIEW_MODEL/);
});

test('exhausting the ladder is an error naming the authors and the ladder', () => {
  const result = pick({ ...authored(commit('1', 60, 'glm-5.3'), commit('2', 40, 'gpt-6.1-sol')), ladder: LADDER.slice(0, 2) });
  assert.equal(result.ok, false);
  assert.equal(result.skip, undefined);
  assert.match(result.reason, /every OPENCODE_REVIEW_LADDER candidate \(alpha\/glm-5\.3, beta\/gpt-6\.1-sol\) belongs to an author family/);
  assert.match(result.reason, /"glm" 60%/);
  assert.match(result.reason, /"gpt" 40%/);
});

test('an author family no candidate names is unknown: ignored under the threshold, an error at it', () => {
  const below = pick({ ...authored(commit('1', 29, 'codex'), commit('2', 71)), ladder: LADDER });
  assert.equal(below.ok, true);
  assert.equal(below.model, LADDER[0]);
  const at = pick({ ...authored(commit('1', 30, 'codex'), commit('2', 70)), ladder: LADDER });
  assert.equal(at.ok, false);
  assert.match(at.reason, /author family "codex" \(30% of changed lines\) matches no OPENCODE_REVIEW_LADDER candidate, so independence from it cannot be shown/);
  const unreadable = pick({ ...authored(commit('1', 50, '(a model)'), commit('2', 50)), ladder: LADDER });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /1 commit\(s\) carry an Assisted-by trailer whose value names no model brand \(50% of changed lines\)/);
  assert.doesNotMatch(unreadable.reason, /author family ""/);
});

test('an explicit override is used as given, and is refused only for a same-brand author', () => {
  const authorship = authored(commit('1', 100, 'glm-5.3'));
  const independent = pick({ ...authorship, ladder: [], override: 'alpha/kimi-5.3' });
  assert.equal(independent.ok, true);
  assert.equal(independent.model, 'alpha/kimi-5.3');
  assert.equal(independent.source, 'override');
  assert.equal(independent.sameFamily, false);
  // The unknown rule governs the ladder pick only: the override is the operator's choice.
  const unknown = pick({ ...authored(commit('1', 100, 'codex')), ladder: LADDER, override: 'alpha/glm-5.3' });
  assert.equal(unknown.ok, true);
  const refused = pick({ ...authorship, ladder: LADDER, override: 'delta/glm-4.6' });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /OPENCODE_REVIEW_MODEL delta\/glm-4\.6 is in the author family "glm" \(100% of changed lines/);
  assert.match(refused.reason, /OPENCODE_REVIEW_ALLOW_SAME_FAMILY=1/);
  const allowed = pick({ ...authorship, ladder: LADDER, override: 'delta/glm-4.6', allowSameFamily: true });
  assert.equal(allowed.model, 'delta/glm-4.6');
  assert.equal(allowed.sameFamily, true);
});

test('an override must still be a provider/model id', () => {
  const result = pick({ ...authored(commit('1', 100)), ladder: [], override: 'glm-5.3' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /OPENCODE_REVIEW_MODEL must be a provider\/model id; got "glm-5\.3"/);
});

test('a declaration declines an override of the declared family, as it declines any sibling gate', () => {
  const declined = (candidate) => ({ run: candidateFamily(candidate) !== 'glm', reason: 'the implementer is glm — this gate would be reviewing its own work.' });
  const refused = pick({ ...authored(commit('1', 100)), ladder: [], override: 'alpha/glm-5.3', eligible: declined });
  assert.equal(refused.ok, false);
  assert.equal(refused.skip, 'the implementer is glm — this gate would be reviewing its own work.');
  assert.equal(refused.reason, undefined);
  // ALLOW_SAME_FAMILY forgives a trailer, never a declaration.
  const allowed = pick({ ...authored(commit('1', 100, 'glm-5.3')), ladder: [], override: 'alpha/glm-5.3',
    allowSameFamily: true, eligible: declined });
  assert.equal(allowed.ok, false);
  assert.equal(allowed.skip, 'the implementer is glm — this gate would be reviewing its own work.');
  const other = pick({ ...authored(commit('1', 100)), ladder: [], override: 'beta/gpt-6.1-sol', eligible: declined });
  assert.equal(other.model, 'beta/gpt-6.1-sol');
});

test('a target with no commits to read requires the explicit override', () => {
  const result = selectReviewer({ readable: false, ladder: LADDER, threshold: 30 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no commits to read, so its author families are unknown; set OPENCODE_REVIEW_MODEL/);
  const override = selectReviewer({ readable: false, ladder: [], override: 'alpha/glm-5.3', threshold: 30 });
  assert.equal(override.model, 'alpha/glm-5.3');
});

test('a candidate reads as the implementer family its brand names, or its whole id when the brand names none', () => {
  for (const [candidate, family] of [
    ['alpha/glm-5.3', 'glm'], ['beta/gpt-6.1-sol', 'codex'], ['gamma/claude-opus-5-5', 'claude'],
    ['kimi-code/k3', 'kimi'], ['delta/deepseek-flash', 'deepseek'], ['relay/gemini-4-neon', 'gemini'],
    ['alpha/k3', null], ['alpha/mystery-9', null],
  ]) assert.equal(candidateFamily(candidate), family, candidate);
});

test('the authorship declaration removes its candidates and skips only when a non-author candidate is left', () => {
  const eligible = (candidate) => ({ run: candidateFamily(candidate) !== 'codex', reason: 'the implementer is codex' });
  const moved = pick({ ...authored(commit('1', 100, 'glm-5.3')), ladder: LADDER, eligible });
  assert.equal(moved.model, 'gamma/claude-opus-5-5');
  assert.deepEqual(moved.refused.map(({ candidate, cause, reason }) => [candidate, cause, reason ?? null]),
    [['alpha/glm-5.3', 'author', null], ['beta/gpt-6.1-sol', 'guard', 'the implementer is codex']]);
  // Every candidate is refused, and one of them only by the declaration: the
  // sibling outcome for that declaration is a skip, not a retryable error.
  const declarationOnly = pick({ ...authored(commit('1', 100)), ladder: ['beta/gpt-6.1-sol'], eligible });
  assert.equal(declarationOnly.ok, false);
  assert.equal(declarationOnly.skip, 'the implementer is codex');
  assert.equal(declarationOnly.reason, undefined);
  const mixed = pick({ ...authored(commit('1', 100, 'glm-5.3')), ladder: ['alpha/glm-5.3', 'beta/gpt-6.1-sol'], eligible });
  assert.equal(mixed.skip, 'the implementer is codex');
  // Every candidate refused by an author family is an error, declaration or not.
  const authoredOnly = pick({ ...authored(commit('1', 50, 'glm-5.3'), commit('2', 50, 'gpt-6.1-sol')),
    ladder: ['alpha/glm-5.3', 'beta/gpt-6.1-sol'], eligible });
  assert.equal(authoredOnly.skip, undefined);
  assert.match(authoredOnly.reason, /every OPENCODE_REVIEW_LADDER candidate/);
});

// ── the injected agent and its config merge ─────────────────────────────────

test('the reviewer agent is a primary agent with a step cap and every non-read tool denied', () => {
  const agent = reviewerAgent({ steps: 12 });
  assert.equal(agent.mode, 'primary');
  assert.equal(agent.steps, 12);
  assert.deepEqual(Object.keys(agent.permission), [...DENIED_PERMISSIONS]);
  assert.deepEqual([...DENIED_PERMISSIONS], ['edit', 'write', 'bash', 'task', 'todowrite', 'webfetch', 'websearch']);
  assert.ok(Object.values(agent.permission).every((action) => action === 'deny'));
  for (const read of ['read', 'glob', 'grep', 'list']) assert.equal(read in agent.permission, false, read);
  assert.equal(agent.model, undefined, 'the model is a run argument, not part of the agent');
});

test('config content holds only the agent when the variable is absent, and is valid JSON', () => {
  const result = configContent({ steps: DEFAULT_MAX_STEPS });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.content), { agent: { [REVIEW_AGENT]: reviewerAgent({ steps: DEFAULT_MAX_STEPS }) } });
});

test('an existing OPENCODE_CONFIG_CONTENT is merged, never replaced', () => {
  const existing = JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'alpha/glm-5.3',
    agent: { other: { mode: 'subagent' }, [REVIEW_AGENT]: { prompt: 'stale' } },
    mcp: { notes: { type: 'local', command: ['fixture'] } } });
  const result = configContent({ existing, steps: 7 });
  assert.equal(result.ok, true);
  const merged = JSON.parse(result.content);
  assert.deepEqual(Object.keys(merged), ['$schema', 'model', 'agent', 'mcp']);
  assert.equal(merged.$schema, 'https://opencode.ai/config.json');
  assert.equal(merged.model, 'alpha/glm-5.3');
  assert.deepEqual(merged.agent.other, { mode: 'subagent' });
  assert.deepEqual(merged.mcp, { notes: { type: 'local', command: ['fixture'] } });
  assert.deepEqual(merged.agent[REVIEW_AGENT], reviewerAgent({ steps: 7 }), 'a same-named entry is the gate\'s to define');
});

test('an OPENCODE_CONFIG_CONTENT that is not a JSON object is refused instead of overwritten', () => {
  for (const existing of ['{not json', '[1,2]', '"text"', 'null', '42']) {
    const result = configContent({ existing, steps: 3 });
    assert.equal(result.ok, false, existing);
    assert.match(result.reason, /OPENCODE_CONFIG_CONTENT/);
    assert.match(result.reason, /will not overwrite it/);
    assert.equal(result.content, undefined);
  }
  const misplaced = configContent({ existing: JSON.stringify({ agent: 'build' }), steps: 3 });
  assert.equal(misplaced.ok, false);
  assert.match(misplaced.reason, /"agent" key that is not a JSON object/);
});

// ── the run stream ──────────────────────────────────────────────────────────

const SESSION = 'ses_fixture0123456789abcdefg';
const event = (type, fields, sessionID = SESSION) => `${JSON.stringify({ type, timestamp: 1, sessionID, ...fields })}\n`;

test('the review is the final text event and the session id comes from the events', () => {
  const stream = event('step_start', { part: { type: 'step-start' } })
    + event('text', { part: { type: 'text', text: 'Reading the change.\n' } })
    + event('tool_use', { part: { type: 'tool', tool: 'read', state: { status: 'completed' } } })
    + event('step_finish', { part: { type: 'step-finish', reason: 'stop' } })
    + event('text', { part: { type: 'text', text: '  Looks fine.\n\nVerdict: APPROVE\n' } });
  const parsed = parseRunEvents(stream);
  assert.equal(parsed.review, 'Looks fine.\n\nVerdict: APPROVE');
  assert.equal(parsed.sessionId, SESSION);
  assert.deepEqual(parsed.tools, ['read']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.malformed, 0);
  assert.equal(parsed.events.length, 5);
});

test('an empty or event-less stream yields no review and no session', () => {
  assert.deepEqual(parseRunEvents(''), { events: [], malformed: 0, sessionId: null, review: '', errors: [], tools: [] });
  for (const stream of ['\n', '  \n', undefined]) {
    const parsed = parseRunEvents(stream);
    assert.equal(parsed.review, '');
    assert.equal(parsed.sessionId, null);
  }
  const textless = parseRunEvents(event('step_start', { part: {} }));
  assert.equal(textless.review, '');
  assert.equal(textless.sessionId, SESSION);
});

test('non-JSON lines are counted, error events are collected, and only one session id is accepted', () => {
  const stream = 'not json\n' + event('error', { error: { name: 'ProviderError', data: { message: 'boom' } } })
    + event('text', { part: { type: 'text', text: 'partial' } }, 'ses_other0000000000000000000');
  const parsed = parseRunEvents(stream);
  assert.equal(parsed.malformed, 1);
  assert.equal(parsed.errors.length, 1);
  assert.equal(parsed.errors[0].error.name, 'ProviderError');
  assert.equal(parsed.sessionId, null, 'two different ids name no single session');
  assert.equal(parsed.review, 'partial');
});

test('an error event is classified onto the shared failure table', () => {
  for (const [error, code] of [
    [{ name: 'ProviderAuthError', data: { message: 'Not authenticated with provider alpha. Run `opencode auth login`.' } }, 'auth'],
    [{ name: 'Error', data: { message: 'Request failed with status 401' } }, 'auth'],
    [{ name: 'AI_APICallError', data: { statusCode: 429, message: 'Too Many Requests' } }, 'rate_limit'],
    [{ name: 'Error', data: { message: 'quota exceeded for the plan' } }, 'rate_limit'],
    [{ name: 'Error', data: { message: 'Model alpha/none-9 is not available' } }, 'model_unavailable'],
    [{ name: 'Error', data: { message: 'unexpected status 404' } }, 'model_unavailable'],
    [{ name: 'Error', data: { message: 'the upstream service exploded' } }, 'upstream'],
    // What opencode 1.18.35 prints for a provider or model it cannot resolve: opaque,
    // and identical to a genuine server fault, so it may not skip.
    [{ name: 'UnknownError', data: { message: 'Unexpected server error. Check server logs for details.', ref: 'err_a6c03d19' } }, 'upstream'],
    [{ name: 'UnknownRuntimeError' }, 'upstream'],
    [undefined, 'upstream'],
  ]) assert.equal(classifyRunError(error), code, JSON.stringify(error));
});
