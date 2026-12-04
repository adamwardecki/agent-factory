// What an issue's signed state means for the person looking at it: one projection of FactoryState, used for the visible text
// of the state comment (markers.ts renderState) and for `factory status` (cli/control.ts), so the issue and the CLI never
// disagree. Nothing here is stored or signed on its own: the machine state in the comment's marker is the record, and this
// is only words about it.
//
// Rules the text keeps:
//   - Every sentence is the factory's. The few values that come out of a state (a failed step's name, a failure summary, a
//     result code) go through plain(), which leaves letters, digits and a little punctuation, so nothing in a state can
//     become a marker, a mention, markup or a command. A person is never named, only a role.
//   - What a person should run comes from failure.ts RECOVERY_TEXT, by identifier. No agent text and no log text is shown.
//   - "Factory checks passed" is said for one commit and only while the pull request's head is that commit. A different or
//     unknown head makes no claim. Repository merge requirements are never assessed here, and the text says so.
//   - The output depends on the state and the head and on nothing else (no clock, no network, no repository), because the
//     router compares re-rendered states to tell whether anything changed.

import { COMMAND_ROLES } from './authority.ts';
import { RECOVERY_TEXT, type RecoveryAction } from './failure.ts';
import type { BlockReason, FactoryState } from './markers.ts';

export type StatusLink = { name: string; url: string };
export type StatusView = {
  title: string;
  since: string; // the state's ISO time for the current stage
  latestResult: string | null;
  reason: string | null;
  nextAction: string | null;
  actorRole: string | null; // the role(s) from factory.json that may do nextAction, as the authority module names them
  links: StatusLink[];
};

