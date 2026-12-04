# Contributing

```bash
npm ci
npm run typecheck && npm run lint && npm test
```

- **No build step.** Node runs the TypeScript directly. Architecture is in [the design document](docs/design.md).
- **Run the CLI from a clone** with `node --no-warnings cli/factory.ts <command>`; its HEAD must exist on GitHub.
- **Run the wizard against a local project.** This performs real GitHub setup once you confirm the summary:

  ```bash
  node --no-warnings cli/wizard-main.ts --project /path/to/your-project
  ```

- **Releases are automatic.** `.github/workflows/release.yml` publishes each commit on `main` that passes CI, tagged
  `v<release.json version>-<short sha>`. `npm run package-release` builds the archive locally and publishes nothing. See the
  [runbook](docs/runbook.md#publishing-a-release-maintainers).
- **The `curl` URL serves `install.sh` from `main`**, so an installer change must be merged before it is available.
- **This repo runs its own factory**, pinned to a commit of `main`: a factory PR never changes the factory that is running
  it, and `upgrade` moves the pin. Queue only issues you wrote, and lock each one first (`gh issue lock N`), because the
  planner reads the whole thread. See the
  [runbook](docs/runbook.md#running-the-factory-on-agent-factory-itself-maintainers).
- **The landing page** is `site/index.html`, drawn on a canvas by the ES modules in `site/ink/`. `npm run site` serves it
  locally, and `.github/workflows/pages.yml` deploys it on a push to `main` that changes `site/`.
