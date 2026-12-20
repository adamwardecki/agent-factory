// Whether one factory release can replace another in a repository, decided from the two releases' manifests and a verified
// look at what is in flight (the control report, router/control-report.ts). Pure: it reads nothing and writes nothing, so the
// upgrade plan, doctor and the resume check all ask the same question and get the same answer.
//
// It reuses the runtime's own rules instead of restating them: `acceptProtocol` (can this release run an attempt started under
// that protocol), `sameRelease` and the release manifest reader. The runtime guards remain the safety boundary (a caller PR
// merged by hand still meets them at prepare, publish and in the router); this is the normal path's way of not getting there.
//
// What the runtime asymmetry means for an upgrade:
//   - an attempt with an explicit protocol is bound to the release that started it (`protocolProblem` needs `sameRelease`), so
//     ANY change of release strands it, even between two releases that write the same state and contract;
//   - a legacy attempt (no protocol, producing release unknown) is bound to nothing, so a release that still accepts legacy
//     attempts can finish it, unless the step changes the protocol (a new state, contract or interface), because the outgoing
//     release's publisher would then finish into records the incoming one writes.

import { ACTIVE_STAGES } from '../router/config.ts';
import type { ControlReport } from '../router/control-report.ts';
import { type Gh, GitHubError, readRepoFile } from '../router/github.ts';
import { versionFor } from '../router/markers.ts';
import { acceptProtocol, protocolOf, sameRelease } from '../router/protocol.ts';
import { parseReleaseManifest, type ReleaseManifest } from '../router/release-manifest.ts';
import { CALLERS } from '../scripts/render-callers.ts';
import { releaseManifest, releaseVersions } from './repo.ts';

export type Compatibility = { allowed: boolean; reasons: string[]; requiresDryRun: boolean };
export type Assessment = {
  // Why the step is refused; empty when it is allowed.
  blockers: string[];
  // The subset of `blockers` that pausing, stopping the active issues, cancelling their runs and waiting would cure (as against a version
  // gap, a missing bridge or a state the target cannot read, which no drain cures): the plan keeps the drain's steps while only these remain.
  drainable: string[];
  // What a person should know about an allowed step.
  notes: string[];
  // The step changes the state version it writes, the caller interface or the output contract it writes.
  protocolChange: boolean;
  downgrade: boolean;
  requiresDryRun: boolean;
};

const newest = (v: readonly number[]): number => Math.max(...v);
const list = (v: readonly number[]): string => {
  const s = [...v].sort((a, b) => a - b);
  return s.length < 2 ? s.join('') : `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`;
};

// The manifest of a release from before releases had one, from the constants its router/config.ts carries and nothing else:
// every capability is absent, it reads its own state version and the one before it, speaks output contract 1 and configuration
// version 1 (the only ones that existed), and installs the callers that exist at that commit. `callers` is what the commit
// holds, because a release from before setup verification has no setup caller.
export function inferManifest(versions: { interface: number; state: number }, callers: readonly string[]): ReleaseManifest {
  return parseReleaseManifest({
    manifestVersion: 1,
    version: 'pre-manifest',
    minimumNode: '22.18.0',
    configVersions: [1],
    callerInterface: versions.interface,
    stateReadVersions: [versions.state - 1, versions.state].filter((v) => v >= 1),
    stateWriteVersion: versions.state,
    outputVersions: [1],
    capabilities: [],
    callers: [...callers],
  });
}

// The manifest of the release at `sha`: its release.json, or, for a release from before manifests, the inference above from the
// callers whose templates exist there. A release.json that is there but invalid throws (nothing is assumed about it).
export async function releaseAt(factory: Gh, sha: string): Promise<{ manifest: ReleaseManifest; inferred: boolean }> {
  const declared = await releaseManifest(factory, sha);
  if (declared !== null) return { manifest: declared, inferred: false };
  return { manifest: (await legacyRelease(factory, sha)).manifest, inferred: true };
}

