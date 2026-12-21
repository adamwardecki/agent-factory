// `doctor`: checks a repo against the install contract and prints what's wrong. It only reads. Workflow files are
// read as text (there's no YAML parser), so what it says about them is a hint, not a proof.

import { CONFIG_PATH, ConfigError, isDryRun, isPaused, STAGE_WORKFLOW_PATH } from '../router/config.ts';
import { CONTROL_ISSUE_VARIABLE } from '../router/control-record.ts';
import type { ControlReport } from '../router/control-report.ts';
import { normalizeEnvironment, RUNNER_LABELS, runnerLabel, runnerOf } from '../router/environment.ts';
import { defaultBranch, GitHubError, readRepoFile } from '../router/github.ts';
import { dig, rows, str } from '../router/json.ts';
import { type ReleaseManifest, ReleaseManifestError } from '../router/release-manifest.ts';
import { parseRepoConfig, type RepoConfig } from '../router/repo-config.ts';
import { CONTROL_CALLER, SETUP_CALLER } from '../scripts/render-callers.ts';
import { assessCompatibility, configProblem, evaluatePolicy, installedProblems, releaseAt, sameOwner, thirdPartyActions } from './compatibility.ts';
import type { Host } from './host.ts';
import {
  aiSecretRead,
  type CallerPin,
  type CallerRead,
  callerInterfaces,
  commitExists,
  FACTORY_WORKFLOWS,
  getVariable,
  INSTALL_BRANCH,
  issuesInFlight,
  LEGACY_AI_SECRET,
  labelNames,
  labelProblems,
  openPullFrom,
  openUpgradePulls,
  readCallers,
  releaseVersions,
  resolveCommit,
  SIGNING_SECRET,
  secretNames,
  setAiSecret,
  wrongCaseMessage,
} from './repo.ts';
import { assessReadiness, readinessLines } from './verify-setup.ts';

export type Level = 'error' | 'warning' | 'info';
export type Finding = { level: Level; check: string; message: string };

// The branch init opens its pull request from. doctor names that PR instead of reporting missing files.
export { INSTALL_BRANCH };

const status = (err: unknown) => (err instanceof GitHubError ? err.status : null);
// A 403 or 404 on a settings or rules endpoint means this token or plan can't read it, not that it's wrong.
const unreadable = (err: unknown) => status(err) === 403 || status(err) === 404;

async function access(h: Host): Promise<Finding[]> {
  const out: Finding[] = [];
  const repo = await h.gh.call('GET', `/repos/${h.gh.repo}`);
  if (dig(repo, 'permissions', 'admin') !== true) out.push({ level: 'error', check: 'access', message: `the gh token has no admin access to ${h.gh.repo}; secrets, variables and Actions settings need it, so the other checks can't run` });
  const scopes = await h.scopes();
  if (scopes === null) {
    out.push({ level: 'warning', check: 'access', message: 'the gh token reports no scopes (a fine-grained token?); it needs Administration, Secrets, Variables, Workflows, Contents, Issues and Pull requests write on this repo' });
  } else {
    for (const s of ['repo', 'workflow']) if (!scopes.includes(s)) out.push({ level: 'error', check: 'access', message: `the gh token lacks the ${s} scope: run \`gh auth refresh -s ${s}\`` });
  }
  return out;
}

