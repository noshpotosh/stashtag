# Development

Use Node.js 22.14+ and Git 2.32+. Install dependencies with `npm ci`.

The Marketplace ID is `Noshpotosh.stashtag`. Keep the existing `gitStashes.*` command, view and setting IDs, document schemes, and `git-stashes` metadata and recovery paths compatible with earlier local builds. Those names identify saved state and integration points.

## Architecture

Strict TypeScript in `src/` compiles to CommonJS in `dist/`. Core owns models, ports, state, and workflows. Adapters own Git/filesystem operations, repository metadata, and editor compatibility. Presentation owns trees, prompts, and commands. The extension entry point and application container compose dependencies.

Keep captured repository/SHA identities across prompts and write guards inside mutation queues. Metadata locking and recovery journals protect different concerns from refresh scheduling; do not combine them. Resource owners provide idempotent disposal. See `AGENTS.md` in the source checkout for coding conventions.

## Readable TypeScript

The editor and `npm run lint` surface readability warnings in `src/`. Lint requires a JSDoc summary and a described `@param` for every argument of a top-level exported function, including destructured fields. Use a described `@returns` for returned values and explain when an async function’s promise resolves. TypeScript supplies the types. For a resource-owning factory, say what it owns and when it releases it.

Type-aware lint checks detect floating promises, including VS Code `Thenable` results, and promises used where synchronous values or callbacks are expected. Await prompts whose answers control a Git operation. Use explicit `void` when intentionally ignoring a notification result so the command can finish while the notification is visible. `void` does not handle rejection. The compiler also checks for switch case fallthrough.

- Name a value for what it contains. In `showFileDiff`, use `absoluteFilePath` for `path.join(selected.repoRoot, selected.filePath)`. Keep familiar terms such as `sha`, `uri`, and `repoRoot`.
- Give a predicate a name that reads naturally after `if`. For the file restore prompt, `const confirmedRestore = choice === 'Apply File';` makes `if (!confirmedRestore)` read as a reason to return. Use the same approach to name a meaningful part of a long condition. If a function exceeds the complexity limit, look for a full step with a name such as `resolveSelectedStash`.
- Arrange workflows as actions. Follow `restoreStashFile` in `src/presentation/commands/files.ts`. Resolve the selected file, prepare the restore, ask for confirmation, then apply the prepared restore. Keep the captured selection across the prompt.
- Put static imports first, followed by module initialization, exported functions, and private helpers in roughly the order callers use them. Preserve initializer dependencies. Write one statement per line and use `COMMANDS` and `VIEWS` from `src/presentation/constants.ts` for shared IDs.

## Checks

```sh
npm run check
npm run test:host
VSCODE_VERSION=1.90.0 npm run test:host
npm run package
npm run package:verify
npm run test:package
VSCODE_VERSION=1.90.0 npm run test:package
```

`check` runs lint, strict type checking, compilation, and Node tests. Workflow tests use fakes; integration tests create disposable Git repositories. Host tests exercise actual trees, documents, merge editors, commands, and application lifecycles.

`VSCODE_VERSION` defaults to stable. `VSCODE_EXECUTABLE` selects an installed editor executable without downloading one. Set environment variables using the syntax appropriate for your shell. Host tests use disposable workspaces, profiles, and extension directories; they do not install into your normal editor profile.

### Release safety checks

Use disposable repositories to check the base commit, second parent (saved index), final tree and optional third parent (untracked data) independently. A staged-only file can have no base-to-final difference. Single-file operations use the selected saved version and never stage changes. Whole-stash operations in `src/adapters/git/restore.ts` run under the shared mutation lock. They use a temporary index when local staged work must be preserved.

Verify the same VSIX and checksum against a matching source snapshot on each platform. Set `STASHTAG_VSIX` to the absolute path of that archive when using a separate artifact directory. Run the source and installed host suites at both editor versions. Record the full matrix and manual evidence in `docs/RELEASE.md`. A missing check blocks sign-off.

### Choosing useful tests

Keep tests that protect a documented requirement, an observable failure mode, or a boundary case. Assert the result a caller relies on: saved bytes, stash identities, index preservation, visible errors, command dispatch, or resource cleanup. Avoid asserting private helper structure or repeating an assertion already implied by a stronger behavioral check.