// Letters, digits, spaces and a little punctuation. Anything else (markup, a mention, a backtick, a brace) is dropped, and
// the factory's own marker word is defused.
export function plain(text: string, max: number): string {
  return text
    .replace(/[^A-Za-z0-9 .,;:()'"/+=_-]+/g, ' ')
    .replace(/factory:/gi, 'factory ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

const short = (sha: string): string => sha.replace(/[^0-9A-Za-z]/g, '').slice(0, 7);
const rolesOf = (cmd: keyof typeof COMMAND_ROLES): string => COMMAND_ROLES[cmd].join(' or ');
const sentence = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`);

// Only links the factory itself could have produced: a fragment on the same issue, or a GitHub run, pull request or issue URL.
const LINK = /^(?:#issuecomment-\d{1,12}|https:\/\/github\.com\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\/(?:actions\/runs\/\d{1,15}(?:\/attempts\/\d{1,5})?|pull\/\d{1,10}|issues\/\d{1,10}(?:#issuecomment-\d{1,12})?))$/;
const LINKED_RUNS = 3;

function linksOf(s: FactoryState): StatusLink[] {
  const out: StatusLink[] = [];
  const add = (name: string, url: string | undefined) => {
    if (url !== undefined && LINK.test(url) && !out.some((l) => l.url === url)) out.push({ name, url });
  };
  if (s.brief !== undefined) add('plan', `#issuecomment-${s.brief}`);
  add('latest failed run', s.latestResult?.url);
  const first = Math.max(0, s.runs.length - LINKED_RUNS);
  s.runs.slice(first).forEach((url, i) => {
    add(`run ${first + i + 1}`, url);
  });
  return out;
}

const when = (iso: string): string | null => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

const FIX_WHY: Record<NonNullable<FactoryState['fixReason']>, string> = {
  ci: "The repository's checks failed on the pull request head, so the fixer is working on it",
  review: 'The reviewer asked for changes, so the fixer is working on them',
  maintainer: 'A maintainer asked for changes, so the fixer is working on them',
  rebase: 'The pull request conflicts with the default branch, so the fixer is rebasing it',
};

type Words = { title: string; reason: string | null; next: string | null; role: string | null };
const words = (title: string, reason: string | null, next: string | null, role: string | null = null): Words => ({ title, reason, next, role });
const retry = (lead: string): string => `${lead} Then comment \`/retry\`.`;

// Why an issue is blocked and what a person does about it. Exhaustive: a reason added to markers.ts fails the typecheck here.
function blockedWords(s: FactoryState): Words {
  const f = s.failure;
  const about = f ? `${sentence(plain(f.summary, 200))}${f.failedStep ? ` Failed step: ${plain(f.failedStep, 80)}.` : ''}` : null;
  const queue = rolesOf('retry');
  const action = (a: RecoveryAction | undefined, fallback: RecoveryAction): string => RECOVERY_TEXT[a ?? fallback];
  const reason: BlockReason | undefined = s.blockedFor;
  switch (reason) {
    case undefined:
      return words('Blocked', 'The factory stopped this issue.', retry('Fix the cause.'), queue);
    case 'rounds':
      return words('Too many fix rounds', 'The change is still not passing after the allowed fix rounds.', retry('Fix the cause by hand, or leave it to the fixer: a retry gives it a fresh set of rounds.'), queue);
    case 'rebases':
      return words('Too many rebases', 'The pull request keeps conflicting with the default branch after the allowed rebases.', retry('Resolve the conflict by hand.'), queue);
    case 'attempts':
      return words('Too many failed attempts', about ?? 'The stage failed on every allowed attempt.', retry('Read the linked run and fix the cause.'), queue);
    case 'stuck':
      return words('No progress', 'The stage made no progress for too long.', retry('Read the linked run and fix the cause.'), queue);
    case 'stop':
      return words('Stopped', 'An authorized person stopped this issue with `/stop`.', 'Comment `/retry` to run the stage again. Resuming a paused factory does not restart a stopped issue.', queue);
    case 'human':
      return words('Needs a person', "The planner asked for a human decision; its comment says what it needs.", retry("Answer the planner's comment."), queue);
    case 'no-pr':
      return words('No pull request to check', "There is no open pull request into the default branch from the factory's branch, so its diff cannot be checked.", retry("Open or repair that pull request."), queue);
    case 'key-rotated':
      return words('Signing key changed', 'This state was signed with a signing key that has since been replaced.', `Add the \`agent:queued\` label to the issue again to restart it.`, queue);
    case 'credential':
      return words('Claude credential refused', about ?? 'Claude refused the credential before its first model call.', retry(RECOVERY_TEXT['renew-credential']), queue);
    case 'environment':
      return words('Environment setup failed', about ?? 'Setting up the environment failed before any check ran.', retry(action(f?.recoveryAction, 'fix-environment')), queue);
    case 'cancelled':
      return words(
        'Run cancelled',
        'The run was cancelled before it finished, so nothing it did counts. After `pause --cancel-active` and a resume, a cancelled issue stays blocked: resuming the factory does not restart it.',
        `${RECOVERY_TEXT['inspect-run']} Each cancelled issue needs its own \`/retry\`.`,
        queue,
      );
    case 'waits':
      return words('Waited too long', about ?? 'The stage waited many times in a row (a usage limit, a stop or a refusal) without a run getting through.', retry(`${RECOVERY_TEXT['inspect-run']} If the cause was a usage limit, renew or wait for the subscription.`), queue);
    case 'unclassified':
      return words('Stopped by an unexplained failure', about ?? 'A run failed and nothing the factory checks explains why.', retry(action(f?.recoveryAction, 'inspect-run')), queue);
    default:
      return reason satisfies never;
  }
}

// The commit a pass is claimed for must be the pull request's head right now.
type Claim = { sha: string; current: boolean } | null;

function claimOf(s: FactoryState, prHead: string | null): Claim {
  if ((s.stage !== 'in-review' && s.stage !== 'ready') || s.verifiedSha === undefined || short(s.verifiedSha) === '') return null;
  return { sha: short(s.verifiedSha), current: prHead !== null && prHead === s.verifiedSha };
}

function notCovered(c: NonNullable<Claim>, prHead: string | null): string {
  const now = prHead === null || short(prHead) === '' ? 'the pull request head could not be read' : `the head is now \`${short(prHead)}\``;
  return `The factory's verification ran on commit \`${c.sha}\`; ${now}, so that result does not cover it.`;
}

function stageWords(s: FactoryState, prHead: string | null, claim: Claim): Words {
  const pr = s.pr !== undefined ? ` PR #${s.pr}` : ' the pull request';
  switch (s.stage) {
    case 'queued':
      return words('Queued', 'The issue is in the queue and has not started.', 'The factory starts the planner on its next run; no action is needed.');
    case 'waiting':
      return words('Waiting for a free slot', 'Another issue is using the one active slot (`maxActive` in `.github/factory.json`).', `This issue starts its ${s.resume ?? 'next'} stage when the slot is free; no action is needed.`);
    case 'planning':
      return words('Planning', 'The planner is reading the issue and writing a brief.', 'A plan that touches risky paths waits for approval; any other plan goes straight to building.');
    case 'awaiting-approval': {
      const role = rolesOf('approve');
      if (s.approvalFor === 'plan') {
        return words('Waiting for approval', 'The plan touches paths the factory treats as risky; the approval request comment lists them.', 'Review the linked plan and comment `/approve` to build it, or `/stop` to stop.', role);
      }
      if (s.approvalFor === 'diff') {
        const at = s.approvalSha !== undefined && short(s.approvalSha) !== '' ? ` at commit \`${short(s.approvalSha)}\`` : '';
        return words('Waiting for approval', `The pull request changes risky files${at}; the approval request comment lists them.`, 'Review the pull request diff and comment `/approve` to continue, or `/stop` to stop. A push after that commit is checked again.', role);
      }
      return words('Waiting for approval', 'The factory is waiting for an approval.', 'Comment `/approve` to continue, or `/stop` to stop.', role);
    }
    case 'building':
      return words('Building', 'The builder is writing the change and will open a pull request.', 'The factory verifies the pull request once it is open.');
    case 'ci':
      return words('Verifying', `The factory is running the repository's configured checks (install, typecheck, lint, tests) on${pr}${s.gatedSha !== undefined && short(s.gatedSha) !== '' ? ` at commit \`${short(s.gatedSha)}\`` : ''}.`, 'Passing checks go to the agent reviewer; failing checks go to the fixer.');
    case 'in-review':
      return words('In review', `The agent reviewer is reading${pr}.`, 'Findings go to the fixer; a clean review makes the pull request ready.');
    case 'fixing':
      return words('Fixing', `${s.fixReason ? FIX_WHY[s.fixReason] : 'The fixer is working on the pull request'} (fix round ${s.round}).`, 'When the fixer pushes, the checks and the review run again on the new commit.');
    case 'ready':
      if (claim?.current) {
        return words('Factory checks passed', `This covers commit \`${claim.sha}\` only. Repository merge requirements (required checks, branch protection, human review) are not assessed by the factory.`, 'A person reviews the pull request and decides whether to merge it under the repository\'s own rules.');
      }
      return words(
        'Ready for review',
        claim ? notCovered(claim, prHead) : 'The factory has no record of the commit its checks covered. Repository merge requirements are not assessed by the factory.',
        'A person reviews the pull request, including any commit the factory has not verified.',
      );
    case 'blocked': {
      const w = blockedWords(s);
      return s.blockedFrom ? { ...w, reason: `${w.reason ?? ''} It stopped during the \`${s.blockedFrom}\` stage.`.trim() } : w;
    }
    case 'done':
      return words('Done', 'The pull request was closed, so the factory is finished with this issue.', 'Add the `agent:queued` label again to start over.');
    default:
      return s.stage satisfies never;
  }
}

function resultLine(s: FactoryState, claim: Claim): string | null {
  const r = s.latestResult;
  if (r) {
    const code = r.code !== undefined && /^[a-z][a-z0-9-]{0,39}$/.test(r.code) ? ` (${r.code})` : '';
    const at = when(r.at);
    return `${r.stage} run ${r.status === 'cancelled' ? 'cancelled' : 'failed'}${code}${at ? ` at ${at}` : ''}`;
  }
  if (!claim) return null;
  // A pass for another commit is not a result of this one; the reason says what it was for.
  if (!claim.current) return null;
  return s.stage === 'ready' ? `Verification and agent review passed for commit \`${claim.sha}\`.` : `Verification passed for commit \`${claim.sha}\`; the agent review is running.`;
}

export function projectStatus(state: FactoryState, prHead: string | null): StatusView {
  const claim = claimOf(state, prHead);
  const w = stageWords(state, prHead, claim);
  let { reason, next, role } = w;
  // A run that did not finish and will be run again (a usage limit, a stopped publish): say so on the stage it left alone.
  if (state.failure && state.stage !== 'blocked') {
    const f = state.failure;
    reason = `${reason ?? ''} The latest run did not finish: ${sentence(plain(f.summary, 200))}`.trim();
    next = RECOVERY_TEXT[f.recoveryAction];
    role = null;
  }
  return { title: w.title, since: state.since, latestResult: resultLine(state, claim), reason, nextAction: next, actorRole: role, links: linksOf(state) };
}

// ---- text ------------------------------------------------------------------------------------------------------------------

// One line of text with nothing in it that GitHub would act on: no tags (so no marker), no mention, no line break.
const line = (text: string): string => text.replace(/[<>]/g, '?').replace(/@/g, '').replace(/\s+/g, ' ').trim();
const roleText = (role: string): string =>
  `${role
    .split(' or ')
    .map((r) => `\`${line(r)}\``)
    .join(' or ')} role holders (\`roles\` in \`.github/factory.json\`)`;

export type StatusFormat = 'markdown' | 'text';

// The status as GitHub markdown (the state comment) or as plain lines (the CLI). Deterministic, no trailing spaces.
export function renderStatus(view: StatusView, format: StatusFormat = 'markdown'): string {
  const md = format === 'markdown';
  const at = when(view.since);
  const links = view.links.filter((l) => LINK.test(l.url)).map((l) => ({ name: plain(l.name, 40) || 'link', url: l.url }));
  const head = md ? `**${line(view.title)}**${at ? ` · since ${at}` : ''}` : `${line(view.title)}${at ? ` (since ${at})` : ''}`;
  const parts = [head];
  const add = (label: string, value: string | null, bold: boolean) => {
    if (value) parts.push(bold && md ? `**${label}:** ${line(value)}` : `${label}: ${line(value)}`);
  };
  if (view.reason) parts.push(line(view.reason));
  add('Latest result', view.latestResult, true);
  add('Next', view.nextAction, true);
  add('Who can act', view.actorRole ? roleText(view.actorRole) : null, true);
  if (links.length > 0) parts.push(md ? `**Links:** ${links.map((l) => `[${l.name}](${l.url})`).join(' · ')}` : `Links: ${links.map((l) => `${l.name} ${l.url}`).join(', ')}`);
  return parts.join(md ? '\n\n' : '\n');
}