// The references the allowed-actions policy has to admit for these callers: every factory workflow reference they carry (the actual
// repository, workflow and commit, not a stand-in) and the third-party actions the pinned releases use, read from their files, with
// the actions those use in turn. With no callers yet, only the unpinned stand-ins can be named.
export type Needed = { refs: string[]; unpinned: string[]; notes: string[] };
export async function neededActions(h: Host, pins: readonly CallerPin[]): Promise<Needed> {
  const refs = new Set<string>();
  const shas = new Set<string>();
  for (const p of pins) {
    refs.add(`${p.repository}/.github/workflows/${p.workflow}@${p.sha}`);
    shas.add(p.sha);
  }
  const notes: string[] = [];
  const unread = new Set<string>();
  let anyRead = false;
  for (const sha of shas) {
    if (!(await commitExists(h.factory, sha))) continue;
    const found = await thirdPartyActions(h.factory, sha);
    if (found.readable > 0) anyRead = true;
    for (const r of found.refs) refs.add(r);
    for (const r of found.unread) unread.add(r);
  }
  // Nothing pinned yet, or a release whose files cannot be read: the actions are still needed, at a commit nobody can name.
  const unpinned = pins.length === 0 ? [`${h.factory.repo}/.github/workflows/stage.yml@`, 'anthropics/claude-code-action@'] : anyRead ? [] : ['anthropics/claude-code-action@'];
  if (pins.length > 0 && !anyRead) notes.push('the files of the pinned release could not be read, so the third-party actions it uses are judged by name only, not by the commits it pins');
  if (unpinned.includes('anthropics/claude-code-action@')) notes.push('the actions claude-code-action itself uses (such as oven-sh/setup-bun) are checked once the callers pin a release whose files can be read');
  if (unread.size > 0) notes.push(`the definition of ${[...unread].join(', ')} could not be read, so whether the policy admits the actions ${unread.size === 1 ? 'it uses' : 'they use'} is unresolved`);
  return { refs: [...refs].sort(), unpinned, notes };
}

// The allowed-actions policy against what is needed. Unknown policy syntax is an explicit "unresolved", never a guess either way.
// GitHub admits a reference whose owner is this repository's owner under any policy, so only the others are evaluated.
export async function actions(h: Host, needed: Needed): Promise<Finding[]> {
  const p = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/permissions`);
  if (dig(p, 'enabled') !== true) return [{ level: 'error', check: 'actions', message: 'GitHub Actions is turned off for this repo' }];
  const allowed = str(dig(p, 'allowed_actions'));
  if (allowed === 'local_only') return [{ level: 'error', check: 'actions', message: 'Actions only allows actions from this repo; the factory needs its own repo, actions/*, anthropics/claude-code-action and the actions it uses (oven-sh/setup-bun)' }];
  if (allowed !== 'selected') return [];
  const sel = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/permissions/selected-actions`);
  const patterns = rows(dig(sel, 'patterns_allowed')).map(str);
  const out: Finding[] = [];
  const others = (refs: readonly string[]) => refs.filter((r) => !sameOwner(r, h.gh.repo));
  const refs = others(needed.refs);
  const stand = others(needed.unpinned).map((u) => `${u}${'0'.repeat(40)}`);
  const verdict = evaluatePolicy(patterns, [...refs, ...stand]);
  if (verdict.unknown.length > 0) {
    out.push({ level: 'info', check: 'actions', message: `the allowed-actions policy uses syntax doctor does not evaluate (${verdict.unknown.map((u) => JSON.stringify(u)).join(', ')}); whether it admits ${refs.length + stand.length} needed action reference${refs.length + stand.length === 1 ? '' : 's'} is unresolved, so none is reported as admitted or refused` });
  } else {
    for (const n of verdict.missing) {
      // A reference whose commit is not known yet: a pattern that names this action at a specific commit may admit the real one.
      const prefix = n.slice(0, n.length - 40);
      if (stand.includes(n) && patterns.some((pt) => pt.startsWith(prefix))) {
        out.push({ level: 'info', check: 'actions', message: `the allowed-actions policy admits ${prefix.slice(0, -1)} only at specific commits; whether it admits the one the callers will pin is unresolved until they are installed` });
        continue;
      }
      out.push({ level: 'error', check: 'actions', message: `the allowed-actions policy doesn't admit ${stand.includes(n) ? prefix.slice(0, -1) : n}` });
    }
  }
  for (const note of needed.notes) out.push({ level: 'info', check: 'actions', message: note });
  if (dig(sel, 'github_owned_allowed') !== true) out.push({ level: 'error', check: 'actions', message: 'the allowed-actions policy doesn\'t admit actions made by GitHub (actions/checkout and others)' });
  return out;
}

