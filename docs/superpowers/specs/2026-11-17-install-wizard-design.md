# Interactive installation wizard

## Intent

Let a maintainer install agent-factory from inside an existing project with one curl command, without manually
cloning agent-factory or assembling CLI flags. The user chose an interactive wizard and requested a factory graphic.

## Approaches

- A shell wrapper around `init` would remove the manual clone but retain the configuration flags.
- An interactive wizard detects defaults, collects missing settings and guides credential setup. The user selected
  this approach because it removes more manual steps.

## Experience

The revised direction takes inspiration from [PostHog](https://posthog.com/): developer-focused, playful and willing
to have a little personality. The factory is the centerpiece: warm orange machinery, amber smoke and windows,
cyan issue crates, and green completed PRs. There is no mascot. Let the user's terminal supply the background,
including on light themes. Stage headings use a compact colored number.

```text
          .  o                 .
           o                 o
          ║ ║               ║ ║
          ║ ║    /\    /\    ║ ║
      ┌───╨─╨───/  \__/  \───╨─╨───┐
      │       A G E N T  F A C T O R Y │
      │  ▪ ▪ ▪      ┌─────┐     ▪ ▪ ▪ │
      └─────────────┤ PRs ├───────────┘
       ═══[ issue ]═╧═════╧═[ PR ]═══▶

      Let's put your backlog to work.

      REPO ━━━ CHECKS ─── INSTALL ─── CLAUDE ─── READY

      01 / CONNECT YOUR REPOSITORY
      Every factory needs a floor.

      Repository  › acme/my-project
      Queue owner › octocat

      Enter to keep · type to edit · Ctrl+C to leave
```

### Color palette

| Element | True color | ANSI fallback |
|---|---|---|
| Factory, active stage | Orange `#FF914D` | Bright yellow |
| Smoke, lit windows | Amber `#F3C969` | Yellow |
| Repository values, issue crate | Cyan `#72D6E5` | Cyan |
| Completed stages, PR crate | Green `#A6D88A` | Green |
| Main text | Terminal foreground | Default |
| Secondary text, future stages | Muted terminal foreground | Default/dim |

Use true color when supported, standard ANSI colors otherwise. Preserve readability without assuming a dark terminal.
The dark-background mockup is a preview, not a forced terminal background.

### Visual behavior

- A compact industrial wordmark, sawtooth factory roof and conveyor carrying an issue toward a PR. The graphic
  establishes what the product does instead of serving as unrelated decoration.
- Orange highlights the current stage, completed stages use a green check mark and future stages stay muted. Status is
  always conveyed in words or symbols as well as color.
- During actual network work, a small conveyor/spinner animates beside the action being performed. It stops before
  prompts and never creates an artificial delay or clears the user's terminal history.
- Under 64 columns, use a stacked title and compact factory instead of squeezing the full scene. Provide ASCII
  fallbacks for non-Unicode terminals. Honor `NO_COLOR`, `TERM=dumb` and non-interactive output; plain output has no
  animation or cursor controls. No new UI dependencies.

### Voice

Keep headings and prompts literal; personality belongs in short asides. Use it sparingly, not after every answer.

- Welcome: “Let's put your backlog to work.”
- Checks: “Quality control. Even robots need it.”
- Before writes: “Here's what we're installing.” Follow with the actual repository, settings and file changes.
- Claude setup: “Meet the crew.” Follow with a clear explanation of the credential being requested.
- Installation PR opened: “Factory assembled. You're holding the keys.” Follow immediately with the precise
  status: “Installation PR open · dry run configured · merge required.”
- Cancellation: “Clocking out. See you next shift.” State whether any setup changes have already happened.
- Errors: a plain explanation and next action. No jokes about missing permissions, credentials or failed writes.

Do not describe the factory as running until it is actually live. A successful installer finishes with the PR link
and a short remaining-work checklist, not a fake production-complete celebration.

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
