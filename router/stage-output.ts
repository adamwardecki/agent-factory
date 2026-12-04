// Version 2 of the agent output contract: what a stage's JSON sidecar may say, and the records the publish job renders from it.
//
// A sidecar is untrusted data. It is parsed with a size bound, every field is checked against a closed list, and the result is a
// fresh object: nothing the agent wrote reaches a record except through these readers. The publisher then renders the control
// markers itself (the brief marker, the review marker with counts derived from the findings, the stamped result marker), sanitizes
// the agent's prose, and signs the whole. Identity (the commit, the attempt, the run, the release) comes from the Stamp, which the
// publisher builds from trusted prepare outputs and the job's own context; a sidecar that carries any of it is refused, not ignored.
//
// Every rejection is a ContractError, the one failure the workflow reads as "the agent broke its output contract".
// schemas/stage-output.schema.json describes the same shapes; tests/stage-output.test.ts runs both against shared fixtures.

import { ATTEMPT, TRIAGE_READY, TRIAGE_STOP } from './config.ts';
import { ContractError, checkText, inert, MAX_TEXT } from './contract.ts';
import { attemptOf, BRIEF_MARKER, FORBIDDEN_MARKERS, parseBriefTouches, parseReview } from './markers.ts';
import { isRecord, oneOf } from './util.ts';

export const OUTPUT_VERSION = 2;
// Each JSON file, in UTF-8 bytes. The rendered record is separately bounded by MAX_TEXT (below the 65,536 characters GitHub accepts).
export const MAX_JSON_BYTES = 60_000;
export const MAX_TOUCHES = 200;
export const MAX_TOUCH_LENGTH = 500;
export const MAX_FINDINGS = 50;
export const MAX_FINDING_TEXT = 4_000;

const OUTCOMES = [TRIAGE_READY, ...TRIAGE_STOP] as const;
export type PlanOutcome = (typeof OUTCOMES)[number];
export const SEVERITIES = ['blocking', 'nit'] as const;
export type Severity = (typeof SEVERITIES)[number];

export type PlanResult = { version: 2; outcome: PlanOutcome; touches: string[] };
export type ReviewResult = { version: 2; findings: { severity: Severity; text: string }[] };
export type CompletionResult = { version: 2; status: 'complete' };