async function pullRequestSetting(h: Host, preflight: boolean): Promise<Finding[]> {
  const out: Finding[] = [];
  const owner = h.gh.repo.split('/')[0] ?? '';
  const repo = await h.gh.call('GET', `/repos/${h.gh.repo}`);
  if (dig(repo, 'owner', 'type') === 'Organization') {
    try {
      const org = await h.gh.call('GET', `/orgs/${owner}/actions/permissions/workflow`);
      if (dig(org, 'can_approve_pull_request_reviews') === false) out.push({ level: 'error', check: 'pull requests', message: `the organisation ${owner} doesn't let Actions create pull requests; an organisation owner has to allow it` });
    } catch (err) {
      if (!unreadable(err)) throw err;
      out.push({ level: 'info', check: 'pull requests', message: `couldn't read the organisation's Actions setting for pull requests` });
    }
  }
  // init turns the repo setting on itself, so before init only the organisation's lock matters.
  if (preflight) return out;
  const w = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/permissions/workflow`);
  if (dig(w, 'can_approve_pull_request_reviews') !== true) out.push({ level: 'error', check: 'pull requests', message: '"Allow GitHub Actions to create and approve pull requests" is off; init turns it on' });
  return out;
}

// Rules on the factory's branches. The publish job pushes unsigned commits and force-pushes after a rebase.
async function branchRules(h: Host): Promise<Finding[]> {
  let rules: unknown[];
  try {
    rules = rows(await h.gh.call('GET', `/repos/${h.gh.repo}/rules/branches/${encodeURIComponent('factory/issue-1')}`));
  } catch (err) {
    if (!unreadable(err)) throw err;
    return [{ level: 'info', check: 'branch rules', message: 'couldn\'t read the rules for factory/issue-* (rulesets need a paid plan on private repos)' }];
  }
  const why: Record<string, string> = {
    required_signatures: 'requires signed commits, and the publish job pushes unsigned ones',
    pull_request: 'requires a pull request, and the publish job pushes to factory/issue-<n> directly',
    required_status_checks: 'requires status checks before a push, and the publish job pushes commits nothing has checked yet',
    required_deployments: 'requires deployments before a push, and the publish job pushes directly',
    merge_queue: 'requires a merge queue, and the publish job pushes directly',
    creation: 'restricts creating branches, and the publish job creates factory/issue-<n>',
    update: 'restricts updating branches, and the publish job pushes to factory/issue-<n>',
    non_fast_forward: 'blocks force pushes, and a rebase round force-pushes',
  };
  return rules.flatMap((r) => {
    const reason = why[str(dig(r, 'type'))];
    return reason ? [{ level: 'error' as const, check: 'branch rules', message: `a rule on factory/issue-* ${reason}` }] : [];
  });
}

// One caller file: whether it is there, and everything it references. Every reference counts, not the first: a second one at another
// commit would be run by the factory as a different release.
async function callerFindings(h: Host, base: string, read: CallerRead, present: Set<string>, install: number | null, pending: (what: string) => Finding): Promise<Finding[]> {
  const { path, text } = read;
  if (text === null) {
    // The other callers are installed and this one is not: an install from before this caller existed. Unsigned status is
    // never trusted, so a release that guards writes refuses to write until `upgrade` installs the control caller. The
    // setup caller is not needed for work (established dispatch is unaffected) but setup verification cannot run without it.
    const legacy = present.size > 0 && install === null;
    const message = legacy && path.endsWith(`/${CONTROL_CALLER}`)
      ? `${path} is missing on ${base}; this install predates signed control: run \`upgrade <sha>\` to install it (until then a factory release that guards writes refuses to write)`
      : legacy && path.endsWith(`/${SETUP_CALLER}`)
        ? `${path} is missing on ${base}; this install predates setup verification: run \`upgrade <sha>\` to install it (ordinary dispatch is unaffected, but setup cannot be verified until then)`
        : null;
    return [message === null ? pending(path) : { level: 'error', check: 'callers', message }];
  }
  if (read.problem) return [{ level: 'error', check: 'callers', message: `${path} uses syntax doctor does not read, so what it pins cannot be shown: ${read.problem}` }];
  if (read.pins.length === 0) return [{ level: 'error', check: 'callers', message: `${path} has no pinned \`uses: <owner>/<repo>/.github/workflows/<file>@<sha>\` line` }];
  const out: Finding[] = [];
  const at = (p: CallerPin) => `${p.repository}/.github/workflows/${p.workflow}@${p.sha.slice(0, 7)}`;
  const distinct = new Set(read.pins.map((p) => `${p.repository}@${p.sha}`));
  if (distinct.size > 1) out.push({ level: 'error', check: 'callers', message: `${path} references different pins (${read.pins.map(at).join(', ')}); a caller runs one release, so the factory refuses to write until they agree: run \`upgrade <sha>\`` });
  for (const p of read.pins) if (!FACTORY_WORKFLOWS.includes(p.workflow)) out.push({ level: 'error', check: 'callers', message: `${path} references ${p.workflow}, which is not a workflow of the factory` });
  const seen = new Set<string>();
  for (const pin of read.pins) {
    if (seen.has(`${pin.repository}@${pin.sha}`)) continue;
    seen.add(`${pin.repository}@${pin.sha}`);
    if (pin.repository !== h.factory.repo) {
      out.push({ level: 'warning', check: 'callers', message: `${path} pins ${pin.repository}, not ${h.factory.repo}` });
      continue;
    }
    if (!(await commitExists(h.factory, pin.sha))) {
      out.push({ level: 'error', check: 'callers', message: `${path} pins ${pin.sha}, which isn't a commit of ${pin.repository}` });
      continue;
    }
    // The release the callers pin is what has to understand them, whatever this clone is at.
    const speaks = (await releaseVersions(h.factory, pin.sha)).interface;
    const says = callerInterfaces(text);
    if (says.length === 0) out.push({ level: 'error', check: 'callers', message: `${path} speaks caller interface unknown; the release it pins speaks ${speaks}` });
    for (const i of new Set(says)) if (i !== speaks) out.push({ level: 'error', check: 'callers', message: `${path} speaks caller interface ${i}; the release it pins speaks ${speaks}` });
  }
  return out;
}

