// Readiness (spec section 4): what the CLI may tell a person about whether the factory is ready to be activated. It is derived
// from remote facts and from setup evidence that has already been through provenance checks (cli/verify-setup.ts), never from
// a flag an installer left behind, and it is conservative: anything missing, stale, expired or unprovable is a request for a
// fresh verification, never a claim.
//
// It gates the CLI's activation guidance and nothing else. The router, the stage workflows and the guards never read it, so
// an established installation keeps working when its onboarding evidence expires or the default branch moves on (roadmap
// decision 6). Nothing here writes anything, and nothing it says enables live mode: that is a separate, explicit act.

import { AI_SECRET } from '../router/config.ts';
import type { SetupBinding, SetupReport } from '../router/setup-verification.ts';
import { setAiSecret } from './repo.ts';

export type Readiness =
  | 'installation-pending'
  | 'configuration-invalid'
  | 'credentials-missing'
  | 'verification-required'
  | 'verification-partial'
  | 'verification-failed'
  | 'ready-dry-run'
  | 'ready-active'
  | 'paused';

export type ReadinessInput = {
  // The installation PR is open, or the config or callers are not on the default branch yet.
  installationPending: boolean;
  // Why the default branch's factory.json is not usable, one line each.
  configErrors: string[];
  credentialPresent: boolean;
  paused: boolean;
  dryRun: boolean;
  // The binding the CLI computes itself from the repository as it is now. It is never read from a report.
  binding: SetupBinding;
  // A report that has already been through provenance validation (the run, its workflow, its actor, its attempt, its nonce),
  // from the newest setup run. null: there is none.
  report: SetupReport | null;
  // When the run finished (the run's own metadata) and when it began; the report's attempt, not any time the report states.
  reportCompletedAt: string | null;
  // When the run began. With it, a credential that last changed before then is known to be the one the probe used. Absent or
  // unreadable: the credential cannot be compared with the run, and the evidence is partial.
  reportStartedAt?: string | null | undefined;
  // Whether Actions still retains the report's artifact.
  artifactAvailable: boolean;
  now: Date;
};

// A conservative default: setup evidence is good for a day. Actions may keep an artifact longer, but a default branch,
// a credential or a model can change under a report much sooner than it expires.
export const EVIDENCE_MAX_AGE_MS = 24 * 60 * 60_000;
// The CLI's clock and GitHub's differ a little; a completion this far ahead of now is still plausible.
const FUTURE_SLACK_MS = 60_000;

const ms = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

const sameModels = (a: readonly string[], b: readonly string[]): boolean => {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((m, i) => m === y[i]);
};

// Whether a report is evidence about the repository as it is now: every part of the binding the CLI can compute equals the
// report's. The credential's timestamp is judged apart (credential below), because the workflow cannot observe it.
function bindsToNow(now: SetupBinding, then: SetupBinding): boolean {
  return then.repo === now.repo && then.sourceSha === now.sourceSha && then.factorySha === now.factorySha && then.configDigest === now.configDigest && then.environmentDigest === now.environmentDigest && sameModels(now.models, then.models);
}

type Credential = 'same' | 'changed' | 'unknown';

// Whether the credential the probe used is the one the repository has now. The workflow's token cannot read a secret's
// metadata, so the report's own timestamp is null in practice and the CLI supplies what it knows from its own credential:
//   both known: they must be equal (a null is never equal to a timestamp, and no epoch is ever invented);
//   report unknown, the CLI knows when the secret last changed, and when the run began: a change before the run began is
//     the credential the probe read, a change after it is not. That is a comparison of two times, not of a null with a value;
//   anything else cannot be compared, and is partial evidence.
function credential(now: SetupBinding, report: SetupReport, startedAt: string | null | undefined): Credential {
  const current = ms(now.credentialUpdatedAt);
  const seen = ms(report.binding.credentialUpdatedAt);
  if (current === null) return 'unknown';
  if (seen !== null) return seen === current ? 'same' : 'changed';
  const started = ms(startedAt);
  if (started === null) return 'unknown';
  return current <= started ? 'same' : 'changed';
}

