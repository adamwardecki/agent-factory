// Inspect: what is true of the target repository right now, read from GitHub and never from the local checkout. It is
// the first of three layers (inspect, plan, apply): it only reads, holds no opinion about what to install, and has no
// prompts. Project files are parsed as data (package.json is JSON); nothing in the project is run.
//
// The remote default branch is the authority. A local checkout may suggest values, but installation is planned against
// what is on GitHub.

import { CONFIG_PATH } from '../router/config.ts';
import { CONTROL_ISSUE_VARIABLE } from '../router/control-record.ts';
import { branchHead, defaultBranch, readRepoFile } from '../router/github.ts';
import { dig, str } from '../router/json.ts';
import { isRecord } from '../router/util.ts';
import { type Finding, hasErrors, INSTALL_BRANCH, preflight } from './doctor.ts';
import { type EventPolicy, readEventPolicy } from './event-policy.ts';
import type { Host } from './host.ts';
import { CALLER_PATHS, getVariable, labelNames, openPullFrom, secretNames } from './repo.ts';

export const GITIGNORE_PATH = '.gitignore';
export const DRY_RUN_VARIABLE = 'FACTORY_DRY_RUN';

// The lockfiles that say which package manager a project uses. A project with two managers' lockfiles in one ecosystem
// has not said which one its install command is.
export const LOCKFILES: readonly { manager: string; ecosystem: 'node' | 'python'; files: readonly string[] }[] = [
  { manager: 'npm', ecosystem: 'node', files: ['package-lock.json', 'npm-shrinkwrap.json'] },
  { manager: 'pnpm', ecosystem: 'node', files: ['pnpm-lock.yaml'] },
  { manager: 'yarn', ecosystem: 'node', files: ['yarn.lock'] },
  { manager: 'bun', ecosystem: 'node', files: ['bun.lock', 'bun.lockb'] },
  { manager: 'uv', ecosystem: 'python', files: ['uv.lock'] },
  { manager: 'poetry', ecosystem: 'python', files: ['poetry.lock'] },
  { manager: 'pipenv', ecosystem: 'python', files: ['Pipfile.lock'] },
];
export const LOCKFILE_NAMES: readonly string[] = LOCKFILES.flatMap((l) => l.files);

// The file's text on the default branch, and on the install branch while a pull request from it is open. null: absent.
export type FileState = { base: string | null; pr: string | null };

export type WorkflowPermissions = { defaultWorkflowPermissions: string; canApprovePullRequestReviews: boolean };

// What the admin-only endpoints say. Names of secrets, never their values: GitHub does not return them.
export type RepositorySettings = {
  workflow: WorkflowPermissions;
  labels: string[];
  secrets: string[];
  variables: Record<string, string | null>;
};

// The default branch's project, as data. `packageJson` is null when there is none at the root.
export type ProjectFacts = {
  lockfiles: string[];
  packageJson: { valid: boolean; scripts: string[]; packageManager: string | null } | null;
};

export type RepositoryInspection = {
  repo: string;
  defaultBranch: string;
  defaultSha: string; // the head of the default branch; the precondition for the files an install proposes
  access: Finding[]; // the preflight's findings; an error means nothing else was read
  installBranch: string;
  installPr: number | null;
  files: Record<string, FileState>; // the callers, the config and .gitignore, by path
  settings: RepositorySettings | null; // null: the access findings stopped the inspection first
  eventPolicy: EventPolicy; // whether the router's events are allowed (a public repository needs a policy)
  project: ProjectFacts;
};

function packageFacts(text: string | null): ProjectFacts['packageJson'] {
  if (text === null) return null;
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw)) return { valid: false, scripts: [], packageManager: null };
    return { valid: true, scripts: isRecord(raw.scripts) ? Object.keys(raw.scripts) : [], packageManager: typeof raw.packageManager === 'string' ? raw.packageManager : null };
  } catch {
    return { valid: false, scripts: [], packageManager: null };
  }
}

export async function inspectRepository(h: Host): Promise<RepositoryInspection> {
  // What can fail before anything exists stops the inspection: without admin access the settings endpoints answer 403.
  const access = await preflight(h);
  const base = await defaultBranch(h.gh);
  const empty: RepositoryInspection = { repo: h.gh.repo, defaultBranch: base, defaultSha: '', access, installBranch: INSTALL_BRANCH, installPr: null, files: {}, settings: null, eventPolicy: { state: 'not-needed' }, project: { lockfiles: [], packageJson: null } };
  if (hasErrors(access)) return empty;
  const head = await branchHead(h.gh, base);
  if (head === null) throw new Error(`the default branch ${base} of ${h.gh.repo} has no commits to install onto`);

  // Every file is read at a commit, never a branch name: the default branch moving during the inspection cannot mix two
  // states into one snapshot, and `defaultSha` is the commit the files were read at.
  const installPr = await openPullFrom(h.gh, INSTALL_BRANCH);
  const prHead = installPr === null ? null : await branchHead(h.gh, INSTALL_BRANCH);
  const files: Record<string, FileState> = {};
  for (const path of [...CALLER_PATHS, CONFIG_PATH, GITIGNORE_PATH]) {
    files[path] = { base: await readRepoFile(h.gh, path, head), pr: prHead === null ? null : await readRepoFile(h.gh, path, prHead) };
  }

  const w = await h.gh.call('GET', `/repos/${h.gh.repo}/actions/permissions/workflow`);
  const settings: RepositorySettings = {
    workflow: { defaultWorkflowPermissions: str(dig(w, 'default_workflow_permissions')) || 'read', canApprovePullRequestReviews: dig(w, 'can_approve_pull_request_reviews') === true },
    labels: await labelNames(h.gh),
    secrets: await secretNames(h.gh),
    variables: { [DRY_RUN_VARIABLE]: await getVariable(h.gh, DRY_RUN_VARIABLE), [CONTROL_ISSUE_VARIABLE]: await getVariable(h.gh, CONTROL_ISSUE_VARIABLE) },
  };

  const lockfiles: string[] = [];
  for (const name of LOCKFILE_NAMES) if ((await readRepoFile(h.gh, name, head)) !== null) lockfiles.push(name);
  return { ...empty, defaultSha: head, installPr, files, settings, eventPolicy: await readEventPolicy(h.gh), project: { lockfiles, packageJson: packageFacts(await readRepoFile(h.gh, 'package.json', head)) } };
}