// What the pinned release itself says about the installation: callers that do not agree with each other, a release that predates
// the guards, a configuration version it does not read, a moved version tag, and (when a verified status report is given) what is in
// flight against it, and what an open upgrade pull request would do if it were merged now.
async function releaseFindings(h: Host, reads: CallerRead[], configText: string | null, options: DoctorOptions): Promise<Finding[]> {
  const out: Finding[] = [];
  const pins = reads.flatMap((r) => r.pins.map((p) => ({ ...p, path: r.path })));
  const shas = [...new Set(pins.map((p) => p.sha))];
  if (shas.length > 1) {
    const by = (sha: string) => [...new Set(pins.filter((p) => p.sha === sha).map((p) => p.path.split('/').pop()))].join(', ');
    out.push({ level: 'error', check: 'callers', message: `the installed callers pin different commits (${shas.map((s) => `${s.slice(0, 7)}: ${by(s)}`).join('; ')}); every guard refuses to write while they differ: run \`upgrade <sha>\` to move them together` });
    return out;
  }
  const sha = shas[0];
  if (sha === undefined || !(await commitExists(h.factory, sha))) return out;
  let release: { manifest: ReleaseManifest; inferred: boolean };
  try {
    release = await releaseAt(h.factory, sha);
  } catch (err) {
    if (!(err instanceof ReleaseManifestError)) throw err;
    return [...out, { level: 'error', check: 'release', message: `the pinned release ${sha.slice(0, 7)} has a release.json this CLI cannot read (${err.message}); nothing is assumed about it` }];
  }
  const { manifest, inferred } = release;
  if (!manifest.capabilities.includes('fresh-control')) {
    out.push({ level: 'error', check: 'release', message: `the pinned release ${sha.slice(0, 7)} ${inferred ? 'predates release manifests and' : `(${manifest.version})`} does not carry the fresh-control guards (stop and publication guards): its publishers cannot be stopped by a pause. Upgrade to a bridge release first, then to the one you want` });
  }
  if (configText !== null) {
    try {
      const version = (JSON.parse(configText) as { version?: unknown }).version;
      const problem = typeof version === 'number' ? configProblem(version, manifest) : null;
      if (problem) out.push({ level: 'warning', check: 'compatibility', message: problem });
    } catch {
      // The config check above reports an unreadable file.
    }
  }
  out.push(...(await movedTags(h, sha, manifest)));
  return [...out, ...(await controlFindings(h, sha, manifest, options))];
}

