# Release validation

## Current candidate workflow

The current extension ID is `Noshpotosh.stashtag`. Older validation records refer to the previous local publisher and package name. Use the [current publishing instructions](DEVELOPMENT.md#marketplace-releases) for new builds.

The manifest supplies the version. Run `npm run package` for the stable channel, `npm run package:verify` to inspect the exact archive and checksum, and `npm run test:package` to install it in a disposable profile. See [development instructions](DEVELOPMENT.md) for channel selection and host tests. CI builds and tests a package per platform and editor version. For release sign-off, verify the same reviewed archive on each target. Marketplace publication requires a separate manual dispatch from main.

### 1.0.0 local candidate — December 29, 2026

**Hold release sign-off.** Four of six required desktop combinations passed. Both Windows runs, Remote SSH with this build and spoken screen-reader output remain pending. This local build uses the stable package format. No publication or hosting changes were made.

[Candidate VSIX](../artifacts/git-stashes-1.0.0.vsix) · [Checksum](../artifacts/git-stashes-1.0.0.vsix.sha256)

The archive contains 47 entries. Every installed run verified SHA-256 `e3ef1eb9fd2a9916b742769443870b2376a0d3e492ebe7a7a3c6ec29651980d1`. Preserve this archive and checksum. If the archive changes, repeat the acceptance checks.

| Host | Git | VS Code | Source host | Installed candidate |
| --- | --- | --- | --- | --- |
| macOS 27.0.1 arm64 | 2.54.0 | 1.90.0 | Passed | Passed |
| macOS 27.0.1 arm64 | 2.54.0 | 1.151.1 | Passed | Passed |
| Debian 12 arm64 in Docker with Xvfb | 2.32.0 | 1.90.0 | Passed | Passed |
| Debian 12 arm64 in Docker with Xvfb | 2.39.5 | 1.151.1 | Passed | Passed |
| Windows | Pending | 1.90.0 | Pending | Pending |
| Windows | Pending | Stable | Pending | Pending |

- **Build and checks.** A clean `npm ci` in a separate macOS directory followed by `npm run check` passed on Node 24.21.0. The workspace build ran `npm run package` and `npm run package:verify`. Lint, strict type checks and 129 Node tests passed. Linux used Node 22.23.5 and the locked dependencies. Both Linux Git versions passed the checks. Each completed matrix row ran `npm run test:host` and `npm run test:package` with disposable profiles. These were local runs. Hosted CI was not run.
- **Safety.** Real repositories covered index-only changes, partially staged files, unrelated staging with newer working edits, unresolved conflicts, branch renames, queued edits, staged deletions with untracked replacements and failed destination verification. A simulated successful Git call that skipped staging left the stash intact. Command tests used fake editors for failed saves, cancellation, changes during a wait and Retry.
- **Upgrade.** Installed the verified 0.4.0 VSIX, created a stash, assigned two ordered tags and renamed the stash in a disposable repository. Upgraded the same stable macOS CLI profile to 1.0.0. The installed adapters retained the replacement SHA, tag order, both assignments and recovery history. Recovery restored the original SHA. This was a CLI and adapter check.
- **Keyboard and linked worktrees.** In a separate offline Linux desktop, the installed stable editor ran with screen-reader support enabled. Simulated keyboard input focused Stashes, expanded a mixed file and opened the [final version](validation/2026-12-29/final.jpg). Shift+F10 and arrow keys opened the [Staged Version submenu](validation/2026-12-29/submenu.jpg) and [staged preview](validation/2026-12-29/staged.jpg). A second window [applied the staged change](validation/2026-12-29/linkedapply.jpg) in a linked worktree. Git confirmed only that working file changed. Both indexes, the original checkout and the shared stash remained intact. Lock contention and explicit Retry passed in the host suite. Spoken output and a physical keyboard walkthrough remain unverified.
- **Editor warning.** On both desktop platforms VS Code 1.90.0 logged `TreeError [SCM Tree Repo] Data tree node not found` while reopening built-in Source Control after forced disposal. Both subsequent activations repopulated the tree and ran commands. The warning did not occur on stable.
- **Source identity.** This directory has no Git history. The source digest is `71d64b6ce4d983f9994efb7ee68e0f1399403f11ac6f80be480453babc996cf9`. Compute SHA-256 over the UTF-8 list of 65 files sorted by relative POSIX path, each line containing lowercase file SHA-256, two spaces, path and LF. Include files under `src`, `test`, `scripts`, `media`, `.github/workflows` except `.DS_Store`, plus `package.json`, `package-lock.json`, `tsconfig.json`, `.vscodeignore`, `eslint.config.js`, `README.md`, `CHANGELOG.md` and `LICENSE`.

#### Required before sign-off

1. On Windows, verify the same digest and run the complete automated checks with 1.90.0 and stable. Record Git and editor versions, case-only renames and both installed results.
2. Test the installed archive in a Remote SSH workspace with two repositories. Verify selection across reload, dirty editor handling, saved staging, cancellation and recovery. Check the secondary checkout stays untouched.
3. Verify physical keyboard navigation and spoken output for tree labels, mixed files, the staged submenu, blocked operations and Retry. Record the reader and editor versions.

### CRLF and large-file candidate 0.4.0 — December 29, 2026

- Lint, strict type checking, and all 110 Node tests passed on macOS 27.0.1 arm64 with Git 2.54.0 and Node 24.21.0. Regression tests cover disjoint edits under both `.gitattributes` and `core.autocrlf`, preservation of checkout line endings and the staged index, and an actionable error when restoring a listed 65 MiB file.
- The rebuilt stable VSIX contains 46 entries. Its verified SHA-256 is `fe0d109a459d51a6a69971220d8ad9c7a588d0251a1852d1636e9029f57b9e23`. [VSIX](../artifacts/git-stashes-0.4.0.vsix) · [Checksum](../artifacts/git-stashes-0.4.0.vsix.sha256)
- The source host suite passed on macOS with VS Code 1.151.1. The installed VSIX passed the same suite on 1.90.0 and 1.151.1. The 1.90.0 run reproduced the SCM tree warning during forced disposal and successfully repopulated the tree after reactivation.

### Stable candidate 0.4.0 — December 16, 2026

**Hold Marketplace publication.** The local checks below passed. Windows, hosted CI, remote acceptance on this version, spoken screen reader output and Marketplace access remain unverified. No publishing or hosting changes were made.

[Archived VSIX](../artifacts/history/previous-dkkxK5/git-stashes-0.4.0.vsix) · [Archived checksum](../artifacts/history/previous-dkkxK5/git-stashes-0.4.0.vsix.sha256) · [Previous checksum](../artifacts/git-stashes-0.3.4.vsix.sha256)

The candidate contains 46 entries and carries no pre-release flag. All installed runs verified SHA-256 `aa88bd3e55994ec02deaebf9bee72e16285b66cb97568b29e73f605633efc1e1`. The workspace has no Git history, so no source commit could be recorded.

| Host | Git | VS Code | Source host | Installed VSIX |
| --- | --- | --- | --- | --- |
| macOS 27.0.1 arm64 | 2.54.0 (Apple Git-157) | 1.90.0 | Passed | Passed |
| macOS 27.0.1 arm64 | 2.54.0 (Apple Git-157) | 1.151.0 | Passed | Passed |
| Debian 12 arm64, Docker and Xvfb | 2.32.0 | 1.90.0 | Passed | Passed |
| Debian 12 arm64, Docker and Xvfb | 2.39.5 | 1.151.0 | Passed | Passed |
| Windows | Pending | 1.90.0 and stable | Pending | Pending |

- **Build and dependencies.** Clean installation, lint, strict type checking, all 106 Node tests, packaging and verification passed on macOS with Node 24.21.0. Linux passed the 106 tests with Node 22.23.5 and Git 2.32.0. The final `npm audit --include=dev` returned zero vulnerabilities after updating cross-spawn to 7.1.2, scoped minimatch overrides to 11.0.13 and SonarJS semver to 7.8.6. npm still reports deprecations for ESLint 9 and a Secretlint preset. Source host runs preceded the final development dependency refresh. The four installed runs used the final archive.
- **Safety.** Independent adapters in linked worktrees exercised contention after selector verification. Tests cover dismissal, repeated Retry, disposal, stale selections, an external Git writer, dirty aliases, interrupted replacement, case-only restore and merge, and POSIX modes with umasks 022 and 077. External clients do not take the extension lock. Avoid concurrent external stash writes.
- **Editor.** Host tests exercised busy refusal and Retry, labels, previews, native merge and diff fallback, copy, move, cancellation and repeated activation. VS Code 1.90 logged `TreeError [SCM Tree Repo] Data tree node not found` on macOS and Linux when reopening Source Control after forced disposal. Both subsequent activations populated the tree and accepted commands. This warning did not fail the runs.
- **Visual review.** The installed Linux 1.90 extension displayed the tagged stash tree, focused selection, file statistics and diff in light, dark and both high contrast themes. The walkthrough used VS Code navigation commands. Physical keyboard and spoken accessibility checks remain open.
- **Upgrade and rollback.** The macOS stable CLI installed verified 0.3.4, upgraded to 0.4.0 and reinstalled 0.3.4 in an isolated profile. The installed version matched after each step. This checked installation only. Verify persisted user state during a manual upgrade before release.
- **Marketplace.** The public VSCE lookup found no listing for `nosh.git-stashes`. Confirm publisher rights, identity and version availability separately. No canonical support URL was available. Verify a public support route and check that both packaged screenshots render in the public listing before publication.

### Remaining acceptance checks

1. Run the hosted matrix against the reviewed source revision. Record the Windows editor and Git versions, case-only rename results and installed artifact hash. A fresh build requires its own acceptance evidence.
2. Test a remote checkout and two windows sharing a repository with the final candidate. Verify tag persistence across upgrade, keyboard navigation, screen reader output, cancellation, lock contention, stale selection and partial Pop recovery. Check that the index, untracked files and unrelated repository stay intact.
3. Review the Marketplace preview, support route and publisher account. Preserve this archive and checksum. Publication requires a separate decision.

### Rename race and compatibility candidate — November 18, 2026

- `npm run check` and `npm run package` passed lint, strict type checking, and all 93 Node tests. The new regressions exercise external stash pushes and removals, duplicate stash SHAs, recovery journal outcomes, maintenance retries across linked worktrees, exact-path merge preparation, tree preservation, file/directory collisions, binary size batching, and Git version detection.
- `npm run package:verify` verified the 46-entry pre-release VSIX at SHA-256 `f3f8d9ef2d558863b00d546c8113c16d62df9c345eeafc6e109d9a3d5e415400`. The previous VSIX and its verified checksum were preserved at SHA-256 `900eef254357b945279039c6b98b7d22c47301d243a0bfb2141afa05d6d267c6`. [Candidate checksum](../artifacts/git-stashes-0.3.4.vsix.sha256) · [Previous candidate](../artifacts/history/pre-rename-race-2026-11-18/)

| Host | Git | VS Code | Source host | Installed candidate |
| --- | --- | --- | --- | --- |
| macOS 27.0.1 arm64 | 2.54.0 (Apple Git-157) | 1.90.0 | Passed | Passed |
| macOS 27.0.1 arm64 | 2.54.0 (Apple Git-157) | Stable 1.146.0 | Passed | Passed |
| Debian 12 arm64, Docker and Xvfb | 2.39.5 | 1.90.0 | | Passed |
| Debian 12 arm64, Docker and Xvfb | 2.39.5 | Stable 1.147.0 | | Passed |

- The Debian container also passed `npm run check` and verified the same VSIX SHA-256. VS Code 1.90.0 on both platforms repopulated the Stashes tree and accepted expansion and collapse commands after reactivation. The previous missing-Stashes-view warning did not appear in these runs. During the explicit disposal test, reopening built-in Source Control emitted a non-fatal `TreeError [SCM Tree Repo] Data tree node not found` on 1.90.0.
- Remote SSH passed from VS Code Stable 1.146.0 on macOS to Debian 12 arm64 with Git 2.39.5 and Remote SSH 0.128.0. The Linux server installed the verified VSIX. In a two-repository workspace, the picker selected the primary repository, and the selection persisted across reload. The saved-file preview opened from the tree. Create saved and cleared the working edit, Apply restored the bytes and kept the stash, and Pop restored the bytes and removed the selected stash. File restore cancellation preserved the working bytes, and confirmation restored the saved bytes while preserving the staged index and remaining stash. Git on the remote host confirmed the stash list and file contents, including the untouched secondary repository.
- Keyboard expansion and activation opened the saved-file preview. With screen-reader-optimized mode enabled in the Remote SSH workbench, keyboard navigation moved from a tag to an untagged stash. The accessibility tree exposed the tag count, stash name and branch, and file name and statistics in light, dark, dark high contrast, and light high contrast. The UI showed creation progress and confirmed file-restore cancellation worked. Spoken screen-reader output and comprehensive error-state acceptance are pending.
- Windows minimum-version and stable acceptance, full manual desktop workflows, and hosted CI are pending. Keep the historical evidence in this file until Git history is available. Cancellation remains a separate follow-up for preparation and queue waits, ending before working-file writes or stash publication. The two-minute timeout applies per Git subprocess.

### English-only release acceptance — November 18, 2026

- The pre-rebuild VSIX and checksum were preserved and verified at SHA-256 `a11ac8907822095d935b943bf736bfc057ab9f447fa3e958d954dc9d678bedef`. [Release history](../artifacts/history/pre-english-only-2026-11-18/)
- `npm ci --include=dev` and the full live `npm audit --include=dev` returned zero vulnerabilities. The installed path is `eslint-plugin-sonarjs@3.0.7 → minimatch@11.0.1`. The pin alone resolved to `minimatch@10.1.2` and still produced two high-severity package entries on this date. The added override applies to SonarJS's 10.1.2 request. Both existing scoped overrides remain in place, and ESLint resolves its own `minimatch@3.1.5`.
- `npm run check` and `npm run package` passed under Node 24.21.0 and npm 11.19.0 with the existing ESLint configuration, strict type checking, and 78 Node tests. `npm run package:verify` verified the 46-entry candidate, with no localization catalogs, manifest `l10n` field, or unresolved manifest placeholders. The recovery prompt checks cover the selected path, minimum age, eligibility counts, and skipped-item summary. The host checked the dynamic file path and the oversized file's `Saved size: 65.0 MiB` tooltip.
- The installed host checks exercised the **Complete Copy** and **Complete Move** notification choices against real conflicts and saved results. A completed copy retained the source, a completed move consumed the single-file source, and cancelling a move retained both stashes. The contributed palette label is **Stashes: Complete Copy / Move…**.
- The installed VSIX on Stable 1.146.0 showed one **Collapse All** action in the Stashes toolbar with header actions visible in the disposable profile. Clicking it collapsed the expanded tag and hid the stash row. After expanding the tag again, an F8 keybinding for `gitStashes.collapseTags` produced the same result. Comparing the two VSIX manifests confirmed that all 29 command contributions and their menus match the archived English values.
- On VS Code 1.80.0, ordinary activation and first tree focus emitted no tree-registration warning in the source or installed-artifact run. The repeated-lifecycle test reproduced `No tree view with id 'gitStashes.stashes' registered.: NoTreeViewError: No tree view with id 'gitStashes.stashes' registered.` from `$setVisible` when it opened Source Control after explicitly disposing the running application and before starting another instance in the same window. The workbench requested populated tag rows and accepted both expansion and collapse commands after each reactivation. The minimum remains VS Code 1.80.

| macOS arm64 editor | Build commit | Source host | Installed VSIX |
| --- | --- | --- | --- |
| VS Code 1.80.0 | `660393deaaa6d1996740ff4880f1bad43768c814` | Passed | Passed |
| VS Code Stable 1.146.0 | `69047191fc427f2f92828279aae1d90d8eeda7ab` | Passed | Passed |
| VS Code Insiders 1.148.0-insider | `ca70cf1a8b44ca31e91bc57595aa6054cbfcfa15` | | Passed |

- `env -u VSCODE_EXECUTABLE VSCODE_VERSION=insiders npm run test:package` selected the downloaded Insiders build. The native three-way merge tab and the forced diff fallback each passed a separate assertion. The fallback kept the comparison open and saved an edited result to disk. The host runner resolves the current macOS launcher name inside the selected bundle.
- The verified candidate SHA-256 is `900eef254357b945279039c6b98b7d22c47301d243a0bfb2141afa05d6d267c6`. [Checksum file](../artifacts/git-stashes-0.3.4.vsix.sha256)

#### Hosted CI and Insiders monitoring

All four regular hosted jobs are pending. Weekly Linux Insiders monitoring is pending. This workspace has no Git metadata or hosting destination.

1. Once the repository is hosted, the maintainer enables GitHub Actions and manually dispatches **Validate VS Code Insiders** on the default branch.
2. The maintainer confirms that failure notifications reach the intended recipients and records the manual run URL.
3. The maintainer verifies the first scheduled run and records its run URL here before marking weekly monitoring operational.

### Recovery and large-stash reliability — November 18, 2026

- `npm run check`, `npm run test:coverage`, and `npm run package` passed all 78 Node tests. The first coverage report, with 71 tests, showed 78.74% branch coverage overall and 81.64% for the Git changes adapter. The added regressions exercise ownership and stale-lock races, changed refs and interrupted ref deletion, incomplete inventory, and abandoned result claims. The final report measured 84.24% line and 81.06% branch coverage overall, and 90.37% line and 82.30% branch coverage for the Git changes adapter.
- `npm run test:host` and `npm run test:package` passed on macOS arm64 with VS Code 1.80.0 and stable 1.146.0. All four runs used disposable repositories and profiles. They checked native merge tabs, a forced fallback with a retained diff and an editable saved result, and a single abandoned-result notice across repeated activation. The sandboxed Electron launch aborted with `SIGABRT`. The successful runs used execution outside the process sandbox. The existing 1.80 tree-view registration warnings were non-fatal.
- The host fixture listed 100 stashes and expanded all 5,000 untracked paths in a single stash, including a 65 MiB blob. It checked a literal tab and newline in a Git path, exact small-text counts, small binary detection, the oversized file's saved size, and omitted line totals. The large listing used eight Git subprocesses across all four host runs. Observed timings were 573 ms and 476 ms for source and installed 1.80, and 386 ms and 385 ms for source and installed stable. Timings were recorded separately from assertions.
- `npm run package:verify` passed for the 48-entry `git-stashes-0.3.4.vsix` and its SHA-256 sidecar. The inventory includes four new runtime modules, the manifest localization catalog, and the runtime English bundle. The preceding candidate and its verified checksum are preserved in `artifacts/history/pre-recovery-reliability-2026-11-18/`.
- CI reports Node branch coverage on Linux stable and schedules the installed-VSIX suite weekly on Linux Insiders. Local host validation covered the two macOS editor versions above.

### Async command lint and import boundaries — November 18, 2026

- Enabled type-aware promise lint errors for `src/`, including VS Code `Thenable` checks, and TypeScript switch fallthrough checking. Deferred `noImplicitReturns` because two callbacks intentionally mix return paths. Readability rules retain their existing severity.
- `npm run check` and `npm run package` passed with 71 Node tests. Lint regressions cover JSDoc, promise handling, and core and adapter import boundaries. A command regression verifies that file restore completes while its success or error notification is still pending.
- Source (`npm run test:host`) and installed-VSIX (`npm run test:package`) tests passed on macOS arm64 with installed stable VS Code 1.146.0 and cached VS Code 1.80.0. All four runs used disposable workspaces and profiles. VS Code 1.80.0 emitted the existing non-fatal tree-view registration messages during lifecycle checks.
- `npm run package:verify` verified the 42-entry `git-stashes-0.3.4.vsix` and its SHA-256 sidecar. The packaged manifest matches the previous candidate byte for byte, and the 12 explicit `void` expressions account for all compiled runtime differences. The preceding VSIX and its verified checksum are preserved in `artifacts/history/pre-async-lint-2026-11-18/`.

### Exported function documentation — November 18, 2026

- ESLint now requires a JSDoc summary, described parameters, and described return values for top-level exported functions. The return rule also covers async completion. Four lint regression tests exercise missing documentation, named and default exports, local aliases, wrapped arrow functions, and valid documentation.
- `npm run lint -- --max-warnings 0` passed. `npm run package` passed strict type checking and all 64 Node tests. `npm run package:verify` verified the 42-entry VSIX and checksum. All 31 compiled JavaScript modules matched the previous VSIX after removing comments. The prior candidate and checksum are preserved in `artifacts/history/pre-jsdoc-enforcement-2026-11-18/`.
- Source and installed-VSIX host tests passed on macOS with VS Code 1.80.0 in disposable profiles outside the process sandbox. Both runs emitted the existing non-fatal tree-view registration messages during lifecycle checks.

### ESLint cleanup — November 18, 2026

- Resolved all 33 ESLint warnings across eight TypeScript files. `npm run lint -- --max-warnings 0` passed with the existing lint rules.
- `npm run package` passed lint, strict type checking, and all 60 Node tests. `npm run package:verify` verified the 42-entry VSIX and checksum. The previous candidate and checksum are preserved in `artifacts/history/pre-lint-cleanup-2026-11-18/`.
- `npm run test:host` and `npm run test:package` passed on macOS with cached VS Code 1.80.0 in disposable profiles. The sandboxed source-host launch aborted with `SIGABRT`. Both successful runs used execution outside the process sandbox and emitted non-fatal tree-view registration messages during lifecycle checks.

### Adapter convention follow-up — November 17, 2026

- Rechecked all 11 adapter files against the four requested conventions. Moved the metadata adapter's public `directory` function before private helpers, added the missing generic mutation-queue documentation, documented session disposal and temporary-file side effects, and moved the absent-preview comment inside its guard. This follow-up changes only declaration order and comments.
- Explicit adapter style checks passed. `npm run package` passed lint, strict type checking, all 60 tests, clean compilation, and packaging; `npm run package:verify` passed for the 42-entry archive and checksum.
- `npm run test:package` passed with cached VS Code 1.80.0 on macOS, outside the process sandbox in a disposable profile. Lifecycle checks emitted tree-view registration messages; all assertions passed and the process exited successfully. The previous candidate and checksum are preserved in `artifacts/history/pre-adapters-second-sweep-2026-11-17/`.

### Adapter convention review — November 17, 2026

- Reviewed all 11 files under `src/adapters/`. Expanded control flow, separated logical chunks, placed public operations before helpers, and documented mutation side effects, temporary-file ownership, timers, providers, and recovery persistence. Initialization order, worktree queues, guards, fingerprints, recovery journals, and staged/untracked separation were preserved.
- Named the merge-conflict exit-code ceiling in its owning module. Existing timeout, output-size, retry, debounce, and polling limits remain local. Custom document schemes are already injected from presentation constants; built-in VS Code identifiers and persisted storage keys retain their existing values.
- `npm run check` passed lint, strict type checking, and all 60 Node tests. Explicit adapter checks for two-space indentation, single quotes, semicolons, braced control flow, and expanded blocks also passed.
- `npm run package` and `npm run package:verify` passed for the 42-entry VSIX and SHA-256 sidecar. Preserved the preceding candidate and checksum in `artifacts/history/pre-adapters-review-2026-11-17/`.
- `npm run test:host` and `npm run test:package` passed on macOS with cached VS Code 1.80.0 and disposable profiles. The initial sandboxed source-host launch aborted with `SIGABRT`; successful host runs used execution outside the process sandbox. Both suites emitted tree-view registration messages during lifecycle checks, but all assertions passed and both processes exited successfully. No publication was performed.

### Core second sweep — November 17, 2026

- Rechecked all six core files against the four code conventions. Added remaining logical separators and clarified comments to distinguish stale refresh suppression from file-cache completion and to describe the actual selection-freezing/check/fingerprint order. No runtime behavior changed in this sweep.
- Explicit core formatting checks passed. `npm run package` passed lint, strict type checking, all 60 tests, clean compilation, and packaging. `npm run package:verify` passed. Packaged host tests passed on cached VS Code 1.80.0 outside the sandbox with a disposable profile (exit 0); lifecycle tree-view registration messages remained non-fatal.
- Preserved the preceding VSIX in `artifacts/history/pre-core-second-sweep-2026-11-17/` and regenerated its checksum from the preserved bytes because the prior sidecar was absent.

### Presentation second sweep — November 17, 2026

- Rechecked all 12 presentation files against the four convention requirements. Fixed only spacing around the stash command factory and two provider constructors. No further ordering, documentation, behavioral-limit, or identifier-centralization changes were needed.
- Explicit style checks also covered multiple statements per line and excess blank lines. `npm run package` passed `npm run check`, including all 60 tests, and rebuilt the 42-entry VSIX. `npm run package:verify`, `npm run test:host`, and `npm run test:package` passed with cached VS Code 1.80.0 on macOS using disposable profiles.
- The initial source-host attempt overlapped packaging's clean build and failed to find `dist/extension`; rerunning after packaging completed passed. Host suites ran outside the sandbox. Preserved the preceding artifact and checksum in `artifacts/history/pre-presentation-second-sweep-2026-11-17/`.

### Presentation convention review — November 17, 2026

- Reviewed all 12 files under `src/presentation/`, including commands and providers. Expanded control flow, separated logical chunks, moved public handlers before helpers, preserved initialization dependencies, and documented factory side effects and resource ownership.
- Named the patch-title length limit in its owning command module, reused a local stash drag MIME constant, and centralized tree-item context values in presentation constants without changing their values. Document schemes were already centralized and injected into the merge editor adapter.
- Explicit presentation style checks for two-space indentation, single quotes, semicolons, and expanded braces passed. `npm run check` and `npm run package` passed lint, strict type checking, and all 60 tests. Packaging and `npm run package:verify` passed for the 42-entry archive and checksum.
- `npm run test:host` and `npm run test:package` passed on macOS with cached VS Code 1.80.0 and disposable repositories/profiles. The first sandboxed source-host launch aborted with `SIGABRT`; both successful host runs used execution outside the sandbox. Host lifecycle checks emitted tree-view registration messages, but all assertions passed.
- Preserved the preceding candidate and checksum in `artifacts/history/pre-presentation-review-2026-11-17/`. No publication was performed.

### Core convention review — November 17, 2026

- Reviewed all six files under `src/core/`. Grouped type imports, separated logical chunks, expanded compact control flow, placed public store methods before private helpers, and documented workflow side effects and store lifecycle. The tag-length message now uses its existing named limit; refresh delay and file-load concurrency remain in their owning module. No presentation IDs or document schemes were found in core.
- Explicit core style checks for two-space indentation, single quotes, semicolons, and expanded braces passed. `npm run package` passed `npm run check` (lint, strict type checking, and all 60 tests), clean compilation, and packaging. `npm run package:verify` passed for the 42-entry archive and checksum.
- `npm run test:package` passed on macOS with cached VS Code 1.80.0 and a disposable profile. The first sandboxed editor launch aborted with `SIGABRT`; the successful retry ran outside the process sandbox. The host emitted tree-view registration messages during lifecycle checks, but all host assertions passed and the process exited successfully.
- Preserved the preceding candidate and checksum in `artifacts/history/pre-core-review-2026-11-17/`. No publication was performed.

### Scripts convention review — November 17, 2026

- Reviewed all four top-level `scripts/` files. Grouped imports and initialization, named and documented the host-test entry point and temporary-resource cleanup, expanded compact control flow, and separated logical chunks. `package-config.js` already conformed; no behavioral limits or presentation IDs required extraction.
- `npm run package` passed `npm run check` (lint, strict type checking, and all 60 Node tests), clean compilation, and candidate creation. `npm run package:verify` passed for the 42-entry archive and checksum. Explicit script lint checks for two-space indentation, single quotes, semicolons, and braces also passed.
- `npm run test:host` and `npm run test:package` passed on macOS with cached VS Code 1.80.0 and disposable repositories/profiles. The initial sandboxed source-host launch aborted with `SIGABRT` before tests; both successful suites ran outside the process sandbox.

### Test usefulness audit — November 17, 2026

- Audited all seven test files against README behavior and the architecture/safety contracts. Retained all 60 Node cases: apparently overlapping snapshot/merge/transfer, prompt/queue, and successful/interrupted recovery scenarios exercise distinct boundaries. Removed redundant command-object ownership and TreeItem-class assertions, unused refresh counting, and an unnecessary asynchronous fixture wrapper.
- Replaced the adapter-level deleted-file check (which supplied the base revision itself) with the public host command. Host checks now assert that a diff opens with the expected inputs, clear real tag assignments before comparing root/group rows, and publish distinctive manually resolved copy content so a no-op cannot satisfy the expected result.
- Cache tests now exercise both repository and SHA isolation, reuse after success, and retries after failure. Explicit promise gates replace unit-test sleeps. Guard rejection uses a fresh preparation, recovery compares exact retained identities, and tag validation covers the accepted length boundary. Watcher cleanup is registered for assertion failures; the unusual binary filename is portable on Windows. Corrected a same-line declaration missed by the earlier style pass.
- Targeted fault injection into the compiled cache confirmed assertion failures for ignoring SHA, ignoring repository, and retaining rejected loads; restored the compiled file after the experiments. The strengthened source-host suite passed on cached VS Code 1.80.0 outside the process sandbox with a disposable profile.
- Final validation passed: explicit convention checks, `npm run check` (all 60 Node tests), `npm run package`, `npm run package:verify`, and `npm run test:package` on VS Code 1.80.0. The installed-artifact suite used a disposable profile outside the process sandbox.
- Suite responsibilities and criteria for useful tests are documented in `docs/DEVELOPMENT.md`. This audit is not a claim of exhaustive feature coverage; Windows/Linux and stable-editor execution remain separate validation work.

### Test convention review — November 17, 2026

- Reviewed all seven JavaScript files in `test/`, including the extension-host suite. Grouped imports and test phases, moved helpers below test cases, expanded control flow and declarations, and documented fixture ownership and cleanup. Command and document-scheme references now use presentation constants loaded from the selected extension; test timing limits remain named in their owning test modules.
- `npm run check` passed lint, strict type checking, and all 60 Node tests. An additional style check passed for two-space indentation, single quotes, semicolons, braced control flow, expanded blocks, and separate declarations.
- `npm run test:host` passed using cached VS Code 1.80.0 on macOS with a disposable workspace/profile. The initial sandboxed editor launch aborted before tests; the successful run used execution outside the process sandbox.
- `npm run package` and `npm run package:verify` passed for the 42-entry VSIX and SHA-256 sidecar. `npm run test:package` passed on VS Code 1.80.0 outside the process sandbox, loading the installed artifact in a disposable profile. No publication or hosting changes were made.

### Top-level source convention review — November 16, 2026

- Reviewed `src/extension.ts` and `src/container.ts`; grouped imports and logical chunks, expanded compact control flow, and documented activation/startup/disposal without changing initialization or cleanup order. Shared document schemes already come from presentation constants and are injected into the merge editor adapter; neither file defines behavioral limits requiring extraction.
- `npm run package` passed lint, strict type checking, all 60 Node tests, clean compilation, and package creation. `npm run package:verify` passed for the 42-entry candidate and its SHA-256 sidecar in `artifacts/`.
- `npm run test:host` and `npm run test:package` passed with installed VS Code 1.146.0 on macOS using disposable profiles and repositories. The initial sandboxed source-host launch aborted before tests; both successful host runs used execution outside the process sandbox.

### Alignment validation — November 16, 2026

- macOS arm64: lint, strict TypeScript checking, clean compilation, and all 60 Node tests passed. The added cases cover watcher lifecycle/races, command ownership and registration cleanup, and rejection of incomplete, modified, or incorrectly identified packages.
- Source and installed-VSIX host suites passed on VS Code 1.80.0 and installed VS Code 1.146.0. Both exercise native merge editors, command dispatch, repository discovery, document providers, failed startup cleanup, and repeated application disposal. Installed tests assert the selected artifact path, extension ID, and version.
- The initial sandboxed editor launch aborted before tests ran. All four host suites then passed outside the process sandbox with disposable workspaces/profiles; the normal editor profile was not used.
- The manifest-derived pre-release VSIX contains exactly 42 allowed entries, with byte equality against the clean build. Its SHA-256 sidecar is stored beside it in `artifacts/`. Reverification passed after source-host compilation.
- Dependency-lock consistency passed an offline `npm ci --dry-run`; source/scripts/tests passed formatting verification. A Windows-portable path assertion was corrected and the affected lifecycle suite and lint were rerun successfully.
- Windows/Linux execution, remote-workspace checks, and full manual visual/accessibility validation remain pending. The existing six-entry CI matrix is configured to build and test the exact package. No hosting or publication was performed.

Earlier results below are historical evidence, not evidence for this candidate.

## Historical validation

### 0.3.0 beta release checklist

This is a release candidate, not a publication record. Do not publish until all gates below have evidence.

#### Reproduce

- Install Node.js 22.14+ and Git 2.32+; run `npm ci`.
- Run `npm run check`, `npm run test:host`, and `VSCODE_VERSION=1.90.0 npm run test:host` (use platform-equivalent environment syntax on Windows).
- Run `npm audit` and review development-tool findings. No runtime dependencies ship.
- Run `npm run package` and `npm run package:check`. Inspect the VSIX: only compiled `dist/` JavaScript, manifest, license, changelog, README, and media/documentation assets should ship. Source TypeScript, source maps, tests, and development dependencies must be excluded. Packaging runs a clean TypeScript build automatically.

#### Stash organization validation — November 16, 2026

- Implemented both enhancement milestones in the 0.3.0 beta candidate: unified tree, explicit repository-local tags, visible statistics, snapshot previews, merging file application, file removal/copy/move, and recoverable rewrites.
- macOS arm64: lint, strict typecheck, compilation, and all 47 Node tests passed. New cases cover local-edit/index preservation, native conflict preparation, cancellation, differing stash bases, staged/untracked separation, binary content, renames with unrelated local edits, metadata migration/concurrency/worktrees, and interrupted publication/recovery.
- Source host checks passed on VS Code 1.80.0 and installed VS Code 1.146.0. The tests exercise actual three-way merge editors, immutable inputs, direct working-file results, completed copies, cancelled moves, unified tree statistics, snapshot clicks, and repeated application lifecycles.
- Packaging and package-content inspection passed. Only compiled JavaScript, product assets, and documentation ship; source, tests, source maps, and dependencies remain excluded.
- Final VSIX installed into disposable profiles: all host checks passed on VS Code 1.80.0 and 1.146.0. Archive inspection verified the pre-release flag, version, unified view, and byte-for-byte agreement between packaged and local compiled modules.
- Windows/Linux, remote workspace, and full visual/accessibility walkthroughs remain release validation targets. No Marketplace publication or installation into the user's normal profile was performed.

#### TypeScript refactor validation — November 15, 2026

- macOS arm64: lint, strict typechecking, compilation, and all 29 Node unit/integration/command tests passed. New coverage includes queued file guards, captured selections, cancelled prompts, repository-picker deduplication, isolated adapters/stores, and disposal of scheduled/in-flight refreshes.
- VS Code 1.80.0 and installed VS Code 1.146.0: source and installed-VSIX host checks passed using temporary repositories/profiles. Checks cover activation, all contributed command registrations, repository discovery, document content/diffs, tag-node continuity during refresh, real tree items, drag-and-drop ordering, and repeated application start/disposal.
- VSIX inspected: compiled entry point and pre-release flag verified; no old root JavaScript modules, TypeScript source, source maps, tests, scripts, or runtime dependencies ship.
- Dependency audit: zero known vulnerabilities. The TypeScript lint tooling uses the same patched minimatch 11.0.1 override as the packaging tooling.
- The automated UI binding selected an existing editor window instead of the disposable test instance, so the visual walkthrough was not completed. Manual tag creation, visual diff layout, repository picking, drag-and-drop, and Apply File cancellation must still be checked against this rebuilt VSIX. Earlier screenshots and manual results below describe the pre-refactor implementation.
- Windows/Linux, remote workspace, theme/accessibility, and publication gates remain pending; the existing OS/editor CI matrix is retained. No release was published.

#### Pre-refactor validation recorded on November 15, 2026

- macOS arm64, Git 2.54.0: lint and 21 unit/integration/command tests passed.
- VS Code 1.80.0 and locally installed VS Code 1.146.0: source and installed-VSIX host smoke tests passed in temporary profiles (activation, commands, Git discovery, document providers, and diff opening).
- Desktop UI: tag creation, keyboard tree expansion, Current ↔ Stashed, Apply File warning and cancellation checked on the disposable fixture; cancellation left the file unchanged. Screenshots in `media/` were captured from the development host.
- Dependency audit: zero known vulnerabilities after pinning the packaging tool's minimatch dependency to 11.0.1. Re-run audit before publication; this is a dated result.
- VSIX inspected: pre-release flag present; runtime JS, manifest, license, changelog, README, and media only. No test fixtures, dependencies, credentials, or historical packages ship.
- Still pending: Windows/Linux execution, full cross-platform manual acceptance, remote workspace smoke test, light/high-contrast theme pass, publisher access/version check, hosted image/support links, and the one-week beta period.
- Local packaging uses relative screenshot links because canonical source hosting is deliberately deferred. Resolve these before Marketplace publication.

To repeat installed-VSIX smoke tests: `npm run test:package` after packaging. CI runs this mode for every OS/editor matrix entry.

#### Source and publisher prerequisites

- Choose the canonical repository; reconcile this directory before initializing or pushing history.
- Populate `repository`, `homepage`, and `bugs` in package.json with verified URLs. Remove `--allow-missing-repository` and `--no-rewrite-relative-links` from packaging once configured, so Marketplace screenshot links resolve to the real host. The local candidate deliberately leaves those image links relative.
- Verify ownership/access to publisher `nosh` and availability of extension ID `nosh.git-stashes` and the candidate manifest version. No account access has been assumed.
- Review license attribution, icon, screenshots, descriptions, and README links.
- Use the Marketplace pre-release channel. Do not publish a normal stable release by accident.
- GitHub Actions validates and uploads VSIX artifacts; it does not publish. Pin workflow actions to reviewed commits if required by the chosen repository's policy.

#### Packaged acceptance matrix (record OS/editor/date/result)

Pending until explicitly recorded:

- Windows: minimum VS Code and current stable; full documented workflow.
- macOS and Linux: remaining manual workflow checks beyond the installed-host runs recorded above.
- Confirm that changing editors preserves the selected repository and closing it requires a new valid selection.
- Verify spoken screen-reader output and all error retry states.
- Exercise unsaved-file blocking, confirmation cancellation, disk edits during confirmation, delete/rename paths, and duplicate SHA rejection.
- Exercise external stash creation/drop while browsing. Do not concurrently mutate the reflog from another Git client during a destructive operation; this Git limitation is documented.
- Verify failure recovery, especially a pop conflict and retained duplicate entries after rename cleanup failure.

#### Publish and observe

1. All automated and packaged acceptance gates pass; no known wrong-stash or data-loss defect remains.
2. Publish the reviewed VSIX manually to the pre-release channel using the verified publisher account.
3. Confirm the installed Marketplace version matches the reviewed artifact.
4. Dogfood for one week; collect user-submitted issues without telemetry. Record OS, editor/Git version, reproduction, and sanitized error text; do not ask for private file contents.
5. Fix regressions in a higher pre-release version and repeat affected gates. Preserve the previous VSIX for manual rollback; Marketplace updates require increasing versions.
6. Evaluate stable release only after the dogfood period and remaining compatibility checks pass.
