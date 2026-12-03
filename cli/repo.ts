// Reads and writes on the target repo that more than one command needs: labels, variables, secrets, the callers'
// pin, the issues in flight, and the pull request every file change goes through.

import { LABEL_PREFIX, STAGES, stageLabel, TRIAGE_READY, TRIAGE_STOP } from '../router/config.ts';
import { defaultBranch, type Gh, GitHubError, openIssuesWithLabel, paged, readRepoFile } from '../router/github.ts';
import { dig, num, rows, str } from '../router/json.ts';
import { type ReleaseManifest, readReleaseManifest } from '../router/release-manifest.ts';
import { CALLERS } from '../scripts/render-callers.ts';

// Every label the factory sets: a stage label for each stage but done (done carries none), and the planner's three.
export const FACTORY_LABELS: readonly string[] = [...STAGES.filter((s) => s !== 'done').map(stageLabel), TRIAGE_READY, ...TRIAGE_STOP];
// Every installed caller, the router's first.
export const CALLER_PATHS = CALLERS.map((f) => `.github/workflows/${f}`);
export const SIGNING_SECRET = 'FACTORY_SIGNING_KEY';
export const CLAUDE_SECRET = 'CLAUDE_CODE_OAUTH_TOKEN';
// The branch init opens its pull request from.
export const INSTALL_BRANCH = 'factory/install';

const notFound = (err: unknown) => err instanceof GitHubError && err.status === 404;

export async function labelNames(gh: Gh): Promise<string[]> {
  return (await paged(gh, `/repos/${gh.repo}/labels`)).map((l) => str(dig(l, 'name')));
}

// The factory labels the repo lacks, and those it has only in another case. GitHub treats label names without regard
// to case, so it refuses to create `ready-for-agent` next to `Ready-For-Agent`; the router matches them exactly.
export function labelProblems(have: readonly string[]): { missing: string[]; wrongCase: [string, string][] } {
  const exact = new Set(have);
  const lower = new Map(have.map((l) => [l.toLowerCase(), l]));
  const missing: string[] = [];
  const wrongCase: [string, string][] = [];
  for (const l of FACTORY_LABELS) {
    if (exact.has(l)) continue;
    const other = lower.get(l.toLowerCase());
    if (other) wrongCase.push([other, l]);
    else missing.push(l);
  }
  return { missing, wrongCase };
}

export const wrongCaseMessage = ([have, want]: [string, string]) => `the label "${have}" differs only in case from "${want}"; rename it to "${want}", because the factory matches labels exactly`;

export async function createLabel(gh: Gh, name: string): Promise<void> {
  const color = name.startsWith(LABEL_PREFIX) ? '5319e7' : 'c5def5';
  await gh.call('POST', `/repos/${gh.repo}/labels`, { name, color });
}

export async function secretNames(gh: Gh): Promise<string[]> {
  return rows(dig(await gh.call('GET', `/repos/${gh.repo}/actions/secrets?per_page=100`), 'secrets')).map((s) => str(dig(s, 'name')));
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// Whether an Actions secret exists and when GitHub says it last changed, from the CLI's own credential (a workflow's token
// cannot read this). The time is null when GitHub does not give one in the form this reads: never a guess.
export async function secretInfo(gh: Gh, name: string): Promise<{ present: boolean; updatedAt: string | null }> {
  const hit = rows(dig(await gh.call('GET', `/repos/${gh.repo}/actions/secrets?per_page=100`), 'secrets')).find((s) => str(dig(s, 'name')) === name);
  if (hit === undefined) return { present: false, updatedAt: null };
  const at = str(dig(hit, 'updated_at'));
  return { present: true, updatedAt: ISO_UTC.test(at) ? at : null };
}

// An Actions variable's value; null when it isn't set.
export async function getVariable(gh: Gh, name: string): Promise<string | null> {
  try {
    return str(dig(await gh.call('GET', `/repos/${gh.repo}/actions/variables/${name}`), 'value'));
  } catch (err) {
    if (notFound(err)) return null;
    throw err;
  }
}

export async function setVariable(gh: Gh, name: string, value: string): Promise<void> {
  try {
    await gh.call('PATCH', `/repos/${gh.repo}/actions/variables/${name}`, { name, value });
  } catch (err) {
    if (!notFound(err)) throw err;
    await gh.call('POST', `/repos/${gh.repo}/actions/variables`, { name, value });
  }
}

// Creates a variable only if there is none: true when it was created, false when it already exists (409, or 422 for a
// name that is taken). Never overwrites.
export async function createVariable(gh: Gh, name: string, value: string): Promise<boolean> {
  try {
    await gh.call('POST', `/repos/${gh.repo}/actions/variables`, { name, value });
    return true;
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 409 || err.status === 422)) return false;
    throw err;
  }
}