// A version label is a name for one commit. The factory has no fixed tag convention, so a tag named like the pinned release's label
// (with or without a leading v) that now resolves to another commit is one that moved or was reused: what a person reads as "the
// release" is not what runs. No such tag is not a finding.
async function movedTags(h: Host, sha: string, manifest: ReleaseManifest): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const tag of [manifest.version, `v${manifest.version}`]) {
    let now: string;
    try {
      now = await resolveCommit(h.factory, tag);
    } catch (err) {
      if (err instanceof GitHubError || (err instanceof Error && /is not a commit, tag or branch/.test(err.message))) continue;
      throw err;
    }
    if (now !== sha) out.push({ level: 'error', check: 'release', message: `the tag ${tag} of ${h.factory.repo} now points at ${now.slice(0, 7)}, but the callers pin ${sha.slice(0, 7)} (release ${manifest.version}): the tag moved, or the pin is not the release it was reviewed as` });
  }
  return out;
}

// The checks that need a verified look at what is in flight (the control workflow's status report). Opt-in: asking for one
// dispatches a workflow, which a doctor that only reads does not do by itself.
async function controlFindings(h: Host, sha: string, manifest: ReleaseManifest, options: DoctorOptions): Promise<Finding[]> {
  const c = options.control;
  if (c === undefined) return [];
  if ('error' in c) return [{ level: 'info', check: 'control', message: `no verified status report (${c.error}); signatures, active runs and in-flight state were not checked` }];
  const report = c.report;
  const out: Finding[] = [];
  for (const i of report.issues) {
    if (i.signature !== 'ok' && i.signature !== 'none') out.push({ level: 'error', check: 'control', message: `#${i.number}: its state is signed ${JSON.stringify(i.signature)}, so it is not trusted; the router will not act on it` });
  }
  const problems = installedProblems(manifest, sha, report).filter((p) => !/state is signed/.test(p));
  for (const p of problems) out.push({ level: 'error', check: 'control', message: `${p}${report.paused ? '' : '; the factory is not paused: pause it now'}` });
  // An open upgrade pull request is a merge that has not happened: what merging it now would do to what is in flight.
  for (const { pr, branch } of await openUpgradePulls(h.gh)) {
    const callers = await readCallers(h.gh, branch);
    const target = [...new Set(callers.flatMap((r) => r.pins.map((p) => p.sha)))];
    if (target.length !== 1 || target[0] === undefined || target[0] === sha) continue;
    let to: ReleaseManifest;
    try {
      to = (await releaseAt(h.factory, target[0])).manifest;
    } catch (err) {
      if (!(err instanceof ReleaseManifestError)) throw err;
      out.push({ level: 'error', check: 'upgrade', message: `upgrade PR #${pr} moves the callers to ${target[0].slice(0, 7)}, whose release.json cannot be read (${err.message})` });
      continue;
    }
    const a = assessCompatibility(manifest, to, report);
    for (const b of a.blockers) out.push({ level: 'error', check: 'upgrade', message: `merging upgrade PR #${pr} (to ${to.version}) now would be unsafe: ${b}` });
  }
  return out;
}

