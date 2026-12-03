// Renders templates/*.yml for a target repo. The templates use Terraform's templatefile() syntax, so the optional
// Terraform module can render the same files later: ${var} is a variable, and $${ is a literal ${ (GitHub's own
// expressions). Nothing else is supported.
// Usage: node --no-warnings scripts/render-callers.ts <owner/repo of agent-factory> <factory_ref sha> <cron> <out dir>

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryPoint } from '../cli/entry.ts';

// The control caller (signed pause and resume records) is installed with the others: init, upgrade, the wizard and
// doctor write and check every entry, and the guards refuse to write while any is missing or pinned elsewhere. The
// router caller stays first: `upgrade` reads the pin from CALLERS[0].
export const CONTROL_CALLER = 'factory-control.yml';
// The setup verification caller (`factory verify-setup`) is installed with the others. Unlike the control caller it is not
// required for work to run: an established install without it keeps dispatching, and doctor and `upgrade` ask for it. One
// that is installed must pin the same commit as the rest (router/control.ts checkPins).
export const SETUP_CALLER = 'factory-setup.yml';
export const CALLERS = ['factory-router.yml', 'factory-stage.yml', CONTROL_CALLER, SETUP_CALLER] as const;

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\$\$\{|\$\{(\w+)\}/g, (m, name: string | undefined) => {
    if (m === '$${') return '${';
    const v = vars[name ?? ''];
    if (v === undefined) throw new Error(`unknown variable ${name}`);
    return v;
  });
}

export function callerVars(factoryRepo: string, factoryRef: string, sweepCron: string): Record<string, string> {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(factoryRepo)) throw new Error(`not an owner/repo: ${factoryRepo}`);
  // A full SHA, never a tag or branch: a moved ref must not change what runs.
  if (!/^[0-9a-f]{40}$/.test(factoryRef)) throw new Error('factory_ref must be a 40-character commit SHA');
  if (!/^[0-9*/,-]+( [0-9*/,-]+){4}$/.test(sweepCron)) throw new Error(`not a cron expression: ${sweepCron}`);
  return { factory_repo: factoryRepo, factory_ref: factoryRef, sweep_cron: sweepCron };
}

if (isEntryPoint(import.meta.url)) {
  const [repo, ref, cron, outDir] = process.argv.slice(2);
  if (!repo || !ref || !cron || !outDir) throw new Error('usage: render-callers.ts <owner/repo of agent-factory> <factory_ref sha> <cron> <out dir>');
  const vars = callerVars(repo, ref, cron);
  mkdirSync(outDir, { recursive: true });
  for (const f of CALLERS) writeFileSync(join(outDir, f), render(readFileSync(new URL(`../templates/${f}`, import.meta.url), 'utf8'), vars));
}
