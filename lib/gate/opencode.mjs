// opencode.mjs — the read-only reviewer and the author-aware model selection
// behind `opencode run` (afk-opencode-review).
//
// Pure decisions only: the gate script owns argv, the spawn and the marker
// protocol. A gate script is an executable that runs on import, so this is the
// only place its decisions can be unit-tested.

import { classifyImplementer } from './implementer.mjs';
import { modelBrand } from './model-identity.mjs';
import { RAW_DIFF_FLAGS, gitTry } from './git.mjs';

// The agent is injected through OPENCODE_CONFIG_CONTENT on every run, so the
// gate never depends on an agent defined by the project under review.
export const REVIEW_AGENT = 'afk-reviewer';
// The config shape of opencode 1.18.x: `write` is governed by `edit` there and
// is listed so a version that names it separately denies it too.
export const DENIED_PERMISSIONS = Object.freeze(['edit', 'write', 'bash', 'task', 'todowrite', 'webfetch', 'websearch']);
// The tools those permissions remove. A stream that shows one was not produced
// by the injected agent (see docs/designs/specs/2026-12-26-opencode-review-gate.md).
export const DENIED_TOOLS = Object.freeze(['edit', 'write', 'patch', 'bash', 'task', 'todowrite', 'webfetch', 'websearch']);
export const DEFAULT_AUTHOR_SHARE_PERCENT = 30;
export const DEFAULT_MAX_STEPS = 60;
export const TRAILER_KEY = 'Assisted-by';

// The reviewer's own clause in the brief: what it was given, and what it may
// do to learn more. Only tools the injected agent's permissions leave it.
export const OPENCODE_TOOLS_CLAUSE = 'You may read files in the working tree with the read, glob and grep tools to check a claim against the code. Shell commands, file edits, subagents, web fetch and web search are denied by your permissions and will fail; do not attempt them.';
export const OPENCODE_READONLY_BOUNDARY = 'Do NOT modify, create, stage, commit or delete any file, and do not start subagents: answer with the review itself as your final message.';

const RECORD_MARK = '\u001e';
const NUMSTAT_LINE = /^(\d+)\t(\d+)\t/;
// One marker line per commit, then that commit's numstat: trailers and their
// lines cannot drift apart the way two separate `git log` calls can. `%x00`
// separates the values and `unfold` keeps a folded value on the marker line.
const AUTHORSHIP_FORMAT = `${RECORD_MARK}%H${RECORD_MARK}%(trailers:key=${TRAILER_KEY},valueonly,separator=%x00,unfold)`;
const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const brandOf = (value) => modelBrand(value) || null;

export function authorshipLogArgs(range) {
  return ['log', '--no-merges', '--numstat', ...RAW_DIFF_FLAGS, `--format=${AUTHORSHIP_FORMAT}`, ...range];
}

/** A commit's `Assisted-by` trailers beside the lines it changed. */
export function parseAuthorshipLog(text) {
  const records = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith(RECORD_MARK)) {
      const end = line.indexOf(RECORD_MARK, 1);
      const id = line.slice(1, end);
      // A marker without its closing byte, or without a commit hash, names
      // nothing; the lines after it belong to no commit and are not counted.
      if (end !== -1 && HASH.test(id)) {
        records.push({ id, trailers: line.slice(end + 1).split('\0').map((value) => value.trim()).filter(Boolean), lines: 0 });
      }
      continue;
    }
    // A binary file prints `-\t-` and is not a line count; it is simply skipped.
    const stat = NUMSTAT_LINE.exec(line);
    if (stat) {
      const current = records.at(-1);
      if (current) current.lines += Number(stat[1]) + Number(stat[2]);
    }
  }
  return records;
}

/** Read a range's authorship; a failed read is reported, never an empty history. */
export function readAuthorship(range, options = {}) {
  const log = gitTry(authorshipLogArgs(range), options);
  return log.ok ? { ok: true, records: parseAuthorshipLog(log.out) } : { ok: false, reason: log.err };
}

// Whole-number comparison, so "at or above" is exact: 3 of 10 lines is
// exactly thirty percent, and floating point would have to be trusted to see it.
const isAuthor = (lines, total, threshold) => total > 0 && lines * 100 >= threshold * total;