// A release from before manifests: the caller templates that exist at `sha` (name -> text) and the manifest inferred from them and
// the release's constants. The one place that inference is made, for `releaseAt` and for `resolveRelease` (cli/release.ts) alike.
export async function legacyRelease(factory: Gh, sha: string): Promise<{ manifest: ReleaseManifest; templates: Record<string, string> }> {
  const templates: Record<string, string> = {};
  for (const name of CALLERS) {
    const text = await readRepoFile(factory, `templates/${name}`, sha);
    if (text !== null) templates[name] = text;
  }
  return { manifest: inferManifest(await releaseVersions(factory, sha), Object.keys(templates)), templates };
}

// Why `to` does not read a repository's configuration, or null.
export function configProblem(version: number | null, to: ReleaseManifest): string | null {
  if (version === null) return null;
  return to.configVersions.includes(version) ? null : `.github/factory.json is version ${version}, and ${to.version} reads ${list(to.configVersions)}; change the configuration first (nothing here rewrites it)`;
}

const STOP_AND_WAIT = 'Stop it with /stop, cancel its run and wait for the run to end (or let it finish), then upgrade';

// `opts` says which commits the two releases are, when the caller knows: an attempt bound to a release is stranded by moving to a
// different commit, never by a step that keeps it (adding a missing caller at the pin it already has), and with the commit unknown
// that cannot be told, so the attempt is taken to be stranded. `activeStagesChecked` is the caller saying that no signed state could be
// had (an install with no control caller) and that it has itself checked that no issue sits in an active stage: the one case where a
// step that moves a commit and changes no protocol may go ahead on a report that inspected nothing.
export function assessCompatibility(from: ReleaseManifest, to: ReleaseManifest, control: ControlReport, opts: { fromSha?: string; toSha?: string; activeStagesChecked?: boolean } = {}): Assessment {
  const blockers: string[] = [];
  const drainable: string[] = [];
  const block = (text: string, cure: 'drain' | 'none' = 'none') => {
    blockers.push(text);
    if (cure === 'drain') drainable.push(text);
  };
  // Nothing that runs changes when the target is the commit already pinned: no run and no bound attempt is replaced.
  const sameCommit = opts.toSha !== undefined && opts.fromSha === opts.toSha;
  const notes: string[] = [];
  const outputWrite = (m: ReleaseManifest) => newest(m.outputVersions);
  const protocolChange = to.stateWriteVersion !== from.stateWriteVersion || to.callerInterface !== from.callerInterface || outputWrite(to) !== outputWrite(from);
  const downgrade = to.stateWriteVersion < from.stateWriteVersion || to.callerInterface < from.callerInterface || outputWrite(to) < outputWrite(from);
  const name = to.version;

  // The adjacent-version constraint: skipping a version would strand the issues in flight.
  if (to.callerInterface < from.callerInterface) block(`${name} speaks caller interface ${to.callerInterface}, older than ${from.version}'s ${from.callerInterface}; callers cannot be moved back to an interface they have already left`);
  else if (to.callerInterface > from.callerInterface + 1) block(`${name} has caller interface ${to.callerInterface}, more than one step from ${from.callerInterface}; upgrade to a release with caller interface ${from.callerInterface + 1} first, and let the issues in flight move on`);
  if (to.stateWriteVersion > from.stateWriteVersion + 1) block(`${name} has state version ${to.stateWriteVersion}, more than one step from ${from.stateWriteVersion}; upgrade to a release with state version ${from.stateWriteVersion + 1} first, and let the issues in flight move on`);

  // A release that writes something the outgoing one cannot read is only safe to move to from the bridge: its guards read the
  // newest signed state, take an unknown version for no state, and so refuse to write on it. An older pin would run its old
  // publishers against the new state. A downgrade must not land on an unguarded release either.
  if (protocolChange && !from.capabilities.includes('fresh-control')) {
    block(`${name} changes what is written (state version ${to.stateWriteVersion}, caller interface ${to.callerInterface}, output contract ${outputWrite(to)}), and the pinned release ${from.version} does not declare the guards for that (no fresh-control capability in its release.json). Upgrade to a bridge release (one that carries the fresh-control guards) first, let its runs settle (stop or cancel the active ones), then upgrade to ${name}`);
  }
  if (downgrade && !to.capabilities.includes('fresh-control')) block(`${name} does not declare the fresh-control guards, so moving back to it would leave the callers unguarded`);

  // What is in flight, as the control workflow verified it.
  const strict = protocolChange || downgrade;
  // A report that inspected nothing has no per-issue state, so an empty list of issues proves nothing and the active runs alone are not
  // enough: any step that changes a commit needs the look, and a protocol change needs it whatever else is true.
  if (!control.inspected && (strict || (!sameCommit && opts.activeStagesChecked !== true))) {
    block('the issues in flight have not been verified (no status report from the control workflow), so it cannot be shown that nothing would be stranded; a step that moves the callers to another commit needs one');
  }
  if (control.activeRunIds.length > 0 && !sameCommit) block(`factory runs are active (${control.activeRunIds.join(', ')}). Pause, stop each active issue, cancel its factory runs and wait until they have ended, then upgrade; a run that is still going would finish under code this step replaces`, 'drain');
  if (strict && !control.paused) {
    block(
      control.control.issue === null
        ? 'the factory is not paused, and control is not initialised (there is no signed record to say paused): run `init` to create it once the control caller is merged, then pause, and keep it paused through the merge and the post-merge doctor'
        : 'the factory is not paused (the verified control record says so). Pause it first, so nothing new starts between this check and the merge, and keep it paused through the merge and the post-merge doctor',
      'drain',
    );
  }

  for (const issue of control.issues) {
    const n = `#${issue.number}`;
    if (issue.signature !== 'ok' && issue.signature !== 'none') {
      const text = `${n}: its state is signed ${JSON.stringify(issue.signature)}, so what it holds cannot be shown`;
      if (strict) block(`${text}; resolve it (a /retry or a re-queue writes a fresh one) before ${downgrade ? 'downgrading' : 'upgrading'}`);
      else notes.push(text);
      continue;
    }
    if (issue.signature === 'none') continue;
    const state = issue.state;
    const version = issue.recordVersion ?? (state ? versionFor(state) : null);
    if (version === null) {
      block(`${n}: its state was written by a newer release than this check can read, so what ${name} would do with it cannot be shown`);
      continue;
    }
    if (!to.stateReadVersions.includes(version)) {
      block(
        downgrade
          ? `${n} holds state version ${version}, which ${name} cannot read (it reads ${list(to.stateReadVersions)}), so this downgrade would leave it unreadable. Wait until no attempt carries a protocol (stop the attempt, cancel its run and let it end; a blocked issue is rewritten at the next router run), then downgrade`
          : `${n} still holds state version ${version}, and ${name} does not read it (it reads ${list(to.stateReadVersions)}). Let the pinned release move it on (any router run rewrites it), then upgrade`,
      );
      continue;
    }
    if (!state?.attempt || !ACTIVE_STAGES.includes(state.stage)) continue;
    const protocol = protocolOf(state, version);
    if (!acceptProtocol(to, protocol)) {
      block(`${n} has a running attempt (${state.attempt}) started under output contract ${protocol.outputVersion} and state ${protocol.stateVersion}, which ${name} cannot run. ${STOP_AND_WAIT}`, 'drain');
    } else if (protocol.factorySha !== null) {
      // Bound to the release that started it: no other release's prepare or publish may act for it. Unless the target is that very commit
      // (the commit is unknown here: stranded).
      if (!sameRelease(protocol.factorySha, opts.toSha ?? null)) block(`${n} has a running attempt (${state.attempt}) bound to release ${protocol.factorySha.slice(0, 7)}; every other release refuses to prepare or publish it, so moving the callers would strand it. ${STOP_AND_WAIT}`, 'drain');
    } else if (protocol.factorySha === null && protocolChange) {
      block(`${n} has a running attempt (${state.attempt}) that started before protocols, so ${name} cannot take it over: the pinned release's publisher would finish it into records nobody can advance. ${STOP_AND_WAIT}`, 'drain');
    }
  }

  if (protocolChange) notes.push(`this step changes the protocol (state version ${from.stateWriteVersion} to ${to.stateWriteVersion}, caller interface ${from.callerInterface} to ${to.callerInterface}, output contract ${outputWrite(from)} to ${outputWrite(to)}): it needs the drain procedure below`);
  if (downgrade) notes.push('this is a downgrade: the older release can read what is in flight now, and nothing it cannot read may start before the merge');
  return { blockers, drainable, notes, protocolChange, downgrade, requiresDryRun: strict };
}