// A repository-root-relative path: no absolute or drive-letter start, no `.` or `..` segment, no `.git` segment in any case (git's own
// directory is never work), no empty segment, no control character, no zero-width or direction-changing character (the path would read
// as another one), no backslash, backtick (it would break the rendered list), `*` or `?` (a glob), and no space at either end. A
// directory ends in `/`; nothing is normalized, so what the agent wrote is what is checked.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point of the pattern
export const TOUCH_PATTERN = /^(?!\s)(?![A-Za-z]:)(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*(?:^|\/)\.[Gg][Ii][Tt](?:\/|$))(?!.*\/\/)[^\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff\\*?`]+(?<!\s)$/;
// Finding text: at least one visible character, and no control character other than a tab or a line feed.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point of the pattern
export const FINDING_PATTERN = /^(?=[\s\S]*\S)[^\x00-\x08\x0b-\x1f\x7f]+$/;

// Fields only the publish job knows. A sidecar that names one is forging identity.
const IDENTITY = ['attempt', 'sha', 'run', 'runId', 'runAttempt', 'release', 'factorySha', 'sourceSha', 'stage'];

// An identity field is named as forged, wherever it is; anything else is simply not in the contract.
function unknownField(what: string, k: string): ContractError {
  if (IDENTITY.includes(k)) return new ContractError(`${what} sets "${k}": the publisher stamps ${k} from its own trusted inputs, and the agent may not`);
  return new ContractError(`${what} has the unknown field ${JSON.stringify(k.slice(0, 40))}`);
}

function exact(raw: unknown, what: string, fields: readonly string[]): Record<string, unknown> {
  if (!isRecord(raw)) throw new ContractError(`${what} must be a JSON object`);
  // Own keys only, `__proto__` included: JSON.parse makes it an ordinary key.
  const keys = Object.keys(raw);
  if (!('version' in raw)) throw new ContractError(`${what} is missing version`);
  if (raw.version !== OUTPUT_VERSION) throw new ContractError(`${what} has unsupported version ${JSON.stringify(raw.version)}; only version ${OUTPUT_VERSION} is accepted`);
  for (const k of keys) if (!fields.includes(k)) throw unknownField(what, k);
  for (const f of fields) if (!(f in raw)) throw new ContractError(`${what} is missing ${f}`);
  return raw;
}

// What a factory marker looks like in text the agent wrote: any comment opening with `factory:` (whatever the spacing or case), and
// each marker the factory itself reads.
const FACTORY_COMMENT = /<!--\s*factory:/i;
export const markerIn = (text: string): string | null => FORBIDDEN_MARKERS.find((m) => text.includes(m)) ?? (FACTORY_COMMENT.test(text) ? '<!-- factory:' : null);

function checkTouch(path: unknown, at: string): string {
  if (typeof path !== 'string') throw new ContractError(`${at} must be text`);
  const shown = JSON.stringify(path.slice(0, 80));
  if (path === '' || path.length > MAX_TOUCH_LENGTH) throw new ContractError(`${at} ${shown} must be 1 to ${MAX_TOUCH_LENGTH} characters`);
  if (/[*?]/.test(path)) throw new ContractError(`${at} ${shown} is a glob; name a file, or a directory with a trailing /`);
  if (!TOUCH_PATTERN.test(path)) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reporting a control character is the point of the test
    const why = /[\x00-\x1f\x7f-\x9f]/.test(path)
      ? 'has a control character'
      : /[\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/.test(path)
        ? 'has an invisible or direction-changing character'
        : /(?:^|\/)\.git(?:\/|$)/i.test(path)
          ? 'has a .git segment'
      : /^\/|^[A-Za-z]:/.test(path)
        ? 'is absolute'
        : /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)
          ? 'has a . or .. segment'
          : /\/\//.test(path)
            ? 'has an empty segment'
            : /[\\`]/.test(path)
              ? 'has a backslash or a backtick'
              : 'starts or ends with a space';
    throw new ContractError(`${at} ${shown} ${why}; touches are repository-root-relative paths, written as they are`);
  }
  return path;
}

export function readPlanResult(raw: unknown): PlanResult {
  const o = exact(raw, 'plan.json', ['version', 'outcome', 'touches']);
  if (!oneOf(OUTCOMES, o.outcome)) throw new ContractError(`plan.json outcome must be one of ${OUTCOMES.join(', ')}, got ${JSON.stringify(typeof o.outcome === 'string' ? o.outcome.slice(0, 40) : o.outcome)}`);
  if (!Array.isArray(o.touches)) throw new ContractError('plan.json touches must be a list');
  if (o.touches.length > MAX_TOUCHES) throw new ContractError(`plan.json has ${o.touches.length} touches; the limit is ${MAX_TOUCHES}`);
  const touches = o.touches.map((t, i) => checkTouch(t, `plan.json touches[${i}]`));
  if (new Set(touches).size !== touches.length) throw new ContractError('plan.json lists a touch twice');
  if (o.outcome !== TRIAGE_READY && touches.length > 0) throw new ContractError(`only a ready-for-agent plan may list touches; write [] for ${o.outcome}`);
  if (o.outcome === TRIAGE_READY && touches.length === 0) throw new ContractError('a ready-for-agent plan needs at least one touch: the factory cannot tell where the work will happen');
  return { version: 2, outcome: o.outcome, touches };
}

