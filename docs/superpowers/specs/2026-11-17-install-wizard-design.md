# Interactive installation wizard

## Intent

Let a maintainer install agent-factory from inside an existing project with one curl command, without manually
cloning agent-factory or assembling CLI flags. The user chose an interactive wizard and requested a factory graphic.

## Approaches

- A shell wrapper around `init` would remove the manual clone but retain the configuration flags.
- An interactive wizard detects defaults, collects missing settings and guides credential setup. The user selected
  this approach because it removes more manual steps.

## Experience

Proposed terminal opening (cyan factory, amber chimney smoke, plain text when color is disabled):

```text
       (  )   (   )
        )(     )(
       |  |   |  |
       |  |___|  |_______
       |   AGENT FACTORY |
       |  []  []  []  [] |
       |______|  |______|

  From issues to reviewed pull requests.

  1 / 5  Connect your repository
  Repository     acme/my-project
  Queue owner    octocat

  2 / 5  Configure your checks
  Install        npm ci
  Test           npm test
  Lint           npm run lint

  3 / 5  Review and install
  4 / 5  Connect Claude
  5 / 5  Your factory is ready for a dry run
```

Use numbered stages, concise success indicators and a final PR link. Prompts show editable defaults. Avoid mandatory
animation, screen clearing and extra UI dependencies. Respect `NO_COLOR` and terminal width.

## Flow

1. A root `install.sh` checks Git, Node 22.18+, `gh` and an interactive terminal. It downloads a temporary Git checkout
   of agent-factory and runs its TypeScript wizard while retaining the user's original project directory. The
   checked-out commit is the immutable workflow pin. Cleanup runs on success, error and interruption. Prompts use
   the terminal even when the script arrives through `curl | bash`.
2. Detect the target GitHub repository from the project's origin remote and the queue login from `gh`. Prompt for
   missing values and allow edits. If GitHub authentication is missing, offer to run `gh auth login`; existing CLI
   preflight remains responsible for checking permissions and repository policy.
3. Read project metadata without running project code. For npm projects, suggest commands only for scripts that
   exist, and suggest `npm ci` only with a lockfile. Other projects get editable command/toolchain prompts. Preserve
   existing remote factory configuration, including a pending installation PR, instead of asking users to replace it.
4. Show the target repository, configuration and proposed GitHub changes. On confirmation, reuse the existing `init`
   implementation to create missing settings, labels, signing key and installation PR. Preserve its rerun behavior.
5. If the Claude secret is absent, offer credential setup using `claude setup-token` and `gh secret set` with hidden
   input. The user can skip this and receive the exact remaining command. Do not overwrite an existing secret.
6. Show the installation PR URL and the remaining steps: merge, run a dry-run issue, then enable processing. Include
   commands that work after the temporary checkout is removed. Never report an unmerged installation as live.

## Scope and boundaries

Support macOS and Linux terminals. Missing prerequisites get actionable instructions; do not install system software
or modify shell profiles. Keep the existing scriptable CLI. New installations remain in dry-run mode. The wizard does
not merge PRs, queue work or turn on live processing automatically. It creates no factory source files in the target
project. No Terraform, server, runtime package dependency or published npm package is needed.

## Implementation choices

Use a small Bash bootstrap plus Node's built-in terminal/readline APIs. Reuse installer and doctor logic instead of
implementing another GitHub installer. Keep detection, prompts and GitHub operations separable for tests. The public
curl URL becomes usable after this change is merged; local testing must not depend on that URL already existing.

## Verification

Test detection and editable defaults, missing prerequisites, piped-script terminal handling, cancellation before writes,
existing installations, credential skipping and temporary-directory cleanup with isolated fixtures and fake commands.
Exercise the terminal flow locally without changing a real GitHub repository. Run typecheck, lint and the test suite.