// Where the repository's commands run (environment.runner), and what a macOS runner costs and does not do. init never asks: macOS
// is an opt-in written into factory.json by hand.
export function runnerFindings(config: RepoConfig): Finding[] {
  const env = normalizeEnvironment(config);
  if (runnerOf(env) === 'ubuntu') return [{ level: 'info', check: 'runner', message: `verify runs the repository's commands on ${runnerLabel(env)}` }];
  const out: Finding[] = [
    { level: 'warning', check: 'runner', message: `verify runs the repository's commands on ${runnerLabel(env)} (environment.runner "macos"): macOS runner minutes cost about 10x Linux minutes on private repositories` },
    {
      level: 'info',
      check: 'runner',
      message: `the agent stages (plan, build, review, fix) stay on ${RUNNER_LABELS.ubuntu}: on macOS the agent's environment scrub keeps nothing out of reach, so the builder and fixer can't compile macOS-only code, and verify is what catches it. Their install (environment.commands.install) runs on Ubuntu too, so it must work there`,
    },
  ];
  // SwiftPM sandboxes a manifest with sandbox-exec, which cannot start inside the verify sandbox.
  for (const [name, cmd] of Object.entries(env.commands)) {
    if (cmd !== null && /(?:^|[\s;&|])swift\s+(?:build|test|run)\b/.test(cmd) && !/--disable-sandbox\b/.test(cmd)) {
      out.push({ level: 'warning', check: 'runner', message: `environment.commands.${name} runs SwiftPM without --disable-sandbox: SwiftPM's own sandbox can't start inside the verify sandbox, so the step will fail` });
    }
  }
  return out;
}

async function contract(h: Host, base: string, reads: CallerRead[], options: DoctorOptions): Promise<Finding[]> {
  const out: Finding[] = [];
  const install = await openPullFrom(h.gh, INSTALL_BRANCH);
  const pending = (what: string): Finding =>
    install !== null
      ? { level: 'info', check: 'install', message: `${what} is in install PR #${install}, not yet merged` }
      : { level: 'error', check: 'install', message: `${what} is missing on ${base}; run init` };

  const config = await readRepoFile(h.gh, CONFIG_PATH, base);
  if (config === null) out.push(pending(CONFIG_PATH));
  else {
    try {
      out.push(...runnerFindings(parseRepoConfig(JSON.parse(config))));
    } catch (err) {
      if (!(err instanceof ConfigError || err instanceof SyntaxError)) throw err;
      out.push({ level: 'error', check: 'config', message: `${CONFIG_PATH}: ${err.message}` });
    }
  }

  const present = new Set(reads.filter((r) => r.text !== null).map((r) => r.path));
  for (const read of reads) out.push(...(await callerFindings(h, base, read, present, install, pending)));
  out.push(...(await releaseFindings(h, reads, config, options)));

  const gitignore = (await readRepoFile(h.gh, '.gitignore', base)) ?? '';
  if (!/^\/?\.factory\/?$/m.test(gitignore)) out.push({ level: 'warning', check: 'install', message: '.gitignore doesn\'t list .factory/; linters that read .gitignore will trip over the agents\' working directory' });

  const labels = labelProblems(await labelNames(h.gh));
  if (labels.missing.length > 0) out.push({ level: 'error', check: 'labels', message: `missing labels: ${labels.missing.join(', ')}; init creates them` });
  for (const w of labels.wrongCase) out.push({ level: 'error', check: 'labels', message: wrongCaseMessage(w) });

  // Pause and resume live in a signed record on a control issue that the control workflow creates once; the variable
  // names it. Unset means a repo that has not run the control workflow's init: not paused by a record, and not able to
  // pause by one either.
  const control = await getVariable(h.gh, CONTROL_ISSUE_VARIABLE);
  if (control === null || control === '') out.push({ level: 'warning', check: 'control', message: `control not initialised (${CONTROL_ISSUE_VARIABLE} is unset): pause and resume have no signed record yet; once the callers are merged, run init again to create it` });
  else if (!/^[1-9]\d{0,8}$/.test(control)) out.push({ level: 'error', check: 'control', message: `${CONTROL_ISSUE_VARIABLE} is ${JSON.stringify(control)}, not an issue number: every guard treats a malformed control as paused` });

  const secrets = new Set(await secretNames(h.gh));
  if (!secrets.has(SIGNING_SECRET)) out.push({ level: 'error', check: 'secrets', message: `the ${SIGNING_SECRET} secret is missing; init generates it` });
  // The AI credential is checked under the name the installed stage caller passes, so a repository pinned to a release from before
  // the rename is checked against the secret it actually uses.
  const aiSecret = aiSecretRead(reads.find((r) => r.path === STAGE_WORKFLOW_PATH)?.text ?? null);
  if (!secrets.has(aiSecret)) {
    const old = aiSecret !== LEGACY_AI_SECRET && secrets.has(LEGACY_AI_SECRET) ? ` (${LEGACY_AI_SECRET} is set, but the installed callers no longer read it; a secret's value cannot be copied, so set the new one and then delete the old)` : '';
    out.push({ level: 'error', check: 'secrets', message: `the ${aiSecret} secret is missing; it holds the AI provider's credential${old}. Set it yourself: ${setAiSecret(aiSecret, h.gh.repo)}` });
  } else if (aiSecret !== LEGACY_AI_SECRET && secrets.has(LEGACY_AI_SECRET)) {
    out.push({ level: 'info', check: 'secrets', message: `${LEGACY_AI_SECRET} is no longer read by the installed callers (they read ${aiSecret}); delete it: \`gh secret delete ${LEGACY_AI_SECRET} --repo ${h.gh.repo}\`` });
  }
  return out;
}

