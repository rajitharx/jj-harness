# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The per-step details, verification and known gaps are in the [completion log](docs/ROADMAP.md#completion-log).

## [Unreleased]

## [0.4.0] - 2026-12-01

**Behaviour changes to know about when upgrading from 0.3.x:**

- **The Stop gate checks only the session's changes**, commits made during the session included. Uncommitted work from before the session is left out until its content changes, also after `/clear`; the gate's notice says how many files it left out, and `/harness:verify` checks everything uncommitted.
- **`stats --escapes` contacts `api.github.com`** through the GitHub CLI and your `gh` sign-in (read-only calls; a GitHub Enterprise host that `gh` picks for the project is used too), and `plugin.json` now declares that host. The harness itself uses the network only for this flag, never from a hook, but in a partial clone the git commands of the hooks and of `verify` can still make git fetch. `--offline` reads git only.
- **Solution-style TypeScript projects need `harness-init` re-run.** For a `tsconfig.json` with `files: []` plus `references`, earlier versions proposed `tsc --noEmit`, which checks nothing and passes whatever the code says. Updating the plugin doesn't change your config: run `/harness:harness-init` again and have the typecheck command in `.harness/config.json` replaced with the new proposal (or removed, if a note says none can be proposed). An existing config is otherwise kept; `init --write --force-config` replaces the whole file, hand edits included.
- **A check that can't be done no longer blocks the stop** (see Changed). It isn't recorded as a pass.
- **`guard-bash` blocks more commands, and allows a few it blocked before** (see Fixed and Changed).

### Added

- **`stats --escapes` shows what was reported after the checks ran.** Reverts and fix-ups that name their commit (`git log`), failed GitHub Actions runs and review findings (read-only `gh api` calls) are matched to the gate passes that checked the same file content, so they survive squash merges and rebases. Events are listed as linked, partly linked, ambiguous or not linked with the reason; a source that couldn't be read says `not checked`, and one read only in part (a limit, a shallow clone, a missing commit) says `partly checked`. git fetches nothing, partial clones included. `--offline` reads git only. A link is a correlation, not proof that the checks missed something, and there is still no effectiveness score. `plugin.json` now declares `api.github.com`; no hook calls it (for git fetches in a partial clone, see the note at the top of this release).
- **Pass records.** Each passing Stop-gate run records hashes of the checked files' paths and blob ids in `.harness/state/passes.jsonl` (local, no paths or content). The gate hashes with `git hash-object` before and after the checks, which runs the project's clean filters; each of the two rounds ends after at most 20 s, so hashing can't use up the checks' time. Changes checked before this version can't be linked. Pass records are kept apart from the metrics log; this release does add to that log, under the same schema version: an `excludedFiles` count on gate entries, and `not-run` as a stage result and a gate outcome.
- **`harness-init` finds packages from workspace files.** The directories listed by `pnpm-workspace.yaml`, `package.json` `workspaces`, Cargo `[workspace] members` (minus `exclude`) and `go.work` at the root are packages too, at any depth up to 8, beside the ones found by layout. Only the part of each format that lists packages is parsed; anything else (YAML aliases, braces in a pattern, paths with `..`, a quoted key in `Cargo.toml`) gets a note. Symlinked directories aren't followed. The search reads at most 5,000 directories, checks 5,000 matches for a manifest and looks at 400 package directories (a `**` match without a manifest doesn't count), and at most 40 packages are proposed; a note says when a limit left some out.
- **Packages inherit the root's tool dependencies.** A package with no lockfile and no linter, formatter or test runner of its own is given the root's eslint, Biome, Prettier, Vitest or Jest, unless a script of that stage's name shows it uses something else. When the root's command for the stage is proposed too, the package's is left out, so nothing runs twice; with `--packages` without the root, the package gets it.
- **Typecheck for a solution-style `tsconfig.json`** (`files: []` plus `references`): each referenced project that stands alone is checked with `tsc --noEmit --composite false --incremental false -p <config>`, which writes nothing (checked with TypeScript 5.6 and 5.9). Projects that reference other projects can't be checked without building them; a note names them. Before, the proposal was `tsc --noEmit`, which checks nothing there and passes whatever the code says. An existing config isn't changed by the update (see the note at the top of this release).