/**
 * Each trailered brand's share of the lines changed. A commit without the
 * trailer is human and counts only in the total; a commit with several
 * trailers attributes its lines to each brand once.
 */
export function authorShares(records, thresholdPercent = DEFAULT_AUTHOR_SHARE_PERCENT) {
  const totalLines = records.reduce((sum, record) => sum + record.lines, 0);
  const byBrand = new Map();
  for (const record of records) {
    for (const brand of new Set(record.trailers.map(brandOf))) {
      const entry = byBrand.get(brand) ?? { brand, lines: 0, commits: 0 };
      entry.lines += record.lines;
      entry.commits += 1;
      byBrand.set(brand, entry);
    }
  }
  // Largest share first, so the report an operator reads does not depend on
  // the order git happened to print the commits in. The tiebreak is explicit:
  // a collation-dependent one sorts an unreadable brand differently per locale.
  const brands = [...byBrand.values()]
    .map((entry) => ({ ...entry, share: totalLines ? Math.round((entry.lines / totalLines) * 1000) / 10 : 0,
      author: isAuthor(entry.lines, totalLines, thresholdPercent) }))
    .sort((a, b) => b.lines - a.lines || Number(a.brand === null) - Number(b.brand === null)
      || String(a.brand).localeCompare(String(b.brand)));
  return { totalLines, trailerCommits: records.filter((record) => record.trailers.length).length, brands };
}

/**
 * The commits a diff target covers. A single commit is read with `--no-walk`:
 * `git log <merge>` hides the merge under `--no-merges` and walks on into its
 * ancestors, attributing an older commit's trailers to the target. Uncommitted
 * and design targets have no commits at all.
 */
export function authorshipRange(target) {
  if (target.kind === 'commit') return { readable: true, range: ['--no-walk', target.commit] };
  if (target.kind === 'branch') return { readable: true, range: [`${target.base}..HEAD`] };
  return { readable: false, range: [] };
}

/** `provider/model`, the form `opencode run --model` documents. */
export function parseModelId(value) {
  const id = String(value ?? '').trim();
  const slash = id.indexOf('/');
  if (slash < 1 || slash === id.length - 1 || id.includes('//') || /\s/.test(id)) return null;
  return { providerID: id.slice(0, slash), modelID: id.slice(slash + 1) };
}

/** The ordered candidate list; it is site configuration and has no default. */
export function parseLadder(raw) {
  const text = String(raw ?? '').trim();
  const unset = 'OPENCODE_REVIEW_LADDER is unset or empty; it is site configuration and has no default. '
    + 'Set it to an ordered comma-separated list of provider/model ids, or pin OPENCODE_REVIEW_MODEL';
  if (!text) return { ok: false, unset: true, ladder: [], reason: unset };
  const entries = text.split(',').map((entry) => entry.trim());
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    // An empty or malformed segment is refused rather than dropped: a typo
    // must not silently shorten the list of independent reviewers.
    if (!parseModelId(entry)) {
      return { ok: false, unset: false, ladder: [],
        reason: `OPENCODE_REVIEW_LADDER entry ${index + 1} is not a provider/model id (got ${JSON.stringify(entry)}); use provider/model, comma-separated` };
    }
    if (entries.indexOf(entry) !== index) {
      return { ok: false, unset: false, ladder: [], reason: `OPENCODE_REVIEW_LADDER repeats "${entry}"; list each candidate once` };
    }
  }
  return { ok: true, unset: false, ladder: entries, reason: null };
}

export function parseAuthorShare(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: true, value: DEFAULT_AUTHOR_SHARE_PERCENT };
  // Refused, never replaced by the default: that fallback would relax a
  // stricter setting on a typo, and this number decides independence.
  if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > 100) {
    return { ok: false, reason: `OPENCODE_REVIEW_AUTHOR_SHARE must be an integer from 1 to 100 (the percent of changed lines that makes a family an author); got ${JSON.stringify(text)}` };
  }
  return { ok: true, value: Number(text) };
}

