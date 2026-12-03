// `upgrade <sha>`: re-renders the callers at a new pin, in a pull request. The templates come from the release
// itself, not from the local clone, so what the PR proposes is what that release expects. A release whose caller
// interface or state version is more than one step away is refused: skipping one would strand the issues in flight.
// What an issue's state needs is checked against the versions the target release says it reads (its release.json).

import { ACTIVE_STAGES } from '../router/config.ts';
import { CONTROL_ISSUE_VARIABLE } from '../router/control-record.ts';
import { defaultBranch, listComments, readRepoFile } from '../router/github.ts';
import { type FactoryState, parseState, stateVersion } from '../router/markers.ts';
import { CALLERS, callerVars, render, SETUP_CALLER } from '../scripts/render-callers.ts';
import type { Host } from './host.ts';
import { changedFiles, commitExists, type FileChange, getVariable, issuesInFlight, parsePin, proposeFiles, releaseManifest, releaseVersions } from './repo.ts';

// An issue's newest state comment: its version and, when this CLI can read that version, the state. Null when it has none.
function latestState(comments: readonly { body: string }[]): { version: number; state: FactoryState | null } | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i]?.body ?? '';
    const version = stateVersion(body);
    if (version !== null) return { version, state: parseState(body) };
  }
  return null;
}

const list = (v: readonly number[]): string => (v.length < 2 ? v.join('') : `${v.slice(0, -1).join(', ')} and ${v[v.length - 1]}`);

export async function upgrade(h: Host, sha: string): Promise<{ pr: number | null; message: string }> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('upgrade needs a full 40-character commit SHA of the factory repo');
  if (!(await commitExists(h.factory, sha))) throw new Error(`${sha} isn't a commit of ${h.factory.repo}`);
  const base = await defaultBranch(h.gh);
  const router = await readRepoFile(h.gh, `.github/workflows/${CALLERS[0]}`, base);
  const pin = router === null ? null : parsePin(router);
  if (!pin) throw new Error(`no pinned caller on ${base}; run init first`);
  if (pin.factoryRepo !== h.factory.repo) throw new Error(`the callers pin ${pin.factoryRepo}, not ${h.factory.repo}; pass --factory ${pin.factoryRepo}`);

  const from = await releaseVersions(h.factory, pin.sha);
  const to = await releaseVersions(h.factory, sha);
  for (const [what, a, b] of [['caller interface', from.interface, to.interface], ['state version', from.state, to.state]] as const) {
    if (b < a) throw new Error(`${sha} has ${what} ${b}, older than the pinned release's ${a}; a downgrade would leave state it can't read`);
    if (b > a + 1) throw new Error(`${sha} has ${what} ${b}, more than one step from ${a}; upgrade to a release with ${what} ${a + 1} first, and let the issues in flight move on`);
  }
  // A release that writes a state version the pinned one cannot read is only safe to move to from the bridge: its guards read
  // the newest signed state, take an unknown version for no state, and so refuse to write on it. A pin from before them
  // (no manifest, or one that does not declare fresh-control) would run old publishers against the new state.
  if (to.state > from.state) {
    const manifest = await releaseManifest(h.factory, pin.sha);
    if (!manifest?.capabilities.includes('fresh-control')) {
      throw new Error(`${sha} writes state version ${to.state}, which the pinned release (${pin.sha}) ${manifest ? 'does not declare the guards for (no fresh-control capability in its release.json)' : 'predates (it has no release.json)'}. Upgrade to a bridge release (one that carries the fresh-control guards) first, let its runs settle (stop or cancel the active ones), then upgrade to ${sha}`);
    }
  }
  // What the target release reads of an issue's state. A state is written with the lowest version that can hold it, so a healthy
  // issue still holds version 1 under a release that writes 2 or 3: the check is against what the target says it reads, never against
  // what the pinned release writes. A release from before manifests reads its own version and the one before it.
  const target = await releaseManifest(h.factory, sha);
  const reads = target ? [...target.stateReadVersions].sort((a, b) => a - b) : [to.state - 1, to.state].filter((v) => v >= 1);
  if (to.state > from.state) {
    for (const issue of await issuesInFlight(h.gh)) {
      const latest = latestState(await listComments(h.gh, issue));
      if (!latest) continue;
      if (!reads.includes(latest.version)) throw new Error(`#${issue} still holds state version ${latest.version}, and ${sha} does not read it (it reads ${list(reads)}). Let the pinned release move it on (any router run rewrites it), then upgrade`);
      // An attempt that began before attempts carried a protocol finishes under the pinned release's publisher, which the target's state
      // is not readable by: it would be left to publish into a record nobody can advance. Only a drained one is safe to move past.
      const { state } = latest;
      if (state?.attempt && !state.protocol && ACTIVE_STAGES.includes(state.stage)) {
        throw new Error(`#${issue} has a running attempt (${state.attempt}) that started before protocols, so ${sha} cannot take it over. Stop it with /stop, cancel its run and wait for the run to end (or let it finish), then upgrade`);
      }
    }
  }

  const vars = callerVars(h.factory.repo, sha, pin.cron ?? '*/30 * * * *');
  const files: FileChange[] = [];
  // The callers the target release declares, not this CLI's own inventory: the bridge and state-2 releases are intermediate
  // steps a protocol upgrade must pass through, and they have no setup caller. A release from before manifests has the
  // callers that predate setup verification.
  for (const name of target ? target.callers : CALLERS.filter((n) => n !== SETUP_CALLER)) {
    const template = await readRepoFile(h.factory, `templates/${name}`, sha);
    if (template === null) throw new Error(`${h.factory.repo}@${sha} has no templates/${name}`);
    files.push({ path: `.github/workflows/${name}`, content: render(template, vars) });
  }
  const changed = await changedFiles(h.gh, base, files);
  if (changed.length === 0) return { pr: null, message: pin.sha === sha ? `the callers already pin ${sha}` : `the callers already match ${sha}` };
  const short = sha.slice(0, 7);
  const body = `Moves the agent factory's callers from \`${pin.sha}\` to \`${sha}\` (${h.factory.repo}). Generated by \`cli/factory.ts upgrade\`.\n\nRead the release's changelog before merging.`;
  const r = await proposeFiles(h.gh, `factory/upgrade-${short}`, changed, `Upgrade the agent factory to ${short}`, body);
  // The control caller arrives with this PR; the record it writes can only be created after the merge.
  const control = (await getVariable(h.gh, CONTROL_ISSUE_VARIABLE)) === null ? '; once it is merged, run init again to create the control record' : '';
  return { pr: r.pr, message: `${r.created ? `opened upgrade PR #${r.pr}` : `upgrade PR #${r.pr} is already open`}${control}` };
}