// What the default branch's rules mean for a factory PR. Read from rulesets and from classic branch protection.
async function defaultBranchRules(h: Host, base: string): Promise<Finding[]> {
  const checks: string[] = [];
  let reviews = 0;
  let readable = false;
  try {
    for (const r of rows(await h.gh.call('GET', `/repos/${h.gh.repo}/rules/branches/${encodeURIComponent(base)}`))) {
      if (dig(r, 'type') === 'required_status_checks') for (const c of rows(dig(r, 'parameters', 'required_status_checks'))) checks.push(str(dig(c, 'context')));
      if (dig(r, 'type') === 'pull_request') reviews = Math.max(reviews, Number(dig(r, 'parameters', 'required_approving_review_count') ?? 0));
    }
    readable = true;
  } catch (err) {
    if (!unreadable(err)) throw err;
  }
  try {
    const p = await h.gh.call('GET', `/repos/${h.gh.repo}/branches/${encodeURIComponent(base)}/protection`);
    for (const c of rows(dig(p, 'required_status_checks', 'contexts'))) checks.push(str(c));
    reviews = Math.max(reviews, Number(dig(p, 'required_pull_request_reviews', 'required_approving_review_count') ?? 0));
    readable = true;
  } catch (err) {
    // 404: no classic protection on the branch, which is an answer.
    if (status(err) === 404) readable = true;
    else if (!unreadable(err)) throw err;
  }
  if (!readable) return [{ level: 'info', check: 'default branch', message: `couldn't read the rules on ${base}` }];
  const out: Finding[] = [];
  const unique = [...new Set(checks)];
  if (unique.length > 0) out.push({ level: 'info', check: 'default branch', message: `${base} requires ${unique.join(', ')}: on a factory PR they run only after someone approves the workflow runs` });
  if (reviews < 1) out.push({ level: 'warning', check: 'default branch', message: `${base} doesn't require an approving review; the factory never merges, but nothing stops someone else merging unreviewed work` });
  const signoff = unique.filter((c) => /\b(cla|dco)\b/i.test(c));
  if (signoff.length > 0) out.push({ level: 'warning', check: 'default branch', message: `${signoff.join(', ')} is required: the factory's commits are by github-actions[bot], which can't sign a CLA or DCO` });
  return out;
}