| Suite | Responsibility |
| --- | --- |
| `commands.test.js` | Prompt cancellation, trust, captured selections, dirty-file guards, and repository selection |
| `state.test.js` | Refresh races, cache identity/retry, disposal, and tag boundaries |
| `lifecycle.test.js` | Watcher races and command registration/dispatch cleanup |
| `git.test.js` | Real Git snapshot restoration, identity checks, unsafe paths, and mutation serialization |
| `enhancements.test.js` | Merge/transfer semantics, staged/untracked separation, metadata concurrency, and recovery |
| `lint.test.js` | JSDoc enforcement, type-aware promise rules, and architecture import boundaries using the repository’s ESLint configuration |
| `packaging.test.js` | Package identity, allowed contents, byte equality, and actionable failures |
| `host/index.js` | Actual VS Code activation, tree navigation, document/diff/merge editors, and installed-artifact integration |

Similar assertions at different boundaries can be useful: a fake workflow test proves prompt-time identity capture, while a real Git test proves a queued mutation rechecks disk state. Preserve those distinctions. Prefer explicit promise gates for asynchronous unit tests; use bounded waits only where real editor or process integration requires them. Register fixture cleanup before assertions so failures do not leak resources. A test of a command's revision selection should invoke that command, not supply the correct revision directly to a lower-level adapter.

F5 launches the development extension. `npm run watch` rebuilds source changes.

## Verified local packages

`package.json` supplies the package name and version. `npm run package` runs checks, then VSCE's prepublish hook cleans and compiles `dist/`. The default channel is stable. Set `STASHTAG_CHANNEL=pre-release` consistently for the build, verification and installed tests to target the preview channel. Use distinct versions for published channels. A staged VSIX and checksum are verified before promotion to `artifacts/`. Rebuilding the same version archives the previous pair in `artifacts/history/`.

`package:verify` checks the exact archive against an explicit allowed-file inventory, local compiled bytes, manifest identity, entry point, and selected release channel. It requires a matching SHA-256 sidecar, including for overrides. Add runtime modules to `RUNTIME_FILES` in `scripts/verify-package.js`; update `.vscodeignore` alongside packaging changes. Source maps, TypeScript sources, tests, dependencies, and old artifacts must not ship.

`test:package` verifies and installs the selected archive before running host tests. `STASHTAG_VSIX` can override its path (also supported by `test:host`); an override must match this checkout's manifest and compiled files. It fails on missing or inconsistent artifacts. Package tests do not rebuild, so they exercise the reviewed artifact. `package:check` remains an alias for archive verification.

## GitHub Actions

Pull requests and pushes to `main` or `develop` run CI on Linux, macOS and Windows. Each job uses Node 24, runs `npm ci` and `npm run package`, then installs and tests its own verified VSIX on VS Code 1.90.0 or stable. The six builds check compatibility. Release acceptance still uses one reviewed archive. Run `npm run test:coverage` locally for coverage.

## Marketplace releases

Before the first release, confirm access to publisher `Noshpotosh` and configure Marketplace trusted publishing for `Noshpotosh.stashtag` with repository `noshpotosh/stashtag`, workflow `publish.yml` and environment `publish`. Restrict that GitHub environment to the `main` branch. Keep `VSCE_PAT` unset.

1. Review [release evidence](RELEASE.md) and complete outstanding acceptance checks. Use a fresh version in `package.json` for every published release.
2. From the reviewed `main` commit, set `STASHTAG_CHANNEL=pre-release` or `stable` in your shell for all steps. Run `npm run package`, `npm run package:verify` and `npm run test:package`. Retain the SHA-256 from this review.
3. Attach that exact VSIX from `artifacts/` to a published GitHub Release tagged `v<package.json version>` at the reviewed commit. The read-only workflow needs a published release. Keep the generated filename.
4. In **Actions → Publish Marketplace → Run workflow**, select `main`, supply the reviewed lowercase SHA-256 and choose the matching channel. The default is pre-release.
5. The workflow downloads the VSIX, checks its digest, compiles and tests the checkout, compares the package with the local build, and tests it on VS Code 1.90.0. It rechecks the digest before passing the same file to VSCE with OIDC. A mismatch stops publication. Check the listing, version, channel and screenshots after publication.

Pushes, merges and tags never publish the extension or create a GitHub Release.