export function readReviewResult(raw: unknown): ReviewResult {
  const o = exact(raw, 'review.json', ['version', 'findings']);
  if (!Array.isArray(o.findings)) throw new ContractError('review.json findings must be a list');
  if (o.findings.length > MAX_FINDINGS) throw new ContractError(`review.json has ${o.findings.length} findings; the limit is ${MAX_FINDINGS}`);
  const findings = o.findings.map((f: unknown, i): { severity: Severity; text: string } => {
    const at = `review.json findings[${i}]`;
    if (!isRecord(f)) throw new ContractError(`${at} must be an object`);
    for (const k of Object.keys(f)) if (k !== 'severity' && k !== 'text') throw unknownField(at, k);
    if (!oneOf(SEVERITIES, f.severity)) throw new ContractError(`${at} severity must be ${SEVERITIES.join(' or ')}`);
    const text = f.text;
    if (typeof text !== 'string' || text.length > MAX_FINDING_TEXT || !FINDING_PATTERN.test(text)) throw new ContractError(`${at} text must be 1 to ${MAX_FINDING_TEXT} characters, with something visible and no control characters`);
    const marker = markerIn(text);
    if (marker) throw new ContractError(`${at} text contains the factory marker "${marker}", which only the factory writes`);
    if (text.includes('<!--')) throw new ContractError(`${at} text contains an HTML comment, which could hide text from the people who read the review`);
    return { severity: f.severity, text };
  });
  return { version: 2, findings };
}

export function readCompletionResult(raw: unknown): CompletionResult {
  const o = exact(raw, 'completion.json', ['version', 'status']);
  if (o.status !== 'complete') throw new ContractError(`completion.json status must be "complete", got ${JSON.stringify(typeof o.status === 'string' ? o.status.slice(0, 40) : o.status)}`);
  return { version: 2, status: 'complete' };
}

// ---- the file ------------------------------------------------------------------------------------------------------------

export function parseStageJson(text: string, file: string): unknown {
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_JSON_BYTES) throw new ContractError(`${file} is ${bytes} bytes; the limit is ${MAX_JSON_BYTES}`);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ContractError(`${file} is not valid JSON: ${(err instanceof Error ? err.message : String(err)).slice(0, 100)}`);
  }
}

// The size is checked before the file is read into memory, and again in bytes once it is (a source whose size is a character count
// cannot be trusted with the bound).
export type JsonSource = { size(name: string): number; read(name: string): string };
export function readStageJson(src: JsonSource, name: string): unknown {
  const size = src.size(name);
  if (size > MAX_JSON_BYTES) throw new ContractError(`${name} is ${size} bytes; the limit is ${MAX_JSON_BYTES}`);
  return parseStageJson(src.read(name), name);
}

// ---- the records the publisher renders ---------------------------------------------------------------------------------------

// What the publish job knows without asking the agent: the release that is running, this run, the commit the stage worked from
// (the default branch's head for a plan, the reviewed head for a review) and the attempt.
export type Stamp = { release: string; run: string; runAttempt: number; sha: string; attempt: string };

const AI_LINE = '> *This was generated by AI during triage.*';
const TOUCHES_HEADING = '**touches:**';

// Agent prose: not empty, within the limit, no factory marker of any kind (the publisher writes them all), and no mention or closing
// keyword that would act when GitHub renders it.
function prose(text: string, file: string): string {
  // One kind of line break first: the router reads the brief line by line on "\n", so a lone "\r" must not hide a line from it.
  const checked = checkText(text.replace(/\r\n?/g, '\n'), file);
  if (FACTORY_COMMENT.test(checked)) throw new ContractError(`${file} contains a factory marker, which only the factory writes`);
  if (checked.includes('<!--')) throw new ContractError(`${file} contains an HTML comment, which could hide text from the people who read it`);
  return noLinks(inert(checked)).trim();
}

const ZWSP = '\u200b';
// Agent text links nowhere: an inline link or image becomes its words and its address as plain text, an address that GitHub would turn
// into a link has its scheme broken, a reference definition stops being one, and the tags that load or link something are escaped. The
// words stay readable; nothing fetches, and nothing is clickable that the factory did not write.
export function noLinks(text: string): string {
  return text
    .replace(/(!?)\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_m, bang: string, label: string, target: string) => `${label} (${bang ? 'image: ' : ''}${target})`)
    .replace(/\b([a-z][a-z0-9+.-]*):\/\//gi, `$1:${ZWSP}//`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`)
    .replace(/^( {0,3}\[[^\]\n]+\]:)/gm, `$1${ZWSP}`)
    .replace(/<(\/?)(img|a|iframe|picture|source|video|audio|svg|object|embed|link|form|script|style)\b/gi, '&lt;$1$2');
}