// Whether `to` can replace `from` in a repository whose in-flight state is `control`. `requiresDryRun` says the step needs the
// explicit dry-run transition between the post-merge check and the resume.
export function checkCompatibility(from: ReleaseManifest, to: ReleaseManifest, control: ControlReport): Compatibility {
  const a = assessCompatibility(from, to, control);
  return { allowed: a.blockers.length === 0, reasons: a.blockers, requiresDryRun: a.requiresDryRun };
}

// ---- the installed release against what is in flight ----------------------------------------------------------------------

// What is wrong with the release that is installed now, given what is in flight: an attempt it cannot run, a state it cannot read,
// an attempt started by another release (a caller PR merged by hand while it ran). Each is a reason the factory cannot work.
export function installedProblems(release: ReleaseManifest, sha: string, control: ControlReport): string[] {
  const out: string[] = [];
  for (const issue of control.issues) {
    const n = `#${issue.number}`;
    if (issue.signature !== 'ok' && issue.signature !== 'none') {
      out.push(`${n}: its state is signed ${JSON.stringify(issue.signature)}, so it is not trusted`);
      continue;
    }
    // A labelled issue with no state comment holds nothing: it is not a state written by a newer release.
    if (issue.signature === 'none') continue;
    const state = issue.state;
    const version = issue.recordVersion ?? (state ? versionFor(state) : null);
    if (version === null) {
      out.push(`${n}: its state was written by a newer release than the installed one reads`);
      continue;
    }
    if (!release.stateReadVersions.includes(version)) {
      out.push(`${n} holds state version ${version}, which the installed release ${release.version} does not read (it reads ${list(release.stateReadVersions)}); it was written by another release (a downgrade, or an upgrade merged by hand)`);
      continue;
    }
    if (!state?.attempt || !ACTIVE_STAGES.includes(state.stage)) continue;
    const protocol = protocolOf(state, version);
    if (!acceptProtocol(release, protocol)) out.push(`${n} has a running attempt (${state.attempt}) the installed release ${release.version} cannot run (it was started under output contract ${protocol.outputVersion} and state ${protocol.stateVersion})`);
    else if (protocol.factorySha !== null && !sameRelease(protocol.factorySha, sha)) out.push(`${n} has a running attempt (${state.attempt}) started by release ${protocol.factorySha.slice(0, 7)}, but the callers pin ${sha.slice(0, 7)}: the pull request that moved them was merged before the attempt ended, so every prepare and publish for it is refused. Stop it with /stop and let its run end`);
  }
  return out;
}

