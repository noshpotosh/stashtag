# Agent guidelines

Stashtag is a VS Code extension written in strict TypeScript, compiled to CommonJS in `dist/`. Keep code simple, semantic, and easy to review.

## Architecture and safety

- `src/extension.ts` and `src/container.ts` construct dependencies and own application activation and disposal.
- Core imports only core contracts and plain data. Adapters own Git, filesystem, storage, and editor integration; they never depend on presentation. Presentation owns commands, prompts, and trees.
- Inject dependencies explicitly. Use fakes for workflow tests and disposable real Git repositories for integration tests.
- Whatever creates a resource owns its disposal. Disposal must be idempotent; asynchronous completion must not revive disposed resources.
- Preserve repository/SHA identities across prompts. Recheck dirty files and fingerprints inside mutation queues. Preserve worktree serialization, recovery journals, and staged/untracked separation.
- Public command IDs, settings, view IDs, document schemes, extension identity, and persisted metadata are compatibility contracts.
- No runtime npm dependencies. Use Node built-ins and the VS Code API.

## Branch workflow

- Create feature branches from the latest `develop` and raise PRs into `develop`. Commit to `main` and `develop` only through PRs.
- Merge once all CI checks pass and review conversations are resolved, keeping branch protection and checks enabled.
- Squash-merge feature PRs into `develop`. Release with a `develop` → `main` PR and squash merge; `main` holds released versions.
- After a release, create a temporary sync branch from the latest `develop`, merge `origin/main` into it, and raise a PR into `develop`. Merge that sync PR with a merge commit, preserving ancestry; do not squash or rebase the sync. Complete this before starting the next feature batch.
- Keep `main`, `develop`, and recovery stashes. Delete temporary branches only after verifying their work is included in a merged PR and they have no later unmerged commits.

## Code conventions

- Use two spaces, single quotes, and semicolons. Separate logical chunks with blank lines; expand multi-statement blocks.
- Keep imports and initialization first, public functions next, then helpers approximately in call order. Preserve initialization dependencies.
- Document core functions and resource-owning factories concisely, especially side effects and lifecycle behavior. TypeScript supplies types; do not duplicate them in JSDoc.
- Name behavioral limits in the module that owns them. Shared command/view/context IDs and document schemes live in presentation constants; inject schemes into adapters when needed.

## Validation and delivery

- `npm run check` must pass. Changes to activation, commands, or editor integration also require `npm run test:host`.
- Build with `npm run package`, inspect with `npm run package:verify`, and test that artifact with `npm run test:package`.
- `package.json` is the only version source. Packages and checksums belong in `artifacts/`; compiled runtime files belong in `dist/`.
- Add runtime files to the explicit inventory in `scripts/verify-package.js`. Update packaging exclusions and verification together.
- Preserve historical VSIX files. Do not publish or configure hosting as part of local packaging work.
- README is user-facing. Keep developer instructions in `docs/DEVELOPMENT.md` and dated validation evidence in `docs/RELEASE.md`.