// Blockers first, in the order a person can fix them; then the evidence. A paused factory comes before its evidence: setup
// verification is refused while paused, so there is nothing to ask for until it resumes.
export function evaluateReadiness(i: ReadinessInput): Readiness {
  if (i.installationPending) return 'installation-pending';
  // An empty digest is how a missing or invalid configuration is bound; it can never be ready, whatever a report says.
  if (i.configErrors.length > 0 || i.binding.configDigest === '' || i.binding.environmentDigest === '') return 'configuration-invalid';
  if (i.paused) return 'paused';
  if (!i.credentialPresent) return 'credentials-missing';

  const r = i.report;
  if (r === null || !i.artifactAvailable) return 'verification-required';
  const completed = ms(i.reportCompletedAt);
  if (completed === null) return 'verification-required';
  const age = i.now.getTime() - completed;
  if (age > EVIDENCE_MAX_AGE_MS || age < -FUTURE_SLACK_MS) return 'verification-required';
  // Any change to what was verified makes the report evidence of something else, whatever it found.
  if (!bindsToNow(i.binding, r.binding)) return 'verification-required';
  const used = r.models === 'passed' ? credential(i.binding, r, i.reportStartedAt) : 'unknown';
  if (used === 'changed') return 'verification-required';

  if (r.environment === 'failed' || r.models === 'failed' || r.artifact === 'failed') return 'verification-failed';
  // A failure beside axes that passed or were skipped (an unauthorized probe) leaves the evidence incomplete, never complete.
  if (r.models !== 'passed' || r.failures.length > 0 || used === 'unknown') return 'verification-partial';
  return i.dryRun ? 'ready-dry-run' : 'ready-active';
}

export type AdviceContext = { repo: string; dryRun: boolean; command?: string; secret?: string };

const ACTIVATE = (repo: string) => `gh variable set FACTORY_DRY_RUN --body 0 --repo ${repo}`;
const DRY = (repo: string) => `gh variable set FACTORY_DRY_RUN --body 1 --repo ${repo}`;

// What the state means and what to do next, as lines. Only a verified dry run offers activation; and even then it is a
// command for the person to run, never something the CLI runs.
export function adviceFor(r: Readiness, c: AdviceContext): string[] {
  const cli = c.command ?? 'factory';
  const verify = `${cli} verify-setup --repo ${c.repo}`;
  switch (r) {
    case 'installation-pending':
      return ['The installation is not in place: merge the proposed callers and configuration (or run init, or upgrade for an older install), then run doctor.'];
    case 'configuration-invalid':
      return ['The default branch\'s .github/factory.json is missing or invalid: fix what doctor reports, merge it, then verify setup.'];
    case 'credentials-missing':
      return [`The AI credential is not configured. Set it yourself: ${setAiSecret(c.secret ?? AI_SECRET, c.repo)}.`];
    case 'verification-required':
      return [`Setup has not been verified for this commit, configuration, models and credential (or the evidence has expired): run \`${verify}\`. Ordinary issue handling is unaffected.`];
    case 'verification-partial':
      return [`Setup is only partly verified (the environment passed but the models were not, or the credential could not be compared): run \`${verify} --allow-model-usage\` as a configured queue user to complete it. The model probe uses Claude subscription usage.`];
    case 'verification-failed':
      return [`Setup verification failed: fix the failed step named above, merge the fix, and run \`${verify}\` again.`];
    case 'ready-dry-run':
      return [`Setup is verified and the factory is in dry run. When you are satisfied, activate it yourself: \`${ACTIVATE(c.repo)}\`. Verification never does this.`];
    case 'ready-active':
      return ['Setup is verified and the factory is live: queue an issue.'];
    case 'paused': {
      if (c.dryRun) return [`The factory is paused, and a paused factory refuses setup verification. Resume it (\`${cli} resume --repo ${c.repo}\`; it continues in dry run), then run \`${verify}\`; activate separately once verified.`];
      // The upgrade ordering (roadmap decision 4): the pause stays until the repository is checked, dry run is set as an
      // explicit step, and the factory resumes into dry run to be verified. The old live setting is not brought back.
      return [
        'The factory is paused and FACTORY_DRY_RUN is 0 (live): resuming now would let queued work run for real before setup is verified.',
        `Keep the pause until the installation is merged and checked, then in this order: 1. set dry run (\`${DRY(c.repo)}\`); 2. \`${cli} resume --repo ${c.repo}\` (into dry run); 3. \`${verify}\`; 4. activate separately, when satisfied.`,
        'The old live setting is not restored automatically.',
      ];
    }
  }
}