/**
 * The implementer family a candidate belongs to, for the authorship
 * declaration (`--implementer`, config, `CLAUDECODE`). Read from the brand
 * first, so a neutral provider name does not hide it, and from the whole id
 * when the brand names none: `kimi-code/k3` brands as "k", which no family
 * lists, while the id itself says kimi.
 */
export function candidateFamily(candidate) {
  return classifyImplementer(modelBrand(candidate)) || classifyImplementer(candidate);
}

/**
 * Choose the reviewer model.
 *
 * `eligible(candidate)` applies the authorship declaration to one candidate's
 * family; it returns the shared guard's `{ run, reason }`. A run is refused
 * with `reason`; `skip` instead names the shared independence skip, for a
 * refusal the sibling gates also skip on.
 */
export function selectReviewer({
  readable,
  brands = [],
  threshold = DEFAULT_AUTHOR_SHARE_PERCENT,
  ladder = [],
  override = '',
  allowSameFamily = false,
  eligible = () => ({ run: true, reason: '' }),
}) {
  const refused = [];
  const authors = brands.filter((entry) => entry.author);
  const refusal = (reason) => ({ ok: false, reason, refused });
  if (!readable && !override) {
    return refusal('this target has no commits to read, so its author families are unknown; '
      + 'set OPENCODE_REVIEW_MODEL to a provider/model that did not author the change');
  }
  if (override) {
    if (!parseModelId(override)) {
      return refusal(`OPENCODE_REVIEW_MODEL must be a provider/model id; got ${JSON.stringify(override)}`);
    }
    // An explicit declaration outranks the operator's model exactly as it
    // outranks any sibling gate: `--implementer glm` declines a GLM reviewer
    // here too, whatever the trailers or ALLOW_SAME_FAMILY say.
    const declared = eligible(override);
    if (!declared.run) return { ok: false, skip: declared.reason, refused };
    // The override is the operator's explicit choice, so only a demonstrated
    // same-family conflict is refused; the unknown rule below governs the
    // ladder pick the gate makes on its own.
    const brand = brandOf(override);
    const sameFamily = authors.some((entry) => entry.brand === brand);
    if (sameFamily && !allowSameFamily) {
      return refusal(`OPENCODE_REVIEW_MODEL ${override} is in the author family "${brand}" `
        + `(${authors.filter((entry) => entry.brand === brand).map((entry) => `${entry.share}%`).join(', ')} of changed lines, at or above the ${threshold}% threshold); `
        + 'a reviewer must differ from every author family. Choose a model outside them, '
        + 'or set OPENCODE_REVIEW_ALLOW_SAME_FAMILY=1 to accept a same-family review');
    }
    return { ok: true, model: override, source: 'override', sameFamily, refused };
  }
  if (!ladder.length) return refusal(parseLadder('').reason);
  // A brand no candidate spells may be an alias of any of them, so a
  // significant one cannot be shown independent; below the threshold it is
  // tolerated, as a minor contribution by an unlisted family.
  const known = new Set(ladder.map(brandOf));
  for (const entry of authors) {
    if (known.has(entry.brand)) continue;
    return refusal(entry.brand === null
      ? `${entry.commits} commit(s) carry an Assisted-by trailer whose value names no model brand (${entry.share}% of changed lines), so independence cannot be shown. `
        + 'Write the trailer as the model id the ladder names, or pin OPENCODE_REVIEW_MODEL to a model that did not author the change'
      : `author family "${entry.brand}" (${entry.share}% of changed lines) matches no OPENCODE_REVIEW_LADDER candidate, so independence from it cannot be shown. `
        + 'Add a model of that family to the ladder, or pin OPENCODE_REVIEW_MODEL to a model outside it');
  }
  for (const candidate of ladder) {
    const brand = brandOf(candidate);
    if (authors.some((entry) => entry.brand === brand)) {
      refused.push({ candidate, brand, cause: 'author' });
      continue;
    }
    const guard = eligible(candidate);
    if (!guard.run) {
      refused.push({ candidate, brand, cause: 'guard', reason: guard.reason });
      continue;
    }
    return { ok: true, model: candidate, source: 'ladder', refused };
  }
  // A candidate the declaration alone ruled out is the sibling outcome for
  // that declaration: a skip, so the next family takes the role.
  const undeclared = refused.find((entry) => entry.cause === 'guard');
  if (undeclared) return { ok: false, skip: undeclared.reason, refused };
  return refusal(`every OPENCODE_REVIEW_LADDER candidate (${ladder.join(', ')}) belongs to an author family `
    + `(${authors.map((entry) => `"${entry.brand}" ${entry.share}%`).join(', ')}); no independent reviewer is configured and this gate does not fall back silently. `
    + 'Widen the ladder with a model outside those families, or pin OPENCODE_REVIEW_MODEL');
}