export async function deleteVariable(gh: Gh, name: string): Promise<void> {
  try {
    await gh.call('DELETE', `/repos/${gh.repo}/actions/variables/${name}`);
  } catch (err) {
    if (!notFound(err)) throw err;
  }
}

// Open issues carrying any stage label. Each has a signed state comment, which a new signing key would no longer
// verify.
export async function issuesInFlight(gh: Gh): Promise<number[]> {
  const out = new Set<number>();
  for (const s of STAGES) if (s !== 'done') for (const n of await openIssuesWithLabel(gh, stageLabel(s))) out.add(n);
  return [...out].sort((a, b) => a - b);
}

// What a rendered caller pins. Read as text: the CLI has no YAML parser, so this matches the lines the templates write, and
// refuses (never skips) every other way a `uses:` could be written.

// The reusable workflows the factory ships, which callers reference.
export const FACTORY_WORKFLOWS: readonly string[] = ['router.yml', 'stage.yml', 'verify.yml', 'control.yml', 'setup.yml'];

export type CallerPin = { workflow: string; repository: string; sha: string };

export class CallerSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallerSyntaxError';
  }
}

// One reference as the templates write it: unquoted, a full commit SHA, at most a trailing comment.
const STRICT_USES = /^[ \t]*(?:-[ \t]+)?uses:[ \t]+([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/\.github\/workflows\/([A-Za-z0-9._-]+\.yml)@([0-9a-f]{40})[ \t]*(?:#.*)?$/;
// The same line with any other ref: named so a tag or branch gets its own message.
const ANY_REF = /^[ \t]*(?:-[ \t]+)?uses:[ \t]+[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/\.github\/workflows\/[A-Za-z0-9._-]+\.yml@(\S+?)[ \t]*(?:#.*)?$/;
// Anything that looks like a `uses` key (block, flow or quoted) or names a workflow path, outside a comment.
const LOOSE_USES = /(?:^|[\s{,[])["']?uses["']?[ \t]*:|\.github\/workflows\//;

// Every reusable-workflow reference of a caller, in file order. Each non-comment line that mentions `uses:` or a workflow path has
// to be one the strict form explains: a quoted value, an expression, a flow mapping, a value on the next line, an anchor, a tag or a
// branch is an error, because a line this cannot read is a line it cannot vouch for. A file with no reference returns [].
export function readCallerPins(text: string): CallerPin[] {
  const out: CallerPin[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    if (/^[ \t]*#/.test(raw)) continue;
    const strict = STRICT_USES.exec(raw);
    if (strict?.[1] && strict[2] && strict[3]) {
      out.push({ repository: strict[1], workflow: strict[2], sha: strict[3] });
      continue;
    }
    const code = raw.replace(/[ \t]+#.*$/, '');
    if (!LOOSE_USES.test(code)) continue;
    const loose = ANY_REF.exec(raw);
    if (loose?.[1]) throw new CallerSyntaxError(`line ${i + 1} references ${loose[1]}, which is not a full commit SHA: ${JSON.stringify(raw.trim().slice(0, 120))}`);
    throw new CallerSyntaxError(`line ${i + 1} is not a reference this CLI reads (quoted, an expression, a flow mapping, an anchor or a value on another line): ${JSON.stringify(raw.trim().slice(0, 120))}`);
  }
  return out;
}

// The `interface:` input of every job of a caller, in file order.
export const callerInterfaces = (text: string): number[] => [...text.matchAll(/^[ \t]+interface:[ \t]+(\d+)[ \t]*$/gm)].map((m) => Number(m[1]));

export type Pin = { factoryRepo: string; sha: string; interface: number | null; cron: string | null };
// The one pin a caller carries, for the code that moves or compares whole callers: null unless every reference is readable and they
// all name the same repository and commit (a caller that disagrees with itself has no single pin; doctor says which lines).
export function parsePin(text: string): Pin | null {
  let pins: CallerPin[];
  try {
    pins = readCallerPins(text);
  } catch (err) {
    if (err instanceof CallerSyntaxError) return null;
    throw err;
  }
  const first = pins[0];
  if (!first || pins.some((p) => p.sha !== first.sha || p.repository !== first.repository)) return null;
  const interfaces = [...new Set(callerInterfaces(text))];
  const cron = /^\s+- cron: '([^']+)'\s*$/m.exec(text);
  return { factoryRepo: first.repository, sha: first.sha, interface: interfaces.length === 1 ? (interfaces[0] ?? null) : null, cron: cron?.[1] ?? null };
}

// Every caller file on a ref: its text, every reference it carries, and why it cannot be read (null text is a file that is not there).
export type CallerRead = { path: string; text: string | null; pins: CallerPin[]; problem: string | null };
export async function readCallers(gh: Gh, ref: string): Promise<CallerRead[]> {
  const out: CallerRead[] = [];
  for (const path of CALLER_PATHS) {
    const text = await readRepoFile(gh, path, ref);
    if (text === null) {
      out.push({ path, text, pins: [], problem: null });
      continue;
    }
    try {
      out.push({ path, text, pins: readCallerPins(text), problem: null });
    } catch (err) {
      if (!(err instanceof CallerSyntaxError)) throw err;
      out.push({ path, text, pins: [], problem: err.message });
    }
  }
  return out;
}

// The open pull requests the upgrade command opened (their branch is `factory/upgrade-<sha7>`), as [number, branch].
export const UPGRADE_BRANCH_PREFIX = 'factory/upgrade-';
export async function openUpgradePulls(gh: Gh): Promise<{ pr: number; branch: string }[]> {
  const out: { pr: number; branch: string }[] = [];
  for (const p of await paged(gh, `/repos/${gh.repo}/pulls?state=open`)) {
    const branch = str(dig(p, 'head', 'ref'));
    const pr = num(dig(p, 'number'));
    if (pr !== null && branch.startsWith(UPGRADE_BRANCH_PREFIX) && str(dig(p, 'head', 'repo', 'full_name')) === gh.repo) out.push({ pr, branch });
  }
  return out;
}

// The interface and state versions of a factory release, read from the release itself.
export async function releaseVersions(factory: Gh, sha: string): Promise<{ interface: number; state: number }> {
  const config = await readRepoFile(factory, 'router/config.ts', sha);
  const iface = config && /^export const CALLER_INTERFACE = (\d+);/m.exec(config);
  const state = config && /^export const STATE_VERSION = (\d+);/m.exec(config);
  // Releases before the constant existed all speak interface 1.
  return { interface: iface?.[1] ? Number(iface[1]) : 1, state: state?.[1] ? Number(state[1]) : 1 };
}

// A release's manifest, or null for one from before releases had them. A manifest that is there but invalid throws
// ReleaseManifestError: nothing is assumed about a release whose own description cannot be read.
export async function releaseManifest(factory: Gh, sha: string): Promise<ReleaseManifest | null> {
  const text = await readRepoFile(factory, 'release.json', sha);
  return text === null ? null : readReleaseManifest(text);
}

export async function commitExists(factory: Gh, sha: string): Promise<boolean> {
  try {
    await factory.call('GET', `/repos/${factory.repo}/commits/${sha}`);
    return true;
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) return false;
    throw err;
  }
}

const FULL_SHA = /^[0-9a-f]{40}$/;
// A ref worth sending to GitHub: a tag, branch or SHA. No leading dash, no `..`, no empty segment, none of git's
// revision syntax (`~`, `^`, `:`, `@{`), nothing that is not plain text.
const REF = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?)*$/;
export const isUsableRef = (ref: string): boolean => REF.test(ref) && !ref.includes('..') && ref.length <= 200;

// The one full commit SHA a SHA, tag or branch of the factory repo means right now. GitHub does the resolving (peeling
// an annotated tag to its commit), and the answer is trusted only when it is a full SHA, and, for a full SHA that was
// asked for, the same one.
export async function resolveCommit(factory: Gh, ref: string): Promise<string> {
  if (!isUsableRef(ref)) throw new Error(`${JSON.stringify(ref)} is not a usable release ref; use a release tag, a branch or a full commit SHA`);
  let answer: unknown;
  try {
    answer = await factory.call('GET', `/repos/${factory.repo}/commits/${ref.split('/').map(encodeURIComponent).join('/')}`);
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) throw new Error(`${ref} is not a commit, tag or branch of ${factory.repo}`);
    throw err;
  }
  const sha = dig(answer, 'sha');
  if (typeof sha !== 'string' || !FULL_SHA.test(sha)) throw new Error(`GitHub did not answer with a full commit SHA for ${ref} in ${factory.repo}`);
  if (FULL_SHA.test(ref) && sha !== ref) throw new Error(`${ref} resolved to a different commit (${sha}) in ${factory.repo}`);
  return sha;
}

export type FileChange = { path: string; content: string };

// The open PR from a branch of this repo; null when there is none.
export async function openPullFrom(gh: Gh, branch: string): Promise<number | null> {
  const owner = gh.repo.split('/')[0] ?? '';
  const prs = rows(await gh.call('GET', `/repos/${gh.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`));
  return num(dig(prs[0], 'number'));
}

// The files whose content on the default branch differs from what's wanted.
export async function changedFiles(gh: Gh, base: string, files: readonly FileChange[]): Promise<FileChange[]> {
  const out: FileChange[] = [];
  for (const f of files) if ((await readRepoFile(gh, f.path, base)) !== f.content) out.push(f);
  return out;
}

// One pull request with these files, on `branch`, from the default branch's head. A branch left over without an
// open PR is reset first. Returns the PR number; an open PR from the branch is returned as it is, unchanged.
export async function proposeFiles(gh: Gh, branch: string, files: readonly FileChange[], title: string, body: string): Promise<{ pr: number; created: boolean }> {
  const open = await openPullFrom(gh, branch);
  if (open !== null) return { pr: open, created: false };
  const base = await defaultBranch(gh);
  const head = str(dig(await gh.call('GET', `/repos/${gh.repo}/git/ref/heads/${base}`), 'object', 'sha'));
  try {
    await gh.call('POST', `/repos/${gh.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  } catch (err) {
    // 422: the branch exists. Nothing open uses it, so it starts again from the default branch.
    if (!(err instanceof GitHubError && err.status === 422)) throw err;
    await gh.call('PATCH', `/repos/${gh.repo}/git/refs/heads/${branch}`, { sha: head, force: true });
  }
  for (const f of files) {
    let sha: string | undefined;
    try {
      sha = str(dig(await gh.call('GET', `/repos/${gh.repo}/contents/${f.path}?ref=${encodeURIComponent(branch)}`), 'sha')) || undefined;
    } catch (err) {
      if (!notFound(err)) throw err;
    }
    await gh.call('PUT', `/repos/${gh.repo}/contents/${f.path}`, {
      message: `${sha ? 'Update' : 'Add'} ${f.path}`,
      content: Buffer.from(f.content, 'utf8').toString('base64'),
      branch,
      ...(sha ? { sha } : {}),
    });
  }
  const pr = num(dig(await gh.call('POST', `/repos/${gh.repo}/pulls`, { title, body, head: branch, base }), 'number'));
  if (pr === null) throw new Error('GitHub did not return the new pull request number');
  return { pr, created: true };
}

// ---- what applying an installation needs: refs outside the branches, a file with its blob, a PR's files -----------------

// The object a ref points at, by its full name (`refs/factory/install-lock`); null when there is no such ref.
export async function refTarget(gh: Gh, ref: string): Promise<string | null> {
  try {
    return str(dig(await gh.call('GET', `/repos/${gh.repo}/git/ref/${ref.replace(/^refs\//, '')}`), 'object', 'sha')) || null;
  } catch (err) {
    if (notFound(err)) return null;
    throw err;
  }
}

// A file on a ref with its blob sha, which is what a later write of it can be conditional on; null when it is absent.
export async function readFileWithSha(gh: Gh, path: string, ref: string): Promise<{ content: string; sha: string } | null> {
  try {
    const r = await gh.call('GET', `/repos/${gh.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    return { content: Buffer.from(str(dig(r, 'content')), 'base64').toString('utf8'), sha: str(dig(r, 'sha')) };
  } catch (err) {
    if (notFound(err)) return null;
    throw err;
  }
}

// What an open pull request is: its state, the branch it is from, and the paths it changes.
export async function pullRequestFacts(gh: Gh, pr: number): Promise<{ open: boolean; branch: string; files: string[] }> {
  const p = await gh.call('GET', `/repos/${gh.repo}/pulls/${pr}`);
  const files = (await paged(gh, `/repos/${gh.repo}/pulls/${pr}/files`)).map((f) => str(dig(f, 'filename')));
  return { open: str(dig(p, 'state')) === 'open', branch: str(dig(p, 'head', 'ref')), files };
}