// The mode and what is in flight. How to go live is not here: only a verified setup offers it (readiness, below).
async function running(h: Host): Promise<Finding[]> {
  const dry = await getVariable(h.gh, 'FACTORY_DRY_RUN');
  const paused = await getVariable(h.gh, 'FACTORY_PAUSED');
  const flight = await issuesInFlight(h.gh);
  return [
    { level: 'info', check: 'mode', message: isDryRun(dry ?? undefined) ? `dry run (FACTORY_DRY_RUN ${dry === null ? 'unset' : `is ${JSON.stringify(dry)}`})` : 'live (FACTORY_DRY_RUN=0)' },
    ...(isPaused(paused ?? undefined) ? [{ level: 'info' as const, check: 'mode', message: `paused (FACTORY_PAUSED is ${JSON.stringify(paused)})` }] : []),
    { level: 'info', check: 'issues', message: flight.length === 0 ? 'no issues in flight' : `in flight: ${flight.map((n) => `#${n}`).join(', ')}` },
  ];
}

// The checks that can fail before anything is installed. init runs these and stops on an error.
// Without admin access the settings endpoints answer 403, so the checks stop at the access findings.
export async function preflight(h: Host): Promise<Finding[]> {
  const first = await access(h);
  if (hasErrors(first)) return first;
  return [...first, ...(await actions(h, await neededActions(h, []))), ...(await pullRequestSetting(h, true)), ...(await branchRules(h))];
}

// Setup readiness, as information. It never makes doctor fail: an established installation keeps working when its onboarding
// evidence expires, and a fresh one is simply not verified yet. It is assessed only when the checks above found no error, and
// only then does anything say how to go live: with an error, nothing says the factory is ready. The pause it reads is the
// FACTORY_PAUSED variable; `status` also verifies the signed record.
async function readiness(h: Host, ready: boolean, now: () => Date): Promise<Finding[]> {
  if (!ready) return [{ level: 'info', check: 'readiness', message: 'not assessed while the errors above remain' }];
  try {
    const lines = readinessLines(await assessReadiness(h, { now }));
    return lines.map((l) => ({ level: 'info' as const, check: 'readiness', message: l.trimStart() }));
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    return [{ level: 'info', check: 'readiness', message: `could not be assessed: ${err.message}` }];
  }
}

export type DoctorOptions = {
  now?: () => Date;
  // A verified status report from the control workflow (cli/control.ts fetchControlReport), or why there is none. Given, doctor also
  // checks the signatures, the state and the active attempts against the installed release, and an open upgrade pull request
  // against both. Absent, doctor reads only and says nothing about them: fetching one runs a workflow.
  control?: { report: ControlReport } | { error: string };
  // Whether to add the setup readiness. The installation's own final check (install-run's finish) leaves it out: what it
  // concludes is the installation's, and the command that ran it says the readiness once.
  readiness?: boolean;
};

export async function doctor(h: Host, o: DoctorOptions = {}): Promise<Finding[]> {
  const base = await defaultBranch(h.gh);
  const first = await access(h);
  if (hasErrors(first)) return first;
  const reads = await readCallers(h.gh, base);
  const checks = [
    ...first,
    ...(await actions(h, await neededActions(h, reads.flatMap((r) => r.pins)))),
    ...(await upgradePullActions(h)),
    ...(await pullRequestSetting(h, false)),
    ...(await branchRules(h)),
    ...(await contract(h, base, reads, o)),
    ...(await defaultBranchRules(h, base)),
  ];
  return [...checks, ...(await running(h)), ...(o.readiness === false ? [] : await readiness(h, !hasErrors(checks), o.now ?? (() => new Date())))];
}

// The same policy check for the commit an open upgrade pull request would pin, so a policy that admits today's pins and not the
// next ones is found before the merge rather than by a run that cannot start.
async function upgradePullActions(h: Host): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const { pr, branch } of await openUpgradePulls(h.gh)) {
    const pins = (await readCallers(h.gh, branch)).flatMap((r) => r.pins);
    for (const f of (await actions(h, await neededActions(h, pins))).filter((x) => !/made by GitHub/.test(x.message))) out.push({ ...f, message: `upgrade PR #${pr}: ${f.message}` });
  }
  return out;
}

const ORDER: Record<Level, number> = { error: 0, warning: 1, info: 2 };
export function report(findings: readonly Finding[]): string {
  return [...findings]
    .sort((a, b) => ORDER[a.level] - ORDER[b.level])
    .map((f) => `${f.level.padEnd(7)} ${f.check}: ${f.message}`)
    .join('\n');
}

export const hasErrors = (findings: readonly Finding[]) => findings.some((f) => f.level === 'error');