/** The agent `opencode run --agent` is pointed at: read tools only, and bounded. */
export function reviewerAgent({ steps }) {
  return {
    description: 'Read-only external review gate bundled with the afk plugin.',
    mode: 'primary',
    permission: Object.fromEntries(DENIED_PERMISSIONS.map((name) => [name, 'deny'])),
    steps,
  };
}

/** OPENCODE_CONFIG_CONTENT for the run: the environment's value plus the agent. */
export function configContent({ existing = '', steps = DEFAULT_MAX_STEPS } = {}) {
  let config = {};
  if (String(existing ?? '').trim()) {
    let parsed;
    try {
      parsed = JSON.parse(existing);
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed)) {
      return { ok: false, reason: 'OPENCODE_CONFIG_CONTENT is set but is not a JSON object; this gate adds its reviewer '
        + 'agent to that value and will not overwrite it. Fix the variable or unset it.' };
    }
    config = parsed;
  }
  const agents = config.agent === undefined ? {} : config.agent;
  if (!isRecord(agents)) {
    return { ok: false, reason: 'OPENCODE_CONFIG_CONTENT holds an "agent" key that is not a JSON object; '
      + 'this gate cannot add its reviewer agent beside it. Fix the variable or unset it.' };
  }
  return { ok: true, content: JSON.stringify({ ...config, agent: { ...agents, [REVIEW_AGENT]: reviewerAgent({ steps }) } }) };
}

const isEvent = (value) => isRecord(value) && typeof value.type === 'string';

/** The JSON-lines stream of `opencode run --format json`. */
export function parseRunEvents(stdout) {
  const events = [];
  let malformed = 0;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      event = null;
    }
    if (isEvent(event)) events.push(event);
    else malformed += 1;
  }
  const ofType = (type) => events.filter((event) => event.type === type);
  const texts = ofType('text');
  const sessionIds = [...new Set(events.map((event) => event.sessionID).filter((id) => typeof id === 'string' && id.trim()))];
  return {
    events,
    malformed,
    // Every event names the same session; anything else names no single one.
    sessionId: sessionIds.length === 1 ? sessionIds[0] : null,
    review: texts.length ? String(texts.at(-1).part?.text ?? '').trim() : '',
    errors: ofType('error'),
    tools: ofType('tool_use').map((event) => event.part?.tool).filter((tool) => typeof tool === 'string'),
  };
}

// An error event's text is the only signal the run stream gives. These shapes
// were read from the CLI's own error paths, not observed against a live
// provider, so they stay conservative: only a class the shared failure table
// already maps to a SKIP may skip, and anything else is an unclean round.
const ERROR_CLASSES = Object.freeze([
  ['rate_limit', /\b429\b|rate[ _-]?limit|quota|resource[ _-]?exhausted|too many requests/i],
  ['auth', /\b40[13]\b|not authenticated|unauthenticated|unauthori[sz]ed|authentication|invalid api key|no credentials?|\blog(?:ged)? ?in\b|sign[ -]in/i],
  ['model_unavailable', /\b404\b|\bmodel\b[^.]*\b(?:not found|not available|does not exist|unknown|unsupported)\b|unknown model|invalid model/i],
]);

/** The shared failure-table code an error event belongs to. */
export function classifyRunError(error) {
  const text = typeof error === 'string' ? error : JSON.stringify(error ?? '');
  const match = ERROR_CLASSES.find(([, pattern]) => pattern.test(text));
  return match ? match[0] : 'upstream';
}