// ---- the allowed-actions policy against the actual pins -------------------------------------------------------------------

// The reusable workflows a caller set references, and the third-party actions the release at `sha` uses (read from its files, not
// assumed): every `owner/repo[/path]@ref` an installation needs the repository's allowed-actions policy to admit.
export const RELEASE_FILES: readonly string[] = [
  '.github/workflows/router.yml',
  '.github/workflows/stage.yml',
  '.github/workflows/verify.yml',
  '.github/workflows/control.yml',
  '.github/workflows/setup.yml',
  'actions/agent-setup/action.yml',
  'actions/environment/action.yml',
  'actions/prepare/action.yml',
  'actions/publish/action.yml',
];
const USES_LINE = /^[ \t]*(?:-[ \t]+)?uses:[ \t]+([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+@[0-9a-f]{40})\b/;
const GITHUB_OWNED = new Set(['actions', 'github']);

const usesIn = (text: string): string[] =>
  text.split('\n').flatMap((line) => {
    const ref = USES_LINE.exec(line)?.[1];
    return ref && !GITHUB_OWNED.has(ref.split('/')[0] ?? '') ? [ref] : [];
  });

// The file that defines an `owner/repo[/path]@sha` reference: a reusable workflow is its own file; an action is its directory's
// action.yml, or action.yaml.
async function definitionOf(factory: Gh, ref: string): Promise<string | null> {
  const [where = '', sha = ''] = ref.split('@');
  const [owner, name, ...rest] = where.split('/');
  const path = rest.join('/');
  const repo: Gh = { repo: `${owner}/${name}`, call: factory.call };
  const files = /\.ya?ml$/.test(path) ? [path] : ['action.yml', 'action.yaml'].map((f) => (path ? `${path}/${f}` : f));
  for (const file of files) {
    try {
      const text = await readRepoFile(repo, file, sha);
      if (text !== null) return text;
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      return null;
    }
  }
  return null;
}

// The third-party (not github-owned) action references of the release at `sha`, and the files that could not be read at all.
// The allowed-actions policy applies to the actions a composite action uses as well (claude-code-action runs oven-sh/setup-bun),
// so each reference's own definition is read in turn, at its pinned commit; `unread` names those whose definition could not be.
export async function thirdPartyActions(factory: Gh, sha: string): Promise<{ refs: string[]; readable: number; unread: string[] }> {
  const refs = new Set<string>();
  let readable = 0;
  for (const path of RELEASE_FILES) {
    const text = await readRepoFile(factory, path, sha);
    if (text === null) continue;
    readable++;
    for (const ref of usesIn(text)) refs.add(ref);
  }
  const unread: string[] = [];
  const queue = [...refs];
  for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
    const text = await definitionOf(factory, ref);
    if (text === null) {
      unread.push(ref);
      continue;
    }
    for (const nested of usesIn(text)) {
      if (refs.has(nested)) continue;
      refs.add(nested);
      queue.push(nested);
    }
  }
  return { refs: [...refs].sort(), readable, unread: unread.sort() };
}