### Changed

- **The Stop gate checks what the session changed.** SessionStart saves a per-session snapshot (`HEAD` and a content hash of each uncommitted file) under `.harness/state/sessions/`. The gate now checks files committed mid-session as well as new uncommitted changes, and leaves out uncommitted work from before the session until its content changes; its notices say how many files it left out. After `/clear`, the previous session's uncommitted work is earlier work. Pulls, merges, rebases, resets and branch switches bring the files they change into scope. Without a usable snapshot (an older, forked or unreadable session, or no git) the gate behaves as before. `harness verify` picks files as before.
- `stats` shows how many uncommitted files the last gate run left out (`coverage.excluded` in `--json`), and coverage counts only the session's files.
- **A check that can't be done no longer blocks.** When a stage's command can't be started, or a batched list runs out of time, the gate allows the stop, says which stage did not run and records no pass (`not-run` in `stats`, which doesn't count it as a failure caught). So a command that hangs inside a split list is allowed, not blocked. A timeout of a command that wasn't split still blocks, unless split commands before it in the same stage had used over half of its time limit; then it counts as not run too.
- A block reason is built to fit Claude Code's limit: what the agent must know comes first, a very long command is shortened, and the output gets the room that is left. When `HEAD` moved a file during the session, it says that covers the agent's own commits, and that after a pull, merge, rebase, reset or branch switch the failing code may not be the agent's.
- `stats` has an `escapes` row under coverage, which reads `not checked  (stats --escapes)` unless asked for.
- The `stats` line for caught failures reads `N blocked stops followed by a pass`. It read `N failures fixed before stop`, but it counts blocked stops: one failure blocked three times counts three, even when the gate gave up before it was fixed.
- `guard-bash` now allows some commands it blocked before, having read them differently from the shell: `rm -rf "\/"` (the backslash stays), `curl … >| sh` (`>|` writes a file, it isn't a pipe), `git push -f origin > main` on a branch other than `main` or `master` (`main` is the output file), a here-string given to a shell that doesn't read it (`bash <<< '…' script.sh`, `-n`, or a `-c` script that doesn't read it), and a `printf` format reused over its arguments (`printf 'rm -rf %s' / x | bash`). Also newly allowed, although the shell does run the here-string, when these come after it: any `-c` script that itself reads or hands on stdin (such as `-c bash` or `-c '. /dev/stdin'`), and zsh with `--emulate sh` or a digit option (`zsh <<< '…' -1`).
- Under a solution-style root, and in packages only a workspace file lists, a typecheck that would write a `.tsbuildinfo` (`composite` or `incremental`) gets the flags that stop it, and a package that references other projects gets none. Elsewhere the command is unchanged, and a note says what it writes.
- Detection no longer reads a manifest that links outside the project.
- When `harness-init` looks for a package's Rust edition in a parent `Cargo.toml`, the search stops at the project root.
- The skills that run the CLI, and both agents, say to run each command on its own. In live sessions an appended `; echo …` or a `cd … &&` needed its own permission approval and was refused.
- When `init --write` keeps your config, it says its notes are about the detected proposal.

### Fixed

- `guard-bash` checks a script fed to a shell when the shell is given `-` (`echo '…' | bash -`) or `/dev/stdin`, has a redirect (`| sh 2>&1`, `| bash>log`, `| 2>/dev/null bash`, `bash 2>&1 <<< '…'`), takes `--rcfile`/`--init-file`, or is followed by a comment.
- The force-push and delete rules no longer read a redirection as the remote or branch: `git push -f origin 2>&1` and `git push -f origin>log` on `main` are blocked.
- `guard-bash` reads a literal `\n` in `printf` or `echo` text fed to a shell as a new line (`echo` without `-e` too, since zsh and some `sh` expand it), and follows a `printf` format reused over its arguments.
- `guard-bash` keeps a backslash inside double quotes where a shell would, and splits a redirect attached to a word (`rm -rf />log`) or placed before the command (`2>/dev/null rm -rf /`).
- **A long file list no longer breaks a stage.** A `{files}` or `{dirs}` command (and `format`) is kept under 100,000 bytes and run in batches when needed, in the Stop gate and `harness verify`. Before, the command couldn't be started and the gate blocked on it.
- The workspace note no longer says every command runs from the root; a package's commands run in its own directory.
- A `guard-paths` denial no longer says secrets are "off-limits to the agent": it blocks edits, not reads.
- `harness verify` says `1 changed file`, not `1 changed files`.

## [0.3.1] - 2026-11-28

### Added

- **`harness-init` warns about a second JavaScript test runner.** When a `test` or `test:*` script starts a runner other than the one in the proposed command (say `node --test` beside `jest`), a note names it and suggests running the script, since the proposed command can pass without running those tests. Watching scripts are never suggested. The proposal is unchanged.
- **`harness-init` warns about .NET tests that need Docker.** When a test project that `dotnet test` would run (listed in the solution, or the lone project) references a Testcontainers package, a note names it, says the gate would block while Docker is down, and offers the test projects without that reference. The proposed command is unchanged.

### Fixed

- **`harness-init` could stall on an unusual test script.** Looking for `node --test` took quadratic time.
- **.NET commands only name plain file names.** A solution name with spaces is quoted, one with shell syntax is passed over (a note says so), and a solution that links outside its directory isn't read.

## [0.3.0] - 2026-11-24

### Added

- **`harness stats`** reports what the harness did in a session: **verification coverage** (the share of changed files that at least one lint, typecheck or test stage ran on, a lower bound), the stage results, gate stops, blocks and final outcome, the failures it caught (blocks followed by a pass, by stage), formatter results and guard denies. `stats [--session <id> | --last | --since <7d|24h|date>] [--json]` exits 0 (also for `stats: no data`) or 2; `/harness:stats` runs it and quotes it. There is deliberately no single effectiveness percentage, and problems found after the gate passed (CI, review, reverts) aren't measured.
- **Metrics log.** Hooks record counts and outcomes to `.harness/state/metrics.jsonl` (local, self-ignoring, trimmed to its newest half at 1 MiB). It never holds command text, output, file contents, environment values or paths. A failure to record can't change a hook's output.
- `guard-bash` rules have stable ids (`force-push-main`, …), used by the log.
- **`allowPaths`** exempts exact paths from `protectedPaths`, e.g. `"allowPaths": [".env.example"]`, so a template env file can be edited while `.env` stays protected. The built-in patterns still can't be removed.

### Fixed

- **The README's known-limitations line about monorepos was stale.** It said `harness-init` reads only the project root; since 0.2.0 it finds packages. Found while dogfooding 0.2.0 on a real monorepo, where `init` detected .NET and three packages as documented.
- **A script piped or here-stringed into a shell is now checked.** `echo 'rm -rf /' | bash`, `printf … | sudo bash` and `bash <<< 'rm -rf /'` were allowed; the text is now parsed as a command of its own. The text is also followed through `cat`/`tee` stages, and `bash -s`, `-o pipefail` and the like are understood, and `printf` formats are filled in. A shell given a script file, `-c` or `-n` doesn't read stdin, so those stay allowed.
- **Nested `.git` directories are protected.** `**/.git/**` joins the defaults, so submodules and vendored repos' `.git` internals can't be edited.
- **Hook text over 10,000 characters reached the model only as a preview.** Claude Code replaces longer `additionalContext` and `systemMessage` strings with a file path and a 2,000-character preview. `runHook` capped at 16 KB, so context between 10,000 characters and 16 KB was silently cut that way. Reasons and context are now capped at 9,500 characters, with the `…[truncated]` marker.

## [0.2.0] - 2026-11-21

### Added

- **`harness-init` finds packages in monorepos.** Running it in a repo with no root manifest used to print `stacks: []`. It now also looks in the root's subdirectories and in `apps/*`, `packages/*` and `services/*`, and proposes each package's commands, run in its own directory. The dry-run JSON has a new `packages` list, and `init --packages a,b` keeps only the named ones. A repo with one stack at the root gets the same proposal as before: a nested project of the root's own stack (`e2e/`, `fuzz/`, the projects of a root solution) is left out with a note, because the root's commands already see its files.
- **.NET.** A `*.sln`, `*.slnx` or `*.csproj` gives `dotnet test` (filtered to `.cs`, `.razor`, `.cshtml`, `.csproj`, `.props` and `.targets`). It has no related-test mode, so a note says it runs the whole suite on a matching change and asks the user to confirm it. `dotnet build` and `dotnet format` are mentioned as optional and not proposed.
- **Config: `cwd` and arrays.** A verify entry may have `"cwd": "apps/web"`: the command runs there, sees only that package's changed files, `{files}`, `{dirs}` and the `files` globs are relative to it, and it is skipped when nothing under it changed. A stage may be an array of entries, run in order until one fails, under one time limit. Single-command configs are unchanged. Why a schema change and not a generated shell loop is in `docs/design/rationale.md`.
- The `init --write` output and the README quickstart say that a plugin installed mid-session needs `/reload-plugins` (or a restart); until then `/harness:harness-init` fails with `Unknown skill`.

### Changed

- `harness-init`'s steps: it reports the detected packages, asks which ones the Stop gate should check, checks every command once in its own directory, and asks about the .NET full-suite note.
- A failing or passing check in a package shows where it ran: `Command: (in apps/web) npx …` in the gate's block message, in `verify`'s output and in the formatter's failure context. Session context and the generated `CLAUDE.md` block list every command with its directory.

## [0.1.1] - 2026-11-21

### Fixed

- **A passing Stop gate was silent.** In the v0.1.0 dogfood run the agent told the user it hadn't run the checks, though the gate had run and passed. The agent's last message is written before Stop fires, so the gate now tells the user directly: a pass shows `harness: lint ✓ (1 file) typecheck ✓ test skipped`. The count is what that stage's command was given after its `files` filter, and a whole-project stage has none, and a run where every stage was skipped shows `harness: no checks ran (…)`, never a pass. A Stop with no new changes since the last pass stays silent.
- The gate also tells the user when it allows a stop without a pass: it gave up after `stopGate.maxAttempts`, ran out of its overall time budget, couldn't save its attempt counter, or found the counter unreadable on a continuation. These went only to stderr before.
- README: the release checklist said `claude plugin tag` checks that `plugin.json` and the marketplace entry agree. It compares them only when the entry sets a version, and ours doesn't. The checklist now says what it does check.
- README: the `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` note overstated it. Adding an `owner/repo` marketplace already falls back to HTTPS when SSH fails; the variable is for `/plugin` installs and plugin updates, which don't fall back.
- `docs/ROADMAP.md`: the step 6 checklist said all three manifests carry the version. `plugin.json` and `package.json` do; the marketplace entry has none.

### Changed

- Policies can return a fourth verdict, `{ kind: "notice", text }`. `runHook` puts notices in the top-level `systemMessage` (shown to the user, not the model) on every event, joined one per line, capped at 1,000 characters, alongside any block or context. An empty notice is an invalid verdict and fails open.

## [0.1.0] - 2026-11-21

First release. Steps 0 to 6 of the roadmap.

### Added

- **Plugin layout** (step 0): plugin manifest and marketplace entry in `.claude-plugin/`, one hook entry point (`hooks/run.mjs`), one policy registry (`hooks/policies/index.mjs`), CI, MIT license, the design rationale and the repo's `CLAUDE.md` workflow.
- **Core runtime** (step 1): `lib/config.mjs` finds the project root, validates `.harness/config.json` and merges it over frozen defaults. `runHook` in `lib/harness.mjs` runs each event's policies, fails open on crashes and bad verdicts, and turns verdicts into Claude Code's hook JSON. `hooks/run.mjs` always exits 0, survives bad stdin and caps its output at 16 KB per field.
- **Guardrails** (step 2): `guard-bash` denies `rm -rf` on dangerous targets, force-pushes to or deletion of `main`/`master`, downloads piped or substituted into a shell, `DROP`/`TRUNCATE` sent to database clients, `mkfs`, `dd` to devices, `chmod -R /`, fork bombs and project `blockedCommands`, using a quote-, heredoc- and substitution-aware parser. `guard-paths` denies edits to `protectedPaths` (`.env*`, keys, `.git/**` plus project entries), including `**/` patterns outside the project.
- **Quality loop** (step 3): `format-on-edit` runs `verify.format` on each edited file; `verify-gate` runs lint, typecheck and test on Stop and blocks on the first failure, with a fingerprint so an unchanged tree isn't re-checked, a per-session `maxAttempts` budget, per-stage timeouts and an 840 s overall deadline. `session-context` injects the branch, dirty files, verify commands and the tail of `.harness/progress.md`. Commands check only the related files through `{files}` and `{dirs}`.
- **Workflow skills** (step 4): `harness-init`, `plan`, `verify`, `review`, `ship` and `handoff`; per-command `files` glob filters; stack detection (`lib/detect.mjs`) for Node, Python, Go and Rust; and the `bin/harness.mjs` CLI (`init [--write] [--force-config]`, `verify [--all]`).
- **Agents** (step 5): `harness:reviewer` (read-only tools, verified CONFIRMED/PLAUSIBLE findings, a verdict) and `harness:test-writer` (project-style tests, related tests only, tests and fixtures only). `verify --base <ref>` checks a committed branch.
- **Dogfood and release** (step 6): `test/e2e.test.mjs` replays a whole session through `hooks/run.mjs` exactly as `hooks/hooks.json` invokes it; a live headless dogfood run (`docs/dogfood-v0.1.0.md`); `claude plugin validate` in CI; CI on Node 22 and 24 on Ubuntu and macOS; `test/release.test.mjs` keeps the three version fields, this changelog and the README config reference in sync; README rewrite with a config reference, hook table and release checklist.

### Changed

- `guard-paths` deny reasons now say that a project config can add protected paths but can't remove the built-in ones. In the dogfood run the agent told the user to remove `.env` from `protectedPaths`, which has no effect.
- The marketplace manifest has a description, and `plugin.json` declares that the plugin reaches no network hosts, which clears the `claude plugin validate` warnings for both manifests. The version lives only in `plugin.json` (and `package.json`), not in the marketplace entry.
- The README's private-repo install notes: they now cover git credentials (an SSH agent key, or `gh auth setup-git`), `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`, auto-update being off by default, and the manual update commands.

[Unreleased]: https://github.com/rajitharx/jj-harness/compare/harness--v0.4.0...HEAD
[0.4.0]: https://github.com/rajitharx/jj-harness/compare/harness--v0.3.1...harness--v0.4.0
[0.3.1]: https://github.com/rajitharx/jj-harness/compare/harness--v0.3.0...harness--v0.3.1
[0.3.0]: https://github.com/rajitharx/jj-harness/compare/harness--v0.2.0...harness--v0.3.0
[0.2.0]: https://github.com/rajitharx/jj-harness/compare/harness--v0.1.1...harness--v0.2.0
[0.1.1]: https://github.com/rajitharx/jj-harness/compare/harness--v0.1.0...harness--v0.1.1
[0.1.0]: https://github.com/rajitharx/jj-harness/releases/tag/harness--v0.1.0
