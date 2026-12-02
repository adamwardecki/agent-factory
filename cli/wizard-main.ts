import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CALLERS } from '../scripts/render-callers.ts';
import { realControlEnv } from './control.ts';
import { isEntryPoint } from './entry.ts';
import { repoFromRemote } from './host.ts';
import { runWizard } from './wizard.ts';
import { defaultsForRepository } from './wizard-project.ts';
import { Cancelled, clean, terminalUI } from './wizard-ui.ts';

// Returns the exit code: see runWizard. A cancelled setup throws `Cancelled`.
export async function wizardMain(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { repo: { type: 'string' }, project: { type: 'string' }, ref: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: node cli/wizard-main.ts [--project <directory>] [--repo <owner/name>] [--ref <published commit>]');
    return 0;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('The wizard needs an interactive terminal. Use install.sh, or run cli/factory.ts init --plan, then init --yes, with explicit flags.');
  const ui = terminalUI();
  const inherited = (file: string, args: string[]) => {
    const r = spawnSync(file, args, { stdio: 'inherit' });
    if (r.error) throw new Error(`Cannot start ${file}. Install it and try again.`);
    if (r.signal === 'SIGINT' || r.status === 130) throw new Cancelled();
    return r.status === 0;
  };
  if (spawnSync('gh', ['auth', 'status', '--hostname', 'github.com'], { stdio: 'ignore' }).status !== 0) {
    ui.line('Sign in to GitHub to configure your repository.');
    if (!(await ui.confirm('Run gh auth login now?'))) return 0;
    if (!inherited('gh', ['auth', 'login', '--hostname', 'github.com', '--scopes', 'repo,workflow'])) throw new Error('GitHub login did not finish. Run gh auth login and try again.');
  }
  const read = (file: string, args: string[]) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let project = values.project ?? process.cwd();
  try { project = read('git', ['-C', project, 'rev-parse', '--show-toplevel']); } catch { /* Directory without Git: ask for the repository. */ }
  let localRepo = '';
  try { localRepo = repoFromRemote(read('git', ['-C', project, 'remote', 'get-url', 'origin'])); } catch { /* Ask instead. */ }
  const repo = values.repo ?? localRepo;
  const factoryDir = fileURLToPath(new URL('..', import.meta.url));
  const git = (...args: string[]) => read('git', ['-C', factoryDir, ...args]);
  const factoryRef = git('rev-parse', '--verify', `${values.ref ?? 'HEAD'}^{commit}`);
  const templates = Object.fromEntries(CALLERS.map((name) => [name, `${git('show', `${factoryRef}:templates/${name}`)}\n`]));
  return runWizard({
    repo,
    login: read('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login']),
    factoryRepo: repoFromRemote(git('remote', 'get-url', 'origin')),
    factoryRef, templates,
    control: realControlEnv(),
    defaults: (target) => defaultsForRepository(project, localRepo, target, (question) => ui.confirm(question)),
    async credentials(target) {
      if (!(await ui.confirm('Set the Claude token now?'))) return false;
      if (await ui.confirm('Generate a token with claude setup-token first?')) {
        if (!inherited('claude', ['setup-token'])) { ui.line('Token generation did not finish. You can complete this later.'); return false; }
      }
      ui.line('Paste the token into the hidden GitHub CLI prompt. It will be stored as CLAUDE_CODE_OAUTH_TOKEN.');
      return inherited('gh', ['secret', 'set', 'CLAUDE_CODE_OAUTH_TOKEN', '--repo', target]);
    },
  }, ui);
}

if (isEntryPoint(import.meta.url)) {
  wizardMain(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err: unknown) => {
    console.error(clean(err instanceof Error ? err.message : String(err)));
    process.exitCode = err instanceof Cancelled ? 130 : 1;
  });
}