// GitHub admits, under any `selected` policy, the actions and reusable workflows of repositories with the same owner as the one
// that runs them, whatever the patterns say (the factory installed from a repository of the same account or organization).
export const sameOwner = (ref: string, repo: string): boolean => (ref.split('/')[0] ?? '').toLowerCase() === (repo.split('/')[0] ?? '').toLowerCase();

// What GitHub's `patterns_allowed` accepts that this evaluates: letters, digits and . _ - / @, with `*` as the only wildcard. Any
// other character (a leading `!`, `?`, brackets) is a construct this does not know, and nothing is guessed about it.
const KNOWN_PATTERN = /^[A-Za-z0-9._/@*-]+$/;
const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`);

export type PolicyVerdict = {
  // Needed references no pattern admits (only when every pattern was understood).
  missing: string[];
  // Patterns this does not evaluate: when there are any, whether the references are admitted is unresolved, not decided.
  unknown: string[];
};

export function evaluatePolicy(patterns: readonly string[], needed: readonly string[]): PolicyVerdict {
  const unknown = patterns.filter((p) => !KNOWN_PATTERN.test(p));
  if (unknown.length > 0) return { missing: [], unknown };
  const globs = patterns.map(glob);
  return { missing: needed.filter((n) => !globs.some((re) => re.test(n))), unknown: [] };
}