// The machine payload, as one comment line: the result and the trusted identity. `<` and `>` are escaped so that nothing in it can end
// the comment, and `@` and `#` so that nothing in it can read as a mention or an issue reference.
function resultMarker(stage: 'plan' | 'review', result: PlanResult | { version: 2; blocking: number; nits: number }, s: Stamp): string {
  const data = JSON.stringify({ v: OUTPUT_VERSION, stage, release: s.release, run: s.run, runAttempt: s.runAttempt, sha: s.sha, attempt: s.attempt, result });
  return `<!-- factory:result ${data.replace(/[<>@#]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)} -->`;
}

function bounded(text: string, what: string): string {
  if (text.length > MAX_TEXT) throw new ContractError(`the rendered ${what} is ${text.length} characters; the limit is ${MAX_TEXT}, which leaves room for the attempt line and the signature`);
  return text;
}

// A ready plan is the brief the router and the later stages read: the brief marker first, the agent's prose, and the Touches the
// agent declared in plan.json as the last section, so that what the router reads back is the JSON's list whatever the prose says. A
// plan that stops is a note, with no marker and no touches.
export function renderPlan(plan: PlanResult, planMd: string, s: Stamp): { kind: 'brief' | 'note'; text: string } {
  const body = prose(planMd, 'plan.md');
  // A second heading would make the router's reading of the list ambiguous, and it refuses an ambiguous brief.
  if (body.split('\n').some((l) => l.trim().toLowerCase() === TOUCHES_HEADING)) throw new ContractError('plan.md has a "Touches:" heading; the factory writes the Touches section from plan.json');
  const ready = plan.outcome === TRIAGE_READY;
  const head = [...(ready ? [BRIEF_MARKER] : []), resultMarker('plan', plan, s), AI_LINE].join('\n');
  const touches = ready ? `\n\n**Touches:**\n${plan.touches.map((t) => `- \`${t}\``).join('\n')}` : '';
  const text = bounded(`${head}\n\n${body}${touches}`, 'plan');
  if (ready && JSON.stringify(parseBriefTouches(text)) !== JSON.stringify(plan.touches)) throw new ContractError('the rendered brief does not read back as the touches in plan.json');
  return { kind: ready ? 'brief' : 'note', text };
}

export const reviewCounts = (r: ReviewResult): { blocking: number; nits: number } => {
  const blocking = r.findings.filter((f) => f.severity === 'blocking').length;
  return { blocking, nits: r.findings.length - blocking };
};

// The review marker is the first line, as the router reads it, with the counts derived from the findings and the commit and attempt
// the publisher knows. The findings follow in the body, where the fixer reads them.
export function renderReview(review: ReviewResult, reviewMd: string, s: Stamp): string {
  const body = prose(reviewMd, 'review.md');
  const { blocking, nits } = reviewCounts(review);
  const marker = `<!-- factory:review ${JSON.stringify({ blocking, nits, sha: s.sha, attempt: s.attempt })} -->`;
  const findings = review.findings.length === 0 ? '_No findings._' : review.findings.map((f) => `- [${f.severity}] ${noLinks(inert(f.text.trim())).replace(/\n/g, '\n  ')}`).join('\n');
  const text = bounded([marker, resultMarker('review', { version: 2, blocking, nits }, s), '', `**Result:** ${blocking} blocking, ${nits} ${nits === 1 ? 'nit' : 'nits'}`, '', body, '', '## Findings', '', findings].join('\n'), 'review');
  const back = parseReview(text);
  if (back?.blocking !== blocking || back.nits !== nits || back.sha !== s.sha || back.attempt !== s.attempt) throw new ContractError('the rendered review does not read back as the findings in review.json');
  return text;
}

// ---- reading the records back -------------------------------------------------------------------------------------------------
//
// What the router (and a later stage) knows of a plan or a review under contract 2 comes from the signed record's result marker, not
// from its prose: the validated touches and counts, with the identity the publisher stamped. The marker is the line right after the
// record's own first line (the brief marker, the review marker), the place the renderers put it and nowhere else, so text in the prose
// can never stand in for it. A record that is not structured is null; one that claims to be and is not consistent is 'invalid', and a
// reader treats that as no record at all. The signature has already vouched that the publisher wrote it; the checks here are that the
// record agrees with itself, so that one rendered by anything but the publisher's own code is refused.

const HEX40 = /^[0-9a-f]{40}$/;
const RESULT_LINE = /^<!-- factory:result (\{.*\}) -->$/;
export type ResultStamp = { release: string; run: string; runAttempt: number; sha: string; attempt: string };

// The result marker on the line after `first`, parsed to its identity and result. null: there is no marker there. 'invalid': there is,
// and it is not what resultMarker writes.
function resultAfter(lines: readonly string[], stage: 'plan' | 'review'): { stamp: ResultStamp; result: unknown } | 'invalid' | null {
  const line = lines[1]?.trim();
  if (!line?.startsWith('<!-- factory:result ')) return null;
  const m = RESULT_LINE.exec(line);
  let raw: unknown;
  try {
    raw = JSON.parse(m?.[1] ?? '');
  } catch {
    return 'invalid';
  }
  if (!isRecord(raw)) return 'invalid';
  const keys = ['v', 'stage', 'release', 'run', 'runAttempt', 'sha', 'attempt', 'result'];
  if (Object.keys(raw).length !== keys.length || !keys.every((k) => k in raw)) return 'invalid';
  const { v, release, run, runAttempt, sha, attempt, result } = raw;
  if (v !== OUTPUT_VERSION || raw.stage !== stage) return 'invalid';
  if (typeof release !== 'string' || !HEX40.test(release) || typeof sha !== 'string' || !HEX40.test(sha)) return 'invalid';
  if (typeof run !== 'string' || !/^[1-9]\d{0,19}$/.test(run) || typeof runAttempt !== 'number' || !Number.isSafeInteger(runAttempt) || runAttempt < 1) return 'invalid';
  if (typeof attempt !== 'string' || !ATTEMPT.test(attempt)) return 'invalid';
  return { stamp: { release, run, runAttempt, sha, attempt }, result };
}

export type PlanRecord = { touches: string[]; stamp: ResultStamp };

// A ready brief under contract 2. The touches are the validated ones in the result; the Touches section the publisher rendered from the
// same list must say the same (a record whose two disagree was not rendered by the publisher), and the attempt the result names must
// be the one the attempt line names.
export function readPlanRecord(body: string): PlanRecord | 'invalid' | null {
  const text = body.replace(/\r\n/g, '\n').trimStart();
  const lines = text.split('\n');
  if (lines[0]?.trim() !== BRIEF_MARKER) return null;
  const found = resultAfter(lines, 'plan');
  if (found === null || found === 'invalid') return found;
  let plan: PlanResult;
  try {
    plan = readPlanResult(found.result);
  } catch {
    return 'invalid';
  }
  if (plan.outcome !== TRIAGE_READY || found.stamp.attempt !== attemptOf(text)) return 'invalid';
  if (JSON.stringify(parseBriefTouches(text)) !== JSON.stringify(plan.touches)) return 'invalid';
  return { touches: plan.touches, stamp: found.stamp };
}

export type ReviewRecord = { blocking: number; nits: number; stamp: ResultStamp };

// A review under contract 2. The counts and the commit and attempt of the review marker on its first line must be the ones the result
// carries: the publisher derives both from the same findings, so a review where they differ was not rendered by it.
export function readReviewRecord(body: string): ReviewRecord | 'invalid' | null {
  const text = body.replace(/\r\n/g, '\n').trimStart();
  const lines = text.split('\n');
  const marker = parseReview(lines[0] ?? '');
  if (marker === null) return null;
  const found = resultAfter(lines, 'review');
  if (found === null || found === 'invalid') return found;
  const r = found.result;
  const exactCounts = isRecord(r) && Object.keys(r).length === 3 && r.version === OUTPUT_VERSION && Number.isInteger(r.blocking) && Number.isInteger(r.nits);
  if (!exactCounts || r.blocking !== marker.blocking || r.nits !== marker.nits) return 'invalid';
  if (marker.sha !== found.stamp.sha || marker.attempt !== found.stamp.attempt) return 'invalid';
  return { blocking: marker.blocking, nits: marker.nits, stamp: found.stamp };
}
