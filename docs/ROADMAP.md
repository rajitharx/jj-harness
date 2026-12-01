# Roadmap

Each step is a checklist. When a step is done, tick its boxes, set its status, and add an entry to the [completion log](#completion-log) with what shipped, how it was verified, and any changes from the sketch.

Status key: ⬜ not started · 🟡 in progress · ✅ done

| # | Step | Status |
| - | ---- | ------ |
| 0 | Scaffold and design sketch | ✅ |
| 1 | Core runtime: config and hook dispatch | ✅ |
| 2 | Guardrails | ✅ |
| 3 | Quality loop | ✅ |
| 4 | Workflow skills | ✅ |
| 5 | Agents | ✅ |
| 6 | Dogfood and release | ✅ |
| 0.1.1 | Post-0.1.0: doc fixes and gate notices | ✅ |
| 0.2.0 | Monorepo and .NET support in `harness-init` | ✅ |
| stats | `harness stats`: per-session metrics and verification coverage | ✅ |
| cap | Fit Claude Code's 10,000-character hook-string cap | ✅ |
| guards | Close the cheapest guard gaps (`allowPaths`, stdin scripts, nested `.git`) | ✅ |
| 0.3.0 | Release `stats`, `cap` and `guards`; fix stale README monorepo limitation | ✅ |
| docker-tests | `harness-init` warns about .NET tests that need Docker | ✅ |
| dogfood-monorepo | Dogfood the gate, agents and skills on a real monorepo (finished last) | ✅ |
| second-runner | `harness-init` warns about a second JavaScript test runner | ✅ |
| 0.3.1 | Release the two `init` warnings, with review follow-ups | ✅ |
| roadmap-plan | Plan the remaining steps and record open decisions; fix stale README limitations | ✅ |
| guard-redirects | Close the `bash -`, redirect and literal `\n` bypasses of piped-script checks | ✅ |
| session-scope-gate | Stop gate checks only the session's changes, including mid-session commits | ✅ |
| monorepo-gaps | Workspace globs, inherited root tool dependencies and solution-style `tsconfig.json` | ✅ |
| escape-tracking | Link later reverts, fix-ups, CI failures and review findings to the gate pass that covered the change | ✅ |
| 0.4.0 | Release `guard-redirects`, `session-scope-gate`, `monorepo-gaps`, `escape-tracking` and the final dogfood fixes | ✅ |

## 0. Scaffold and design sketch ✅

- [x] Plugin manifest and marketplace entry (`.claude-plugin/`)
- [x] One hook entry point (`hooks/run.mjs`) and policy registry (`hooks/policies/index.mjs`)
- [x] Stub modules, skills, agents and templates with `not implemented` bodies
- [x] CI workflow, MIT license, README
- [x] Design rationale (`docs/design/rationale.md`)
- [x] `CLAUDE.md` describing the repo rules and the task workflow (branch → implement → document → PR → separate reviewer → squash-merge)

## 1. Core runtime: config and hook dispatch ✅

- [x] `lib/config.mjs`: find the project root, read `.harness/config.json`, validate it, merge it over the defaults, freeze the result
- [x] `lib/harness.mjs`: `runHook` runs each policy and fails open on crashes or bad verdicts; `mergeVerdicts` turns verdicts into Claude Code's hook JSON for each event
- [x] `hooks/run.mjs`: survives bad stdin and unexpected errors, and always exits 0
- [x] Tests: `test/config.test.mjs`, `test/harness.test.mjs`, `test/run.test.mjs`

## 2. Guardrails ✅

- [x] `guard-bash`: deny `rm -rf` on root, home, `.`/`..` or bare globs; force-push (`--force`, `-f`, `--force-with-lease`, `+refspec`, or a plain force-push while on main) to main/master, and deleting main/master; piping a download into a shell (`curl … | sh`, `bash <(curl …)`, `sh -c "$(curl …)"`); `DROP`/`TRUNCATE` sent to a database client; `mkfs`, `dd of=/dev/…`, `chmod -R … /` and fork bombs; plus `config.blockedCommands`. Rules are one table, checked over a quote-aware parse of the command, including heredocs, substitutions and nested `bash -c`/`eval` strings
- [x] `guard-paths`: deny Edit/Write/MultiEdit/NotebookEdit on `config.protectedPaths` (zero-dependency glob matching relative to `config.root`; `**/` patterns also match absolute paths outside the root)
- [x] Tests: tables of commands and paths that must be denied, and ones that must be allowed, plus an end-to-end `run.mjs` deny

## 3. Quality loop ✅

- [x] `lib/verify.mjs`: the one way to run a `verify.*` command. `{files}` is replaced with the shell-quoted, root-relative changed files (stage skipped when there are none); `format` without `{files}` gets the path appended; other commands run as written. Runs through the shell in `config.root` with `CI=1` and a timeout that kills the process group
- [x] `format-on-edit`: after Edit/Write/MultiEdit, run `verify.format` on the edited file (30 s limit); silent on success, failure tail as context, never blocks
- [x] `verify-gate`: on Stop, if the tree differs from HEAD (`git status --porcelain`), run lint, typecheck and test (related files only where the command uses `{files}`), each limited by `stopGate.timeoutSec`; block with the stage, command and output tail; skip re-runs when the changed-file fingerprint matches the last pass; give up after `stopGate.maxAttempts` consecutive blocks per session (`stop_hook_active` alone never bypasses it)
- [x] `session-context`: branch, dirty files (first 10), verify commands with the `{files}` note, the last 40 lines of `.harness/progress.md`, and a `harness-init` hint when there's no config; about 2 KB at most
- [x] Hook timeouts in `hooks.json`: Stop 900 s, PostToolUse 60 s
- [x] Tests for each policy against real temp git repos, including the loop guard, fingerprint, per-session attempts, timeouts and fail-open paths

## 4. Workflow skills ✅

- [x] Per-command file filters: a `verify.*` entry is a string or `{ "run": "<cmd>", "files": ["**/*.ts"] }`, validated and normalized to one shape in `lib/config.mjs`. `runStage` narrows the changed files to the filter before substitution and skips the stage when none match; a `{dirs}` placeholder gives the changed files' directories (`.` or `./dir`). The glob matcher moved to `lib/glob.mjs`, shared with `guard-paths`
- [x] `lib/detect.mjs`: `detectProject(root)` proposes related-only, file-filtered commands per stack, so the Stop gate checks only related tests: node (npm/pnpm/yarn/bun; `vitest related`, `jest --findRelatedTests`, `node --test {files}`; eslint `--no-warn-ignored` or biome; prettier or biome format; `tsc --noEmit`), python (uv/poetry; `pytest --testmon` or `pytest {files}` on test files; `ruff check`/`ruff format`; mypy or pyright), go (`go test {dirs}`, `go vet {dirs}`, `gofmt -w`, golangci-lint), rust (`rustfmt --edition …`, `cargo clippy`, `cargo check`, no test command). Strict tools never see docs or config files
- [x] `bin/harness.mjs`: `init [--write] [--force-config]` (dry-run JSON proposal; writes the config, a marker block in `CLAUDE.md`/`AGENTS.md`, and `progress.md`; idempotent; never overwrites user content) and `verify [--all]` (lint, typecheck, test through `runStage` on the changed files)
- [x] `harness-init`: dry run, try each command once, ask about the notes, `init --write`, remind to commit
- [x] `plan`: explore, write `.harness/plans/<yyyy-mm-dd>-<slug>.md` (Goal, Constraints, Steps with verification, Risks, Out of scope), stop for approval
- [x] `verify`: run `bin/harness.mjs verify` and report the output exactly
- [x] `review`: send the diff to the `harness:reviewer` agent, verify each finding, rank by severity
- [x] `ship`: refuse on main/master, verify, stage by path but never protected files, conventional commit, push, `gh pr create` with the repo's template; never force-push or merge
- [x] `handoff`: append a short dated progress entry (Done, In progress, Next, Open questions, Gotchas)
- [x] Tests: `test/glob.test.mjs`, `test/detect.test.mjs`, `test/cli.test.mjs`, `test/skills.test.mjs`, plus filter and `{dirs}` cases in the verify, config, gate and session-context tests

## 5. Agents ✅

- [x] `reviewer` (`agents/reviewer.md`): tools `Read, Grep, Glob, Bash` only. Reads `CLAUDE.md`/`AGENTS.md`, reviews a diff or base ref for correctness, security, concurrency/resource, error-handling, test-gap and project-rule problems. Checks every finding against the code or reproduces it in a temp dir outside the repo, tags it CONFIRMED or PLAUSIBLE, drops what it can't support, and returns `blocking`/`should-fix`/`nit` findings (file:line, claim, why, evidence, fix), a "Checked and fine" list, the checks it ran (`bin/harness.mjs verify --base <base>` when given the plugin path; "nothing ran" reported as no checks executed) and `Verdict: approve | request changes`. Its prompt forbids any file or git-state change
- [x] `test-writer` (`agents/test-writer.md`): explicit tools `Read, Grep, Glob, Edit, Write, Bash`. Learns the runner, layout and nearest test's style; writes table-driven tests for happy, edge, error and regression cases; changes only tests and fixtures, and reports real bugs with the failing test instead of fixing code; no network, sleeps or fixed temp paths; runs only the related tests (`verify.test` with `{files}`, or the files it wrote) and reports the exact output and what it couldn't cover
- [x] `review` skill passes the base ref, diff commands, rules files and plugin path (with `verify --base <base>`) to `harness:reviewer`, re-verifies each finding, and reports by severity with the verdict; `review`, `ship` and `plan` offer `harness:test-writer` for untested behaviour
- [x] Tests: `test/agents.test.mjs` (frontmatter, documented fields only, reviewer has no editing tool, every `harness:<agent>` reference in skills resolves); the frontmatter parser moved to `test/helpers.mjs`
- [x] Step 4 follow-up: rustfmt's edition for `edition.workspace = true` comes from the workspace root's `[workspace.package]` (`lib/detect.mjs`)

## 6. Dogfood and release ✅

- [x] Official validation: `claude plugin validate .` passes with no errors; the marketplace description, marketplace `version` and `network.hosts` warnings are fixed, and CI runs the validator (it needs no credentials)
- [x] End-to-end hook test (`test/e2e.test.mjs`): one session through `hooks/run.mjs`, spawned exactly as `hooks/hooks.json` does, against a fixture git repo with stub verify commands
- [x] Live dogfood with `claude -p --plugin-dir`: three headless sessions in a temp fixture (guard-paths deny, format-on-edit plus the Stop gate, `/harness:verify` plus a live Stop block). Report in `docs/dogfood-v0.1.0.md`
- [x] Release readiness: `CHANGELOG.md`, the `plugin.json` and `package.json` versions agree and the marketplace entry carries no version (`test/release.test.mjs`), CI on Node 22/24 × Ubuntu/macOS, README rewrite with a config reference checked against `lib/config.mjs`
- [x] Release checklist (README, "Release checklist"): `claude plugin tag` creates `harness--v0.1.0`, then `gh release create --verify-tag`. Tagging and the release are done by the orchestrator after this PR merges, not in this branch

## Post-0.1.0 ✅

Release 0.1.1: the PR #6 review's doc fixes and a visible Stop gate.

- [x] README release checklist: say what `claude plugin tag` checks (the marketplace version is compared only when the entry sets one, which ours doesn't; a dirty tree or an existing tag is refused)
- [x] `docs/ROADMAP.md` step 6: `plugin.json` and `package.json` agree, and the marketplace entry carries no version
- [x] README Quickstart: `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` described as the host-marketplace docs do (adding an `owner/repo` marketplace already falls back to HTTPS; `/plugin` installs and updates don't)
- [x] `{ kind: "notice", text }` verdict: `mergeVerdicts` maps notices to the top-level `systemMessage` on every event, joined, capped at 1,000 characters, alongside any block or context; an empty notice fails open as an invalid verdict
- [x] `verify-gate` notices: a pass lists each configured stage as ✓ or skipped with the changed-file count; all skipped says "no checks ran"; the fingerprint skip stays silent; give-up, deadline, unsaved-counter and unreadable-counter allows say so
- [x] Tests: table-driven mapping, combination, capping and invalid-notice cases in `test/harness.test.mjs`; notice content, skipped stages, nothing-ran, silent paths and every allow-without-pass notice in `test/verify-gate.test.mjs`; `systemMessage` on the passing, give-up and unreadable-counter Stops in `test/e2e.test.mjs`
- [x] Release 0.1.1: `plugin.json` and `package.json` bumped, `CHANGELOG.md` entry with compare links on the `harness--v<version>` tags

---

## 0.2.0: Monorepo and .NET support ✅

- [x] Detect stacks in the root's immediate subdirectories and in `apps/*`, `packages/*`, `services/*`, alongside or instead of the root (stdlib only)
- [x] .NET detection (`*.sln`, `*.slnx`, `*.csproj`) with `dotnet test`, flagged in `notes` as a full-suite command for the user to confirm
- [x] Per-package commands: `cwd` on a verify entry and arrays of entries per stage (schema extension, rationale recorded in `docs/design/rationale.md`); `lib/config.mjs` stays the only module that knows the schema; README config table and defaults block in sync
- [x] `harness-init` skill: reports the detected packages, asks which the Stop gate should check (`init --packages`), checks each command once
- [x] Tests: monorepo fixture (two npm apps and a .NET project), single-stack (no regression) and empty repo, plus `cwd` runtime, gate, session-context and CLI cases
- [x] README quickstart and `init --write` output mention `/reload-plugins` for a plugin installed mid-session

## stats: `harness stats`: per-session metrics ✅

- [x] `lib/metrics.mjs`: the only module that knows `.harness/state/metrics.jsonl`, its v1 schema and rotation (1 MiB, keep the newest half); fail open; never records command text, output, file contents, env values or paths
- [x] `runHook` records one generic entry per policy run; `verify-gate` and `format-on-edit` record their detail (stages, files checked, outcome, durations)
- [x] `lib/stats.mjs`: pure aggregation (verification coverage, caught, gate outcome, guard denies)
- [x] `stats [--session <id> | --last | --since <date|7d|24h>] [--json]` command, exit codes as `verify`
- [x] `skills/stats/SKILL.md` (`/harness:stats`)
- [x] Tests: `metrics`, `stats`, CLI, e2e, `runHook` fail-open
- [x] README "Stats" section, CHANGELOG, rationale ("no single effectiveness %", next step: escape tracking)

## cap: hook-string cap ✅

- [x] `runHook` caps reasons and context at 9,500 characters (was 16 KB)
- [x] Test: cap, marker and the at-limit boundary in `test/harness.test.mjs`
- [x] CHANGELOG (Unreleased → Fixed) and rationale follow-up ticked

## guards: close the cheapest guard gaps ✅

- [x] `guard-bash` checks the text piped (`echo`/`printf`) or here-stringed into a shell that reads stdin
- [x] `allowPaths` config key (validated in `lib/config.mjs`) exempts exact paths from `protectedPaths`; `guard-paths` honours it
- [x] `**/.git/**` added to the default protected paths
- [x] Tests, README config table and defaults block, `ship` skill's protected list, CHANGELOG, rationale

## docker-tests: .NET tests that need Docker ✅

- [x] `harness-init` notes a .NET test project that references Testcontainers, and names the test projects that don't
- [x] Table-driven fixtures: `.sln`, `.slnx`, lone project, no-note cases, paths outside the directory

## dogfood-monorepo: gate, agents and skills on a real monorepo ✅

The open items run last, after `guard-redirects`, `session-scope-gate`, `monorepo-gaps` and `escape-tracking`, so they cover the final code.

- [x] `harness-init` dry run on a .NET and Node monorepo
- [x] Format-on-edit and the Stop gate against real changes
- [x] `harness:test-writer`, `/harness:review` (with `harness:reviewer`), `/harness:verify`, `/harness:stats`, `/harness:plan`, `/harness:handoff`
- [x] `/harness:ship` (headless; it opened this step's own PR)
- [x] `/harness:harness-init` as a skill (headless)
- [x] The hooks, `stats`, `review`, `verify`, `plan`, `handoff` and both agents in an interactive session, driven by the implementing agent through a pseudo-terminal, not used by a person (`harness-init` and `ship` ran headlessly only)

## second-runner: a second JavaScript test runner ✅

- [x] `harness-init` notes a `test` script that starts a runner other than the proposed one
- [x] Table-driven fixtures, including no-note cases and a timed case

## 0.3.1: release the `init` warnings ✅

- [x] Linear `node --test` detection; no watching script suggested; a script's own `--test` ignored
- [x] .NET: quoted or skipped file names, no absolute entries, the solution read only inside its directory
- [x] Version, changelog and README

## roadmap-plan: plan the remaining steps ✅

- [x] A table row and a checklist for `guard-redirects`, `session-scope-gate`, `monorepo-gaps` and `escape-tracking`; `dogfood-monorepo` marked to finish last
- [x] README "Known limitations" matches the `guards` step and lists the bypasses found in review; doubled comma in the hooks table fixed
- [x] README Quickstart describes the repository as public
- [x] Rationale: the two open questions recorded as decided by default; the order of the next steps

## guard-redirects: close the piped-script bypasses ✅

- [x] A shell given `-` still reads stdin: `echo 'rm -rf /' | bash -` is blocked
- [x] Redirects on the shell aren't read as its script file: `… | sh 2>&1`, `… | bash > log`, `… | bash 2>/dev/null` and `… | bash &> log` are blocked, as is a redirect before a here-string (`bash 2>&1 <<< 'rm -rf /'`)
- [x] A literal `\n` in `printf` or `echo -e` text separates commands: `printf 'true\nrm -rf /' | bash` and `echo -e 'true\nrm -rf /' | bash` are blocked, as is `echo` without `-e` (zsh and some `sh` expand it)
- [x] Table-driven must-block and must-allow cases (a real script file with a redirect, such as `echo x | bash script.sh > log`, stays allowed); README, the `guards` known gaps, CHANGELOG and rationale

## session-scope-gate: check only the session's changes ✅

- [x] `session-context` (SessionStart) saves a per-session snapshot of the dirty set and `HEAD` under `.harness/state/`, with enough per file to notice a later edit to an already dirty one
- [x] A later SessionStart in the same session (resume, compact) keeps the first snapshot
- [x] `verify-gate` checks only what changed since the snapshot: working-tree changes made in the session and files committed mid-session; untouched earlier uncommitted work is left out
- [x] Decide and test what counts when `HEAD` moves by a branch switch, pull, rebase or reset
- [x] A missing or unreadable snapshot falls back to today's behaviour (working tree vs `HEAD`) and never blocks by itself
- [x] The pass fingerprint accounts for the session's scope, so a mid-session commit can't be skipped as unchanged
- [x] Table-driven tests against temp git repos; README, CHANGELOG and rationale

## monorepo-gaps: workspaces, root dependencies and solution tsconfig ✅

- [x] Find packages from workspace globs: `pnpm-workspace.yaml`, `package.json` `workspaces`, Cargo `[workspace] members` and `go.work` (stdlib only), including packages deeper than the current layout reaches
- [x] Packages inherit the root's tool dependencies (e.g. eslint only in the root `devDependencies`), not just lockfiles and tool configs
- [x] Solution-style `tsconfig.json` (`references`): propose a typecheck that checks the referenced projects (such as `tsc -b`) without writing files into the tree, or say in `notes` why none is proposed
- [x] Table-driven fixtures, including single-stack and current monorepo layouts (no regression); README, CHANGELOG and rationale

## escape-tracking: what got past the gate ✅

- [x] Record enough at each gate pass to find the covered change later (today's fingerprint hashes paths, mtimes, sizes and commands, so it can't be matched to a commit)
- [x] Link later reverts and fix-up commits (`git log`) to the pass that covered the change
- [x] Link failing CI runs and review findings on the PR (`gh`) to the same pass
- [x] Network access stays out of the hooks; where `gh` runs, `network.hosts` in `plugin.json` and the privacy rules are updated to match
- [x] `stats` shows escapes beside coverage, says when a source couldn't be read, and still gives no single effectiveness percentage
- [x] Table-driven tests with stub `git` history and `gh` output; README, CHANGELOG and rationale

## 0.4.0: release ✅

- [x] Version 0.4.0 in `plugin.json` and `package.json`; the marketplace entry sets none
- [x] CHANGELOG: `[0.4.0]` with the behaviour changes first, an empty Unreleased heading and updated compare links
- [x] README version references, tag example and "Known limitations" checked against the code
- [x] ROADMAP and rationale
- [x] `npm test` and `claude plugin validate .` pass

## Completion log

### Step 0: Scaffold and design sketch (2026-11-21)

**Shipped:** the plugin layout and a stub for every module. Private repo created at `rajitharx/jj-harness`.
**Verified:** `test/registry.test.mjs` checks that `hooks.json` and the policy registry name the same events.
**Decision:** a plugin plus a per-project config file, instead of copying a template into each repo. See the rationale doc.

### Step 1: Core runtime (2026-11-21)

**Shipped**
- `loadConfig(cwd)` walks up to the nearest directory containing `.harness/` or `.git`, validates every field (verify keys, string arrays, regexes, `stopGate` types), drops empty verify commands, and returns a deep-frozen config. Malformed files throw `ConfigError`.
- `runHook(event, input)` loads the config. If the config is invalid, it logs that and uses the defaults, which keeps secret protection on. It then runs the event's policies in parallel and turns the verdicts into Claude Code's JSON output:
  - **PreToolUse:** any block → `permissionDecision: "deny"` with all reasons joined
  - **PostToolUse:** block → `decision: "block"`; context → `additionalContext`
  - **Stop:** block → `decision: "block"`; context is dropped, because Stop has no context channel
  - **SessionStart:** blocks and context are both shown as `additionalContext`
- Fail open: a policy that throws or returns a malformed verdict is logged to stderr and counted as allow. Unknown events are ignored. `run.mjs` exits 0 even on bad stdin.

**Verified:** `npm test` gives 25/25 passing (config defaults, root discovery, merging, freezing, 8 rejection cases, verdict merging for each event, the fail-open paths, and spawning the entry point).

**Changes from the sketch**
- `HookResult.exitCode` is always `0` (it was `0 | 2`). Claude Code reads stdout JSON only on exit 0, and JSON can carry reasons and context for each event, so exit code 2 isn't needed.
- `HarnessConfig` gained `root`. Path guards and session context need the project root, and only the config module knows how to find it.
- `runHook` takes an optional third argument, `{ policies, log }`, used only by tests. It's the smallest way to test merging without exporting internals.
- Project `protectedPaths` **add to** the defaults instead of replacing them, so a project can't accidentally turn off `.env` protection. `templates/config.json` now starts with an empty list, so the defaults aren't listed twice.

**Known gap:** the five policies were stubs that throw. Step 2 implemented `guard-bash` and `guard-paths`. The step 3 policies (`format-on-edit`, `verify-gate`, `session-context`) still log a "not implemented" line to stderr on their events and allow the action.

### Step 2: Guardrails (2026-11-21)

**Shipped**
- `guard-bash` (PreToolUse, Bash only): one `RULES` table of `{ scope, test, reason }`. A small quote-aware parser splits the command into pipelines (on `&&`, `||`, `;`, `&`, newlines, parentheses) and segments (on `|`). It attaches heredoc bodies to the command that reads them, records command substitutions (`$(…)`, backticks, `<(…)`), and strips wrappers (`sudo`, `env`, `VAR=x`, `nohup`, `nice`, `timeout <n>`, `xargs`, …). Rules run on the raw command, on each pipeline or on each segment, whichever the check needs. Substitutions, `bash -c "…"`, `eval "…"` and heredocs fed to a shell are checked recursively. It blocks:
  - `rm` with recursive and force flags in any spelling, on `/`, `/*`, `~`, `~/`, `$HOME`, `*`, `.*`, `.`, `..`, `../..`, `./*`, `../*`, `$PWD`, `$(pwd)`, including `echo / | xargs rm -rf` (`rm -rf node_modules dist` is allowed)
  - `git push` with `--force`, `-f`, `--force-with-lease` or `+refspec` to `main`/`master` (including `HEAD:main` and `refs/heads/main`). With no refspec or a `HEAD` destination, the current branch is read from `<root>/.git/HEAD`, following a worktree's `gitdir:` file; if it can't be read, the push is allowed. Force-pushes to other branches are allowed
  - deleting main/master on the remote (`git push origin :main`, `--delete main`)
  - downloads piped or substituted into a shell (`curl … | sh`, `| sudo bash`, `/bin/bash <(curl …)`, `bash -lc "$(curl …)"`, `eval "$(curl …)"`, `source <(curl …)`); quoted mentions such as `echo "bash <(curl …)"` and `curl … | jq` and `| python3 -m json.tool` are allowed
  - `DROP DATABASE|SCHEMA|TABLE`, `TRUNCATE` and Mongo `dropDatabase()` when the same pipeline invokes psql, mysql, mariadb, sqlite3, sqlcmd or mongosh, including SQL passed in a heredoc
  - `mkfs*`, `dd of=/dev/…` (except `/dev/null`, stdout, stderr), `chmod -R` on `/`, fork bombs
  - any `config.blockedCommands` regex; the reason names the pattern

  Each reason has the form ``Blocked `<command>`: <why>. <safer alternative>``.
- `guard-paths` (PreToolUse, Edit/Write/MultiEdit/NotebookEdit): resolves the path against `cwd` (expanding a leading `~`), makes it relative to `config.root`, and matches it against `config.protectedPaths` with a private glob-to-RegExp compiler (`**`, `*`, `?`, wildcards match dot-files, case-insensitive because macOS and Windows filesystems are). For paths outside the root, only `**/` patterns apply, matched against the absolute path, so `~/.ssh/id_ed25519` is caught. The reason names the matched pattern.
- `hooks.json`: the PreToolUse matcher now includes `NotebookEdit`, so `guard-paths` sees notebook edits.

**Verified:** `npm test` gives 197/197 passing after review round 2 (141/141 at first push, 191/191 after round 1). That covers 83 must-block and 49 must-allow commands, 14 must-block and 8 must-allow paths, current-branch force-pushes against fixture repos (plain `.git` and a worktree `gitdir:`, plus detached and unreadable HEAD), a linear-time check on 200 KB commands, glob-semantics and outside-the-root cases, `blockedCommands`, and an end-to-end `run.mjs PreToolUse` deny for `rm -rf /`.

**Changes from the sketch**
- Dropped "`git reset --hard` on shared branches" from `guard-bash`. It only touches the local working tree and branch (the reflog can recover commits), it has no remote target to check, and it's a common, legitimate command for agents. A project can still add it to `blockedCommands`.
- Added `dd`, `mkfs`, `chmod -R /` and fork-bomb rules, and `--force-with-lease` to main counts as a force-push.
- The glob matcher is private to `guard-paths` instead of `lib/glob.mjs`, because nothing else needs it yet.
- `.envrc.example` is allowed on purpose: the default patterns are `.env` and `.env.*`, and `.envrc…` has no dot after `.env`.

**Review follow-ups (from the PR #1 review)**
- `hooks/run.mjs` sets `process.exitCode` instead of calling `process.exit()`, so stdout over 64 KB isn't cut off on macOS pipes. `mergeVerdicts` caps block reasons and context at 16 KB with a `…[truncated]` marker. A spawned-`run.mjs` test with a reason over 64 KB checks that stdout parses.
- `package.json` `engines.node` is `>=22` (the test glob needs Node 21+); `CLAUDE.md` and the rationale say Node ≥22.
- `normalize` rejects a `block` with an empty or whitespace-only reason (fails open as an invalid verdict).
- `loadConfig` rejects unknown `stopGate` keys.
- Added tests for context-only PreToolUse output and SessionStart blocks shown as context.

**Review round 1 (PR #2)**
- Heredoc bodies are attached to the command that reads them, so `psql <<EOF … DROP TABLE … EOF` and `psql "$DATABASE_URL" <<'SQL' … SQL` are blocked. A heredoc fed to a shell (`bash <<EOF`) is checked as a nested command.
- The download-into-shell check is now a segment rule on the parsed command. The shell is matched by basename (`/bin/bash`), `-c` may be part of a flag cluster (`-lc`), and `<(…)`, `$(…)` and backticks are recognised as substitutions. Raw-string regexes are gone, so quoted mentions (`echo "run: bash <(curl …)"`, commit messages) are allowed.
- A force-push with no refspec or a `HEAD` destination uses the current branch from `.git/HEAD`. The read is in a small `readCurrentBranch(root)` helper, happens lazily, and fails open.
- Deleting main/master (`:main`, `--delete`, `-d`) is blocked.
- The fork-bomb regex is anchored with a lookbehind, so it runs in linear time. A 200 KB single token took about 20 s before.
- `timeout <n>`, `nice`, `nohup`, `stdbuf` and `xargs` wrappers are stripped. `echo /` or `printf` piped into `xargs rm -rf` is checked. `../..`, `.*`, `../*`, `$PWD` and `$(pwd)` are dangerous rm targets.
- guard-paths matches case-insensitively (`.ENV`, `server.KEY`), and an in-root directory named `..foo/` counts as inside the root.

**Review round 2 (PR #2)**
- Fixed a round-1 regression. The parser read `<<<` (a here-string) as a heredoc and dropped the quoted SQL, so `mysql -u root <<< "DROP DATABASE prod"` got through. `<<<` is now one token and the word after it stays in the command. `mysql <<<`, `psql <<<` and `psql -c … <<<` are blocked; `grep foo <<< "DROP TABLE"` is still allowed. `npm test`: 197/197 passing.

**Known gaps**
- The guards are best-effort pattern matching, not a sandbox. Obfuscation gets past them: variables such as `$DIR` (only the literal `$PWD`/`$(pwd)` forms are caught), aliases, base64, and scripts written to a file and then run.
- SQL in files isn't visible: `psql -f drop.sql` and `psql < drop.sql` are allowed.
- The SQL rule treats a whole pipeline as one unit, so it can give false positives, e.g. `cat schema.sql | grep -v "DROP TABLE" | psql` is blocked.
- The current branch comes from `config.root`. A push after `cd` into another repo, or a `push.default` that targets a different upstream, can be judged against the wrong branch.
- `.git` inside submodules or other repos isn't protected, because the default is `.git/**`, not `**/.git/**`.
- The defaults block `.env.example` (it matches `.env.*`), and because project `protectedPaths` only extend the defaults, a project can't unblock it. Open question: a future `allowPaths` setting, or excluding `.env.example`/`.env.sample`/`.env.template` by default. `.envrc` isn't protected by default.
- Case-insensitive path matching also applies on case-sensitive Linux filesystems. That's slightly over-protective, but safe.
- A script piped or here-stringed into a shell isn't checked as a nested command: `echo 'rm -rf /' | bash` and `bash <<< "rm -rf /"` are allowed. Only heredocs fed to a shell, `bash -c`, `eval` and substitutions are re-parsed. (Raised in the PR #2 review.)

### Step 3: Quality loop (2026-11-21)

**Shipped**
- `lib/verify.mjs` (private helper): `runStage(name, config, files, { timeoutMs })` returns `{ ok, skipped, output, command, exitCode, timedOut }`. It owns the `{files}` placeholder: substitution with shell-quoted, root-relative paths (plain paths stay unquoted for readability), skipping a `{files}` stage when no files changed, and appending the path for `format`. Commands run through the shell in `config.root` with `CI=1`, in their own process group so a timeout SIGKILLs the whole tree. Output is kept as a 64 KB tail. It never throws.
- `lib/git.mjs` (private helper): `changedFiles(root)` parses `git status --porcelain=v1 -z --untracked-files=all -- .`. Renames use the new path, deleted files are flagged, and paths are relative to `config.root` even when it's a subdirectory of the repo. `currentBranch(root)` runs `git rev-parse --abbrev-ref HEAD`.
- `verify-gate` (Stop): allows when disabled, when no lint/typecheck/test is configured, or when nothing changed. Otherwise it fingerprints the changed files (path, mtime, size) plus the gate commands, and allows without running if that matches the last pass. It then runs lint → typecheck → test with `{files}` = changed, non-deleted files outside `.harness/`, and stops at the first failure with a `block` that names the stage, the exact command, why it failed (exit code or `timed out after Ns`), the last 8 KB of output, and "fix it, the gate will re-run (attempt n of max)". A full pass saves the fingerprint and resets the session's attempt count. After `stopGate.maxAttempts` consecutive blocks for one `session_id`, it allows, logs "gave up after N attempts" and resets the count, so the next turn gets a fresh budget. If git fails, it logs and allows.
- State: `<root>/.harness/state/verify-gate.json` (`{ fingerprint, attempts: { [sessionId]: n } }`), read and written only by `verify-gate`. Writes are atomic (temp file + rename), a corrupt file is treated as empty, and at most 20 sessions are kept. Creating `.harness/state/` also writes a `.gitignore` containing `*`.
- `format-on-edit` (PostToolUse): Edit/Write/MultiEdit on an existing file inside the root runs `runStage("format", config, [file], { timeoutMs: 30000 })`. Success is silent; failure returns context with a 1.5 KB tail. It never blocks.
- `session-context` (SessionStart): branch; `Dirty files (n)` with the first 10 (deleted ones marked) or "Working tree: clean"; the verify commands with the `{files}` note and a reminder about the Stop gate; the last 40 lines of `.harness/progress.md` (capped at 1.2 KB); and a `/harness:harness-init` hint when `.harness/config.json` is missing. Git lines are dropped when git fails. The whole block is capped at 2 KB.
- Config: `stopGate.timeoutSec` (integer ≥ 1, default 300) in `lib/config.mjs` and its typedef. `hooks.json`: Stop `timeout` 900, PostToolUse `timeout` 60.
- Docs: the `{files}` convention in the README config example (with a related-test command) and in `templates/CLAUDE.md`; `timeoutSec` in `templates/config.json`.

**Verified:** `npm test` gives 237/237 passing. New tests:
- `test/verify.test.mjs`: placeholder tables; quoting of spaces, quotes, `$`, backticks and `;`, checked by a command that echoes its argv; skips; format appending; non-zero exit; CI and cwd; timeout kill; output tail.
- `test/verify-gate.test.mjs`, against real temp git repos: clean tree; disabled; no commands; a failure reason with stage, command and tail; stage order; the 8 KB cap; a pass and then no re-run, proven with a counter file; re-runs after an edit, an add and a delete; a command change invalidating the fingerprint; the maxAttempts give-up and reset; `stop_hook_active` not bypassing; per-session counts; a pass resetting the count; `{files}` getting modified, added, renamed and untracked files but not deleted or `.harness/` ones; skipping on deletions only; `timeoutSec`; not a git repo; a corrupt state file.
- `test/format-on-edit.test.mjs`, `test/session-context.test.mjs`, `timeoutSec` config cases, and an end-to-end `run.mjs` SessionStart context plus Stop block.

**Changes from the sketch**
- **Related tests only.** The sketch ran the full lint, typecheck and test on Stop. The user decided the gate runs only tests related to the changed files, built as one mechanism: the `{files}` placeholder in any `verify.*` command. Commands without it run as written (right for typecheck), and `format` appends the path. This settles the rationale's open question.
- **`stopGate.timeoutSec`** (new config key, default 300) bounds each stage. A timed-out stage is a failure that says so.
- **"Tree changed" means the working tree vs HEAD**, from `git status`, not "changed this session". It's stateless and also sees changes made through Bash.
- **Fingerprint and state file.** So an unchanged tree doesn't re-run the checks on every stop, a pass stores a fingerprint in `.harness/state/verify-gate.json`. It's computed after the run, so files the checks touch don't force another run, and it includes the gate commands, so editing them re-runs the gate.
- **Loop guard.** The sketch said "respect `stop_hook_active`". The bound is the per-session attempt counter instead, and `stop_hook_active` alone doesn't bypass the gate. Giving up resets the counter, so the next turn is gated again.
- `.harness/` files aren't passed to `{files}`, because they're never lint or test input. They still count as changes for the fingerprint.
- Two small private helpers, `lib/verify.mjs` and `lib/git.mjs`, so format-on-edit, verify-gate and session-context share one way to run commands and one `git status` parser.

**Review round 1 (PR #3)**
- **Loop guard fails open when state can't be saved (blocking).** Before, a read-only `.harness/` or a directory at `.harness/state/verify-gate.json` kept the attempt count at 0, so the gate blocked forever. Now `writeState` reports failure, and a failing stage whose count can't be saved allows (logged). As a backstop, a continuation (`stop_hook_active: true`) with an unreadable state file allows without running. Tests cover both repros (the chmod case is skipped as root) and the backstop.
- **Leading `-` in file names (blocking).** `-rf`, `--x=1` or `--config=evil.js` reached `eslint {files}` as options. `pathArg` in `lib/verify.mjs` prefixes such paths with `./` before quoting, for both `{files}` and the format append. Table rows cover it alone and combined with spaces, quotes and `$(…)`, and an argv-echo run checks them end to end.
- **Overall deadline.** One Stop gets 840 s in total (below the 900 s hook timeout in `hooks.json`). Each stage runs with `min(stopGate.timeoutSec, remaining)`, and once the deadline passes the gate allows and logs. `runStage` also catches SIGTERM, SIGINT and SIGHUP while a stage runs, kills the stage's process group, and re-raises the signal. A test SIGTERMs a parent process running a stage with a background grandchild and checks that both are gone (and fails if the handler is removed).
- **`.gitignore` whenever missing.** `.harness/state/.gitignore` is written whenever it's missing, not only when the directory is created.
- **Defaults in `lib/config.mjs` only.** The duplicate `?? 300` in `lib/verify.mjs` is gone. The format limit is a new validated top-level key, `formatTimeoutSec` (integer ≥ 1, default 30), in the typedef, `templates/config.json` and the README. `runStage` defaults to `formatTimeoutSec` for `format` and `stopGate.timeoutSec` for the other stages.
- `npm test`: 246/246 passing.

**Known gaps**
- "Changed files" includes edits the user made before the session, and anything else uncommitted, so the gate can block on someone else's work in progress.
- A change committed mid-turn no longer counts as changed, so the gate doesn't check it.
- The fingerprint uses mtime and size, so a change that keeps both (rare, e.g. a tool that restores mtimes) isn't noticed, and a `touch` without a content change triggers a re-run.
- Related-test quality depends on the tool. `vitest related` and `jest --findRelatedTests` follow imports; other stacks need approximations (step 4). ~~`{files}` lists every changed file, including docs and config, so commands must tolerate non-source paths.~~ Resolved in step 4: a command's `files` filter keeps docs and config files away from strict tools, and `harness-init` proposes filters for every stack.
- The overall 840 s deadline keeps the gate inside the 900 s hook timeout, and SIGTERM/SIGINT/SIGHUP to the hook kill the running stage's process group. A SIGKILL to the hook can't be caught, though, so a stage would then outlive it.
- If the state file can't be written, the gate never blocks: it fails open rather than risk an unbounded loop. The checks still run and the failure is logged to stderr.
- Quoting is POSIX-shell quoting. On Windows (`cmd.exe`), file names with spaces or quotes may not survive.

### Step 4: Workflow skills (2026-11-21)

**Shipped**
- **File filters and `{dirs}`** (`lib/verify.mjs`, `lib/config.mjs`). A `verify.*` entry is a string or `{ "run", "files" }`. `lib/config.mjs` validates both (only `run` and `files` keys; `run` a string; `files` a non-empty array of non-empty globs) and normalizes every entry to `{ run, files? }`, so `runStage` and the policies see one form. `buildCommand` narrows the changed files to the filter, then substitutes `{files}` (quoted paths) and `{dirs}` (unique parent directories, `.` for the root and `./dir` otherwise, quoted) in one pass, so a file name containing `{dirs}` is never substituted twice. A placeholder command with no matches is skipped, as is `format` with no matches and a whole-project command whose filter matches nothing. `stageFiles(changed)` (drop deleted and `.harness/` files) and `CHECK_STAGES` moved here so the gate and the CLI share them. `session-context` prints each command's filter.
- **`lib/glob.mjs`**: the glob-to-RegExp compiler from `guard-paths`, unchanged in behaviour (`**`, `*`, `?`, dot-files, case-insensitive), plus a compiled-pattern cache and `matchGlob(path, globs)`.
- **`lib/detect.mjs`**: `detectProject(root) → { stacks, verify, notes }`. It reads root-level files only; no network, no commands.
  - Node: the package manager from the lockfile (pnpm → `pnpm exec`, yarn → `yarn`, bun → `bunx --no-install`, else `npx --no --`; see review round 1). Tools come from `dependencies`/`devDependencies`, config files and `scripts`. Test: vitest, then jest, then `node --test {files}` on node's default test-file patterns (with a note), else no test command and a note. Lint: eslint (`--no-warn-ignored` with a flat config; left out, with a note, for a legacy `.eslintrc` only), else biome. Format: prettier (`--write --ignore-unknown`), else biome. Typecheck: `tsc --noEmit` when `tsconfig.json` exists. Workspaces get a note.
  - Python: runner from `uv.lock`/`poetry.lock`. `pytest --testmon` when pytest-testmon is a dependency, else `pytest {files}` on `**/test_*.py`/`**/*_test.py` with a note. `ruff check --force-exclude {files}` and `ruff format --force-exclude`. mypy (`mypy .`) or pyright when configured. Dependencies are matched as whole names, so `pytest-cov` isn't `pytest-testmon`.
  - Go: `go test {dirs}`, `go vet {dirs}` (typecheck), `gofmt -w`, `golangci-lint run {dirs}` when `.golangci.*` exists, all filtered to `**/*.go`.
  - Rust: `rustfmt --edition <edition from Cargo.toml, default 2021>` (review round 1), `cargo clippy`, `cargo check`, filtered to `.rs`/`Cargo.toml`/`Cargo.lock`; no test command, and a note to ask the user.
  - **Several stacks:** the primary stack is the first, in the order node, python, go, rust, that yields any command. The others are listed in `notes` with the commands they would use. They aren't merged because one verify entry has one command and one filter, so it can't say "eslint on `.ts`, ruff on `.py`".
- **`bin/harness.mjs`** (new public surface; exports `COMMANDS`, `SUBCOMMANDS` and `main`):
  - `init`: prints `{ root, stacks, config, notes, changes }` as JSON and writes nothing. `init --write` creates `.harness/config.json` (`templates/config.json` with the detected `verify`). An existing config is left alone (`kept`), and the `CLAUDE.md` block then describes that config; `--force-config` replaces it. It creates `CLAUDE.md` from `templates/CLAUDE.md`, or inserts/replaces only the `<!-- harness:start -->`…`<!-- harness:end -->` block in an existing one, keeping everything outside byte for byte. It does the same for an `AGENTS.md` pointer to `CLAUDE.md`, and creates `.harness/progress.md` if it is missing. It plans every change first and writes nothing if any file is `refused` (broken markers, or an invalid existing config without `--force-config`). Re-running it reports `unchanged`.
  - `verify [--all]`: runs lint, typecheck and test through `runStage` on `stageFiles(changedFiles(root))`, or with `--all`, on every tracked file that still exists plus untracked new files. It prints `ok`, `FAILED` with a 4 KB tail, or `skipped` with the reason for each stage, then `passed`, `failed (…)` or `nothing ran`. Exit codes: 0, 1 on a failed check, 2 on a usage, config or git error.
- **Skills**: all six rewritten as real instructions (see the checklist). `harness-init`, `verify` and `ship` call `node "<skill base dir>/../../bin/harness.mjs" …` and say that the base directory is given at load time.
- **Templates**: `templates/CLAUDE.md` has the harness section between markers, with `{{verify.*}}` filled with each command and its filter, or "not configured".
- `PROGRESS_PATH` is now exported from `lib/config.mjs`, so session-context and the CLI share it.

**Verified:** `npm test` gives 306/306 passing (246 before this step), in about 7 s. New tests:
- `test/glob.test.mjs`: a semantics table.
- `test/detect.test.mjs`: 17 fixture projects built in temp dirs. They cover npm, pnpm, yarn and bun; vitest, jest and node:test; flat and legacy eslint; biome; prettier; tsc; uv, poetry and pip with pytest, testmon, ruff, mypy and pyright; go with and without golangci; rust; two multi-stack cases; an invalid `package.json`; and no stack. Every proposal must pass `validateConfig`, no test command may be full-suite, and the filters are checked.
- `test/cli.test.mjs`: spawns the CLI against temp git repos. Cases: the dry run writes nothing; `--write` is idempotent; marker-block merging into an existing CRLF `CLAUDE.md` with no trailing newline, keeping the bytes before and after the block; refusing broken markers; keeping or `--force-config`-replacing an existing config; an invalid existing config; `verify` exit codes 0, 1 and 2; filters; `nothing ran`; and `--all`.
- `test/skills.test.mjs`: every skill directory has a `SKILL.md` whose frontmatter `name` matches and whose `description` is real, and there's no stub text. Every `bin/harness.mjs <sub>` a skill mentions must be in the CLI's `SUBCOMMANDS`. `ship` must list every default protected path, taken from `defaultConfig`.
- Filter and `{dirs}` tables in `test/verify.test.mjs`; object-form accept and reject cases in `test/config.test.mjs`; a gate test showing that a docs-only change never reaches filtered stages; and session-context filter output.

**Changes from the sketch**
- **Object form of `verify` entries.** This wasn't in the step 3 sketch; it's what makes `{files}` safe in real projects. Strings still work and mean "no filter".
- **A filter on a whole-project command** (no placeholder) also gates it: `tsc --noEmit` with a `.ts` filter doesn't run when only docs changed. The brief only required skipping placeholder commands.
- **`{dirs}`** uses `.` for the root directory instead of `./`, which `go test` accepts reliably.
- **`lib/glob.mjs`**, `lib/detect.mjs` and `bin/harness.mjs` are new modules. `buildCommand` now takes the normalized entry instead of a string.
- **Monorepos**: first stack with commands, others in notes (not merged), for the reason above.
- **Small safety additions to the commands in the brief**: `npx --no --` (never download a missing tool from inside the gate; the `--` was added in review round 1), `--passWithNoTests`, `--ignore-unknown` for prettier, `--no-errors-on-unmatched` for biome, and `--force-exclude` for ruff (otherwise excluded files passed by name get linted).
- **`init --write` with an existing, different config keeps it** and still writes the other files, instead of failing. That makes "edit the config, re-run init to refresh the `CLAUDE.md` block" work, and keeps re-runs idempotent. It refuses (writing nothing) only when the existing config is invalid or the markers are broken.
- **`verify` runs every stage** and reports each one, rather than stopping at the first failure like the gate does. `--all` also includes untracked new files.
- `templates/CLAUDE.md` puts the harness section inside markers, so the same block can be merged into an existing `CLAUDE.md`.

**Known gaps**
- pytest without pytest-testmon runs only changed test files, not the tests of changed source files. The same applies to `node --test`. `go test {dirs}` doesn't test packages that import a changed package.
- Rust has no related-test mode, so no test command is proposed. The user has to choose one, and `cargo test` would run the whole suite on every stop.
- Detection reads the root directory only. In a monorepo it doesn't look into workspace packages, and only one stack's commands are proposed.
- `mypy .` checks the whole tree, which can be slow or pick up vendored code. The skill's "try each command" step is where that gets noticed.
- Skills can't be unit-tested beyond their structure (frontmatter, CLI subcommands, the protected-path list). Whether an agent follows them is checked only by dogfooding (step 6).
- `review` depends on the `reviewer` agent, which is still a stub until step 5. (Done in step 5.)
- `verify --all` passes every tracked file on one command line. A very large repo can hit the OS argument limit.
- File filters match case-insensitively, like `protectedPaths`, so `**/*.ts` also matches `A.TS`.
- `bunx --no-install` is taken from the Bun docs (`bunx [flags] <package> [args]`). It isn't executed in the tests, because Bun isn't installed where they run.
- rustfmt also formats the out-of-line modules that the edited file declares (`mod x;`), so editing `lib.rs` still reformats most of the crate. In a workspace, the edition comes from the root `Cargo.toml`, so a member with a different edition needs its own `rustfmt.toml`.
- A crate that uses `edition.workspace = true` was formatted with rustfmt edition 2021 instead of the workspace edition: the regex didn't match that key, and in a member crate the `[workspace.package]` table lives in a parent `Cargo.toml` that detection never read (raised in the PR #4 review). **Fixed in step 5**: see that entry.
- `ship` lists the default protected paths in its text. `test/skills.test.mjs` keeps that list in sync with `lib/config.mjs`, but the skill can't read the merged list from the CLI.

**Review round 1 (PR #4)**
- **npx swallowed the tools' flags (blocking).** npm reads `--no` as an option that takes a value, so `npx --no tsc --noEmit` passed `--noEmit` to npm. On npm 11.12.1 that meant:
  - `tsc` emitted `.js` files into the user's tree while the gate reported ok
  - `prettier --write` printed the result instead of writing it
  - `jest --findRelatedTests --passWithNoTests` became plain `jest <paths>`
  - eslint lost `--no-warn-ignored`

  Detection now generates `npx --no -- <tool> …`. A new test in `test/detect.test.mjs` puts stub `tsc`, `jest`, `vitest`, `eslint` and `prettier` binaries in a temp project's `node_modules/.bin` (each prints its argv as JSON). It generates the config with `detectProject`, runs typecheck, test, lint and format through `runStage` and real `npx`, and asserts that each stub got every flag. The test is skipped when `npx` isn't on PATH. It fails with the old `npx --no` form. The README example and the expected strings are updated.
- `init --write` output: the action column is padded to 10 characters, so `unchanged` no longer runs into the path (`unchanged.harness/config.json`). There's an assertion for it.
- Bun: `bunx --no-install` (from the Bun docs: flags go before the package name), so the gate never downloads a missing tool.
- Rust format: `rustfmt --edition <edition>` on the edited file instead of `cargo fmt -- <file>`, which reformatted the whole crate. The edition is read from `Cargo.toml` (default 2021), and a new fixture case covers that.
- `npm test`: 308/308 passing (306 before this round).

### Step 5: Agents (2026-11-21)

**Shipped**
- **`agents/reviewer.md`**. Frontmatter: `name`, `description` (when to use it, and that it never edits), `tools: Read, Grep, Glob, Bash`. The prompt covers:
  - **Inputs**: a diff or base ref, the changed files, the intent, focus areas and the plugin path. With none of these it finds the base itself, and it stops on an empty diff.
  - **Read-only rules**: no file changes and no git command that changes state, the index or the tree. Scratch files go only in a `mktemp -d` dir outside the repo. Checks that would modify the repo are described, not run.
  - **Process**: read `CLAUDE.md`/`AGENTS.md`, read each hunk in context (function, callers, tests), then the checklist (correctness, security, concurrency and resources, error handling, tests, project rules). Every candidate is verified: CONFIRMED if reproduced, PLAUSIBLE if reasoned from the code, dropped if unsupported. It runs `node "<plugin>/bin/harness.mjs" verify --base <base>` (review round 1) when given the plugin path, or else the project's test command for the affected files. No style nits unless the rules ask.
  - **Output contract**: numbered findings `[blocking|should-fix|nit] file:line — claim (CONFIRMED|PLAUSIBLE)` with why it matters, evidence and a fix; "Checked and fine"; "Checks run"; `Verdict: approve | request changes`; "No findings." when there are none.
- **`agents/test-writer.md`**. Frontmatter: `name`, `description`, `tools: Read, Grep, Glob, Edit, Write, Bash`. Process:
  - learn the conventions from `CLAUDE.md`, `.harness/config.json`, the manifest and the nearest existing test;
  - plan happy, edge, error and regression cases;
  - write table-driven or parameterized tests in the file the project would use;
  - change only tests and fixtures, never weaken existing tests, and use no network, sleeps or fixed temp paths;
  - run only the related tests (`verify.test` with the placeholder replaced, or else the runner on the written files);
  - fix wrong tests, but stop and report real bugs with the failing output.

  Output: files, command, exact result, bugs found, and what it couldn't cover.
- **`skills/review/SKILL.md`** now passes the reviewer the base ref and diff commands, the changed files and intent, the rules files (`CLAUDE.md`/`AGENTS.md`), the plugin path (for `verify`) and focus areas. It re-verifies each returned finding (keeping CONFIRMED only if its own check agrees), and reports blocking, then should-fix, then nit, with evidence, the checks run, the verdict and the raised/dropped counts. The severity names now match the agent's (`should-fix` replaced "important"/"minor"). It offers `harness:test-writer` for test-gap findings. `ship` (after verify) and `plan` (steps whose Verify is a new test) each got a one-line mention of `harness:test-writer`.
- **`lib/detect.mjs`** (step 4 follow-up from the PR #4 review): the Rust edition no longer comes from a regex over the whole `Cargo.toml`. A small table-aware reader (`cargoTables`) takes `[package] edition`. For `edition.workspace = true` or `edition = { workspace = true }`, it reads `[workspace.package] edition` from the workspace root: the same manifest, the `package.workspace` path, or else the nearest parent `Cargo.toml` with a `[workspace]` table, which is how Cargo finds it. A virtual manifest uses its own `[workspace.package]`. Keys in other tables (`[target.'cfg(..)'.dependencies]`, `[[bin]]`) are ignored. The note says where the edition came from, and the default stays 2021.
- README: an Agents section (what each does, its tools, and use through `/harness:review` or directly as `@agent-harness:reviewer`).

**Verified:** `npm test` gives 327/327 passing (308 before this step), in about 7 s. New tests:
- `test/agents.test.mjs` (8 tests):
  - the shipped agent set;
  - per agent: `name` equals the file name, a real `description`, only fields Claude Code documents for plugin agents, no stub text, and a non-trivial prompt;
  - the reviewer has an explicit `tools` list with none of Edit, Write, MultiEdit or NotebookEdit;
  - the test-writer has Read, Edit, Write and Bash;
  - the reviewer's prompt contains the output-contract markers;
  - every `harness:<name>` reference in any `skills/**/SKILL.md`, found by scanning, resolves to an `agents/<name>.md`. The test also asserts that the scan finds `harness:reviewer`, so it can't pass vacuously;
  - a unit case showing the scanner skips `/harness:<skill>` commands and `<!-- harness:start -->` markers.
- `test/detect.test.mjs`: an 11-case `RUST_EDITIONS` table:
  - no edition;
  - `[package]` edition, which wins over `[workspace.package]`;
  - a root package with `edition.workspace = true`;
  - a virtual workspace;
  - a member inheriting from a parent, in both key forms;
  - a non-workspace middle `Cargo.toml` being skipped;
  - `package.workspace` overriding the nearest parent;
  - an inheriting member with no workspace;
  - decoy `edition` keys in other tables.

  The member, inline-form and decoy cases fail on the old regex.
- The frontmatter parser moved from `test/skills.test.mjs` to `test/helpers.mjs` (now CRLF-tolerant), and both tests share it.

**Changes from the sketch**
- **Frontmatter checked against the docs** (code.claude.com/docs/en/sub-agents and plugins/components, fetched 2026-11-21). Only `name`, `description` and `tools` are used. The docs say an omitted `tools` "inherits every tool available to subagents", so:
  - the reviewer keeps an explicit read-only list;
  - the test-writer also gets an explicit list, rather than omitting `tools`, so it doesn't inherit WebFetch/WebSearch (its prompt forbids network access), the Agent tool or MCP tools. Least privilege costs nothing here.

  `model` is left unset so the user's subagent model order applies. `disallowedTools` would be redundant next to an allowlist. `permissionMode` and `hooks` are ignored for plugin agents, so they aren't used. The test pins the fields to the documented plugin-agent set, because Claude Code silently ignores unknown fields.
- **The step 4 sketch** said the test-writer runs tests "through `bin/harness.mjs verify`". It runs the `verify.test` command on the files it wrote instead. `verify` takes no file arguments, and it tests every changed file, which includes unrelated work in the tree. The reviewer runs `verify --base <base>` with the diff's base ref (added in review round 1). Plain `verify` sees only uncommitted work, so on a committed branch it checked nothing.
- **Severity names** in the `review` skill changed from blocking/important/minor to `blocking`/`should-fix`/`nit`, to match the agent's contract.
- **Detection now reads a parent `Cargo.toml`** for Rust workspace members. Until now it read root-level files only. The read is bounded: the walk stops at the first `[workspace]` manifest or the filesystem root, and files are only read.

**Known gaps**
- Agent prompts can only be tested for structure (frontmatter, fields, tools, contract markers, references), not behaviour. Whether the reviewer verifies findings or the test-writer leaves production code alone is checked only by dogfooding (step 6).
- The reviewer's "read-only" is partly enforced and partly instruction. The tool list removes Edit, Write and NotebookEdit, but `Bash` can still write files or run `git commit`. Only its prompt forbids that (plus the harness guards, which block destructive commands and protected paths but not ordinary writes). `disallowedTools` can't narrow Bash to read-only commands: per the docs, an entry like `Bash(git push *)` removes the whole tool.
- The test-writer's "only test files" rule is also instruction-only. Nothing stops an Edit to production code.
- `cargoTables` is a line-based subset of TOML: no multi-line strings or arrays. That's enough for `edition` and `workspace` keys, but it isn't a TOML parser. A package with no `edition` gets rustfmt 2021, as before, although Cargo's own default for a missing edition is 2015.
- A workspace member's edition is found only when `harness-init` runs in that member. Running it at the workspace root still proposes one edition for every member.

**Review round 1 (PR #5)**
- **The reviewer's checks ran on nothing (blocking).** The review skill passes the plugin path, so the reviewer ran `bin/harness.mjs verify`. But `verify` took its files from `git status` only. On a committed branch with a clean tree (the skill's main case, `git diff <base>...HEAD`) it checked 0 files, printed `verify: nothing ran` and exited 0, so the branch's lint, typecheck and related tests never ran. With unrelated uncommitted work, it checked that instead. Fixes:
  - **`verify --base <ref>`** (also `--base=<ref>`). `changedFiles(root, base?)` in `lib/git.mjs` is now the one changed-file source for the gate, `verify` and `verify --base`. With a base, it adds `git diff --name-status -z --relative <base>...HEAD` to the working-tree changes. Renames give the new path and deletions are marked deleted, so `stageFiles` drops them. The working tree wins for a path in both.
  - `<base>...HEAD` diffs from the merge base, so commits on the base after the branch point don't count.
  - Bad input exits 2 with a `verify --base: …` message: a ref starting with `-` (refused before git sees it), an unknown ref, a ref with no common ancestor, a missing or repeated value, and `--all` together with `--base`.
  - The CLI's flag parser now supports options that take a value (`COMMANDS[sub].options`).
  - **"nothing ran" can't pass for a pass.** The line now reads `verify: nothing ran (no check executed; not a pass)`. `--help`, the header comment, the README and the `verify` skill state the exit codes: 0 passed or nothing ran, 1 failed, 2 error.
  - The reviewer agent and the review skill must report "nothing ran" as "no checks executed", never as passing.
  - **Callers use `--base`.** The reviewer and the review skill run `verify --base <base>` with the diff's base ref, and plain `verify` only for staged or uncommitted-only reviews. The `verify` skill explains `--base` for committed branches. `ship` verifies before committing, so it now runs `verify --base <base branch>`, which checks the branch's earlier commits as well as the work about to be committed.
  - The sentence in "Changes from the sketch" that claimed the reviewer's `verify` covered the changed files is corrected.
- **TOML comments** (non-blocking): `stripComment` cuts at the first `#` outside a quoted string, instead of requiring whitespace before it. `edition = "2018"#old` now reads as 2018, and `name = "a#b"` keeps its `#`.
- Tests:
  - `test/cli.test.mjs` adds 4 tests:
    - committed branch, clean tree and a failing `verify.test`: `--base main` and `--base=main` exit 1 and name the stage, while plain `verify` prints nothing ran and exits 0;
    - `{files}` gets only the branch's files (rename to the new path, deleted file excluded, commits on `main` after the branch point excluded), then the union with working-tree edits, untracked files and an uncommitted deletion;
    - a project root in a repo subdirectory;
    - exit 2 for each bad-input case above, plus an orphan-branch base.
  - `test/skills.test.mjs` now checks every `--flag` that a skill or the reviewer passes to `bin/harness.mjs <sub>` against `COMMANDS`. It also asserts that `review` and `ship` use `verify --base` and explain "nothing ran". `test/detect.test.mjs` adds a `"2018"#old` row.
- `npm test`: 334/334 passing (327 before this round).

### Step 6: Dogfood and release (2026-11-21)

**Shipped**
- **Official validation.** `claude plugin validate .` (Claude Code 2.1.330) reported three warnings and one plugin-directory warning, no errors. Fixed:
  - marketplace: no description → `metadata.description` added. The entry has no `version` (review round 1 removed the one first added): the version lives in `plugin.json` only. `.claude-plugin/marketplace.json` now passes `--strict`;
  - "Hosts not declared" → `plugin.json` declares `"network": { "hosts": [] }`: nothing in the plugin makes network calls.

  Accepted: `CLAUDE.md at the plugin root is not loaded as project context` (it's this repo's development guide, which must stay at the root) and the informational `ICON_MISSING` directory check (the plugin isn't submitted to the public directory).
- **CI runs the validator.** `npm install @anthropic-ai/claude-code` plus `claude plugin validate` works with an empty `HOME` and no credentials (checked locally with `env -i`). A separate `validate` job pins `@anthropic-ai/claude-code@2.1.330` and runs `claude plugin validate .` (errors fail) and `claude plugin validate --strict .claude-plugin/marketplace.json`. The `test` job is a matrix of Node 22 and 24 on `ubuntu-latest` and `macos-latest`, running `npm test` only.
- **`test/e2e.test.mjs`** (4 tests, about 3.5 s). Each hook is fired as Claude Code fires it: the `hooks.json` entry whose matcher accepts the tool, its exact command through a shell with `CLAUDE_PLUGIN_ROOT` set, the hook's own timeout, and realistic input (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`, `tool_response`, `source`, `stop_hook_active`). The fixture is a real git repo whose verify commands are node stubs that log their arguments outside the repo. One session:
  1. SessionStart: the context names the branch, `Dirty files (1): docs/notes.md` and each verify command with its filter; the output is exactly `{ hookSpecificOutput: { hookEventName, additionalContext } }`.
  2. PreToolUse: `rm -rf /` and Write `.env` → `permissionDecision: "deny"` with the three expected keys; Edit `src/a.js` → `{}`; no stub runs.
  3. PostToolUse Edit `src/a.js` → `{}`, and the log is exactly `format ["src/a.js"]`.
  4. Stop with a failing related test → exactly `{ decision: "block", reason }`. The reason names the test stage, `Command: node stubs/test.mjs src/a.js`, the stub's output and `Attempt 1 of 2`. Lint and test each got `["src/a.js"]`: not `docs/notes.md` (filtered), not `src/b.js`/`src/c.js` (unchanged).
  5. Fix, continuation Stop → `{}`; Stop again → `{}` with no new stub run.

  Plus: `maxAttempts` (block, block, give up with `gave up after 2 attempts` on stderr and nothing run, then a fresh budget on the next turn); `stop_hook_active` with a corrupt state file (allow without running, then a non-continuation Stop blocks and rewrites the counter); and a project with no config (init hint, `.git/config` still protected, gate allows).
- **Live dogfood** (`docs/dogfood-v0.1.0.md`): three `claude -p --plugin-dir … --include-hook-events --output-format stream-json` sessions in a temp fixture repo with stub commands, $0.20 in total. All four hooks fired with the expected JSON; `/harness:verify` loaded and ran the CLI; the Stop gate blocked a real session, which then fixed the file.
- **Dogfood fix**: `guard-paths` reasons now say that a project config can add protected paths but can't remove the built-in ones. In session (a) the model told the user to remove `.env` from `protectedPaths`, which does nothing. `test/guard-paths.test.mjs` asserts the sentence for every blocked path.
- **Release files**: `CHANGELOG.md` (Keep a Changelog, `0.1.0 - 2026-11-21` covering steps 0–6). `test/release.test.mjs` (4 tests): the `plugin.json` and `package.json` versions are equal and the marketplace entry sets none; the changelog has a dated entry for that version; the README's `<!-- config-defaults -->` JSON block deep-equals `defaultConfig()` from `lib/config.mjs`; and the README config table lists exactly the config keys (verify stage names read from `validateConfig`'s own error, so `lib/config.mjs` stays the only owner of the schema).
- **README rewrite**: what it is, quickstart (marketplace install with git credentials for the private repo, or `claude --plugin-dir`), `/harness:harness-init`, config reference table and defaults, related-tests-only behaviour, a hook table, skills and agents, known limitations (linking this log) and development plus a release checklist.

**Verified**
- `npm test`: 342/342 passing (334 before this step: +4 e2e, +4 release; the guard-paths change adds assertions, not tests), in about 7 s.
- `claude plugin validate .`: `✔ Validation passed with warnings`, exit 0, with the one accepted `CLAUDE.md` warning and the informational icon check. `claude plugin validate --strict .claude-plugin/marketplace.json`: `✔ Validation passed`.
- Live sessions: (a) `.env` write denied by guard-paths, no file created; (b) `src/b.js` created, `format ["src/b.js"]` then `lint`/`test ["src/b.js"]`, Stop `{}`; (c) `/harness:verify` ran `bin/harness.mjs verify`, reported `verify: failed (test)` verbatim, the Stop gate blocked with the test command and output, the agent fixed `src/c.js` and re-ran `verify: passed`. The session then hit `--max-turns 4` before its final Stop.
- `claude --plugin-dir . plugin details harness`: 6 skills, 2 agents, 4 hooks, about 835 always-on tokens.
- `claude plugin tag --help`: it creates a `{name}--v{version}` tag, so this release is `harness--v0.1.0`.

**Changes from the sketch**
- The sketch said "tag `v0.1.0`". `claude plugin tag` creates `harness--v0.1.0` (the `{name}--v{version}` format), and it validates `plugin.json` against any version the marketplace entry declares, so that's the tag the checklist uses. Tagging and `gh release create` are done by the orchestrator after the merge, not in this branch.
- The sketch planned `/harness:review` with the real reviewer and a `harness:test-writer` run. They weren't run: the live run was capped at three sessions, and those went to the hooks and one skill. The agents are confirmed to load (`init.agents` lists both); their behaviour is the first follow-up.
- `plugin.json` gained `network.hosts: []`, and `marketplace.json` gained `metadata.description`, both from the validator. The task asked for `marketplace.json` to carry `0.1.0` too; the host-marketplace docs say not to set `version` in both places (plugin.json silently wins), so it doesn't (review round 1).

**Known gaps**
- Agents and five of the six skills are loaded but not exercised live (see above).
- The final "allow" after a live fix wasn't observed in session (c) because of `--max-turns 4`; `test/e2e.test.mjs` covers it.
- The marketplace install path (`/plugin marketplace add rajitharx/jj-harness`) wasn't tested; it needs git credentials for the private repo.
- `claude plugin validate .` can't run with `--strict` in CI while the dev `CLAUDE.md` sits at the plugin root. Moving the plugin into a subdirectory would fix it, but changes the marketplace `source` and every path.
- The CI validator is pinned to 2.1.330 and needs a manual bump.
- Windows remains untested; CI covers Ubuntu and macOS.

**Review round 1 (PR #6)**
- **Private-repo install notes (blocking).** The README claimed that background auto-updates need `GITHUB_TOKEN`/`GH_TOKEN` in the environment. The host-marketplace docs (code.claude.com/docs/en/plugins/host-marketplace) say a token alone doesn't authenticate the background check: it works only through a credential helper. They also say auto-update is off by default for a third-party marketplace. The Quickstart now says:
  - clones use the user's git credentials: an SSH key in `ssh-agent`, or `gh auth login` plus `gh auth setup-git`;
  - on machines without a GitHub SSH key, set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` (documented on that page: `/plugin` installs and updates don't fall back to HTTPS without it);
  - auto-update is off by default and is turned on under `/plugin` → Marketplaces;
  - to update by hand, run `/plugin marketplace update jj-harness`, or `claude plugin marketplace update jj-harness` then `claude plugin update harness@jj-harness`.

  The claim appeared only in the README. The CHANGELOG records the correction.
- **No `version` on the marketplace entry.** The same page says "Don't set `version` in both `plugin.json` and the marketplace entry" (plugin.json wins without warning). The entry's `version` is removed. `claude plugin validate .` still passes, `--strict` on `marketplace.json` still passes, and `claude plugin tag --dry-run` still gives `harness--v0.1.0` from plugin.json. `test/release.test.mjs` now checks that `package.json` equals `plugin.json` and that the marketplace entry has no `version`.
- The release checklist uses `gh release create … --verify-tag`, so a missing tag fails instead of being created from `main`.
- `npm test`: 342/342 passing (342 before this round; one release test changed, none added).

### 0.1.1: Doc fixes and gate notices (2026-11-21)

**Shipped**
- **Doc fixes from the PR #6 review.**
  - README release checklist: `claude plugin tag` (2.1.330 `--help`: "validating that plugin.json and any enclosing marketplace entry agree") compares versions only when the marketplace entry sets one, and ours doesn't. The checklist now says the tag takes its version from `plugin.json`, `test/release.test.mjs` keeps `package.json` in step, and the tool refuses a dirty tree or an existing tag unless `--force`. `--dry-run` on the 0.1.0 tree reported `Tag "harness--v0.1.0" already exists locally`, and on this branch before committing it refused the uncommitted changes. The `gh release create` line uses `harness--v<version>` instead of a fixed version.
  - Step 6 checklist: `plugin.json` and `package.json` agree, and the marketplace entry carries no version.
  - Quickstart: the `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` note now follows the host-marketplace docs (code.claude.com/docs/en/plugins/host-marketplace, "Grant access to a private marketplace" and "Serve users who have no git-host account"). For `owner/repo`, Claude Code probes `ssh -T git@github.com`. Adding the marketplace falls back to HTTPS when the probe or the SSH clone fails, and so does `claude plugin install` from a shell. `/plugin` installs in a session and plugin updates don't fall back, and the variable skips the probe.
- **`notice` verdict.** `Verdict` gains `{ kind: "notice", text }`. `mergeVerdicts` adds the notices to whatever the event-specific mapping returns as the top-level `systemMessage`, on every event. Notices are trimmed, joined one per line in policy order and capped at 1,000 characters. A notice whose text is not a non-blank string is an invalid verdict and fails open. The Stop comment now says why context stays dropped: Stop's `additionalContext` would continue the turn.
- **The gate tells the user what it did.** When it ran its stages and allows, `verify-gate` returns a notice:
  - pass: `harness: lint ✓ (1 file) typecheck ✓ test skipped`. Only configured stages are listed, and skipped ones as `skipped`. The count (added in review round 1; the first version counted every changed file) is what that stage's command was given after its `files` filter, and a whole-project stage has none;
  - every stage skipped: `harness: no checks ran (lint skipped test skipped)`, so it never reads as a pass;
  - gave up after `maxAttempts`; ran out of the overall deadline (naming the stage, and the stages that passed before it); the attempt counter couldn't be saved after a failure; the counter was unreadable on a continuation. Each ends with "allowed this stop". The stderr log lines are unchanged.

  It stays silent on the fingerprint skip (nothing changed since the last pass: the run that saved the fingerprint already sent its notice, and repeating it every turn would be noise), and where it looked at nothing: gate disabled, no gate commands, a clean tree, or not a git repo (a notice there would fire on every turn of a non-git project).

**Verified**
- `npm test`: 349/349 passing (342 before: +4 in `test/harness.test.mjs`, +3 in `test/verify-gate.test.mjs`, and the existing gate and e2e tests now assert the notices), in about 11 s.
  - `harness.test.mjs`: a table of every event with a notice alone and with a block, context or both (Stop still drops context but keeps the notice); joining, trimming and keeping notices out of `additionalContext`; the 1,000-character cap on one and on joined notices; `""`, blank, missing and non-string text failing open while another policy's notice survives.
  - `verify-gate.test.mjs`: a table of pass notices (all ran, filtered stage skipped, only configured stages, all skipped, deletions only); the silent fingerprint skip; the give-up, deadline (with and without earlier passes), unsaved-counter and unreadable-counter notices; silence when disabled, unconfigured, clean or not a repo.
  - `e2e.test.mjs`: the passing continuation Stop outputs exactly `{ "systemMessage": "harness: lint ✓ (1 file) test ✓ (1 file)" }` and the next Stop `{}`; the give-up and unreadable-counter Stops output only a `systemMessage`.
- **Live check** (Claude Code 2.1.330, `claude -p --plugin-dir . --model haiku --output-format stream-json --verbose --include-hook-events`, a temp fixture with `true {files}` lint and test, $0.005): the session wrote `src/b.js`, the Stop hook returned `{"systemMessage":"harness: lint ✓ test ✓ (1 changed file)"}` (the wording of the first version; both stages had no filter and got that one file), and Claude Code emitted `{"type":"system","subtype":"informational","content":"Stop says: harness: lint ✓ test ✓ (1 changed file)","level":"notice"}`. A non-blocking Stop's `systemMessage` does reach the user; the hooks reference doesn't say so for Stop specifically.
- `claude plugin validate .`: `✔ Validation passed with warnings`, exit 0. The two known warnings only: `CLAUDE.md at the plugin root is not loaded as project context`, and the plugin-directory `ICON_MISSING` check. `claude plugin validate --strict .claude-plugin/marketplace.json`: `✔ Validation passed`.

**Changes from the sketch**
- The notice verdict is the suggested shape. The hooks reference (code.claude.com/docs/en/hooks) lists `systemMessage` among the common output fields ("Warning message shown to the user") that every event accepts, and lists none of our four events among those that discard it, so one top-level mapping works for all of them. `suppressOutput` is documented as "Has no effect", so it isn't used. Stop's `hookSpecificOutput.additionalContext` exists but continues the conversation, which is wrong for a pass.
- The cap is 1,000 characters rather than the 16 KB used for agent text: a notice is a status line, and Claude Code shows hook strings over 10,000 characters only as a 2,000-character preview.
- The pass notice shows a per-stage count rather than the sketch's "related files" total: each stage reports the files its command was given after its `files` filter (`lint ✓ (1 file)`), and a whole-project stage shows none. The first version printed the number of changed files, which overstated what a filtered stage checked.
- **format-on-edit gets no notice.** A failure already reaches the agent as context next to the tool result, and a broken formatter would add a user notice to every edit. Not worth the noise.

**Review round 1** (PR #7 review: the notice's count was wrong)
- The notice said `(3 changed files)` when `src/a.ts`, `README.md` and `docs/x.md` changed but each stage, filtered to `src/**/*.ts`, received only `src/a.ts`. It now reports what each stage actually received: `harness: lint ✓ (1 file) typecheck ✓ test ✓ (1 file)`. A whole-project stage (no `{files}` or `{dirs}`) has no count; skipped stages stay `skipped`; when every stage was skipped it still reads `no checks ran (...)`.
- The number comes from one place: `planStage` in `lib/verify.mjs` (which `buildCommand` now wraps) returns `{ command, fileCount? }`, and `runStage` puts `fileCount` in its result for stages that ran with paths. The gate passes it through and doesn't recompute it. The `no changed files to pass: only deletions or .harness/` wording is gone: with nothing to pass, the `{files}` stages show `skipped`.
- Tests: `verify-gate.test.mjs` pass-notice table now covers the dropped-files case, a whole-project stage with and without a filter, a `{dirs}` stage and skipped stages; `verify.test.mjs` checks `fileCount` on `runStage` (files, dirs, whole-project, format, skipped) and `planStage`; the e2e expectation is `(1 file)` for each stage. README, CHANGELOG, rationale and the dogfood note use the new wording.
- `npm test`: 350/350 passing (349 before: +1 `runStage` test; the gate table gained cases and the e2e and gate expectations changed). `claude plugin validate .`: see the PR comment for the output.

**Known gaps**
- The gate's notices aren't shown to the model, so the agent's own summary can still say it didn't run the checks. The user now sees the line right after it.
- The hooks reference caps `additionalContext` and `systemMessage` at 10,000 characters; `runHook` still caps context at 16 KB (follow-up in the rationale).
- The live check covers headless `stream-json`. How the interactive TUI renders a Stop `systemMessage` wasn't observed.

### 0.2.0: Monorepo and .NET support (2026-11-21)

**Shipped**
- **Package detection** (`lib/detect.mjs`): `detectProject(root, { only })` analyzes the root and every package directory the same way. Packages are the root's immediate subdirectories and the children of `apps/`, `packages/` and `services/` that hold a manifest; dot directories, symlinks, `node_modules`, `bin`, `obj`, `dist`, `build`, `out`, `target`, `vendor`, `coverage`, `venv` and `__pycache__` are skipped, and more than 40 packages are capped with a note. The result gained `packages: [{ path, stacks }]` (the root is `.`). A repo with one stack at the root gets the same `stacks`, `verify` and `notes` as before. A package inherits its lockfile and eslint/prettier/biome configs from the root, which is how a pnpm workspace's apps get `pnpm exec`. A package of the same stack as the root is left out with a note (the root's commands already see its files), so a single-stack repo with a nested `docs/`, `e2e/` or `fuzz/` project, or a root solution with `src/` and `tests/` projects, keeps its old proposal; `--packages` can still add it.
- **.NET**: `*.sln`, `*.slnx` or `*.csproj` yields `dotnet test` filtered to `.cs`, `.razor`, `.cshtml`, `.csproj`, `.props` and `.targets`. When a directory has more than one solution or project (which fails with MSB1011) the command names one. Notes say that it is a full-suite command to confirm with the user, that `dotnet build` and `dotnet format --verify-no-changes` are optional and left out, and, when `global.json` selects the Microsoft.Testing.Platform runner, that `dotnet test` then takes `--solution`/`--project`.
- **Schema** (`lib/config.mjs`): a verify entry may have `cwd` and a stage may be an array of entries. `cwd` is validated (relative, no `..`, no backslash or drive) and normalized (`./apps//web/` becomes `apps/web`, `.` means none); an array of one is unwrapped and empty commands are dropped, so single-stack configs read exactly as before. `stageEntries` is the one accessor.
- **Runtime** (`lib/verify.mjs`): `planStage` scopes the changed files to `cwd`, makes them relative to it, then applies the filter and the placeholders; nothing under `cwd` skips the entry, even a whole-project command. `runStage` runs the entries in order in their directories, stops at the first failure, and gives the stage one time limit. Results carry `cwd` and `commands`, and `describeRun` prints `(in apps/web) npx …` in the gate's block message, format-on-edit's context and `verify`'s output. `session-context` and the `CLAUDE.md` block list every entry with its directory.
- **CLI**: `init --packages a,b` keeps only those packages (the root is `.`); the dry-run JSON has `packages`; `init --write` ends with a `/reload-plugins` reminder.
- **Skill and README**: `harness-init` reports the packages, asks which the gate should check, runs each command once in its own directory and asks about the .NET full-suite note. The README quickstart explains the `Unknown skill: harness:harness-init` error after a mid-session install.

**Verified**
- `npm test`: 416/416 passing (350 on `main`), in about 11 s.
  - `test/monorepo.test.mjs` (new): a detection table with the OnLah layout (two npm apps and a .NET project, no root manifest), a single-stack repo, an empty repo, `services/` and `packages/` children, deeper directories ignored, skipped and symlinked directories, root lockfile inheritance, a nested package, Rust fuzz crate and root-solution projects left out as covered by the root, and five .NET layouts (solution, `.slnx`, lone project, sln plus project, `global.json` runner); `only` and the 40-package cap; a `planStage` table for `cwd` (relative files, filters, `{dirs}`, whole-project commands, skips); `runStage` in each directory, in order, skipping, first failure, one time limit across entries, root and package entries mixed; the verify gate blocking with the package named; session context; and the CLI (`init`, `--packages`, `--write`, CLAUDE.md, empty repo, `verify`).
  - `test/config.test.mjs`: arrays, `cwd` and `stageEntries` (nine new invalid configs, five normalization cases). The two cases that said an array and `cwd` were invalid now say the opposite.
- The README defaults block is unchanged (`verify` defaults to `{}`), and `test/release.test.mjs` still checks it against `lib/config.mjs`.

**Changes from the sketch**
- There was no sketch for this. The decision between a generated shell loop and a schema extension is in the rationale ("Monorepos (0.2.0)"): schema, because splitting `{files}` per package in `sh` is untestable generated text.
- `files` globs under a `cwd` match paths relative to the package, not to the repo root. The task text said "scoped to that package's path"; the `cwd` does the scoping, and the globs stay the same `**/*.ts` as a single-stack repo so detection reuses them.
- `init --packages` was added so that "ask which packages the gate should check" can be answered by re-running detection, not by hand-editing arrays.
- The reload hint is in `init --write`'s output only. The CLI can't know whether the failing `Unknown skill` came first, so it is a plain reminder.

**Known gaps**
- Packages are found by directory layout, not from `pnpm-workspace.yaml`, `package.json` `workspaces`, Cargo or Go workspaces, so a package three levels deep (`libs/js/foo`) is missed.
- A root's tool dependencies (eslint in the root `devDependencies` only) aren't inherited by packages; only lockfiles and tool configs are.
- A solution-style `tsconfig.json` (Vite's `references`) gets `tsc --noEmit`, which checks nothing there; `tsc -b` would. No note about it yet.
- `dotnet test` was not run: no .NET SDK here, so the command's behaviour (MSB1011, the Microsoft.Testing.Platform flags) comes from documentation, not from a run. The first real use should be OnLah's backend.
- Not dogfooded in a live Claude Code session or on OnLah itself; the fixtures only reproduce its layout.

**Review round 1** (PR #8: should-fix findings)
- A single-stack root with any nested manifest was proposed as a monorepo with doubled commands (root node plus `e2e/package.json` linted twice; Rust root plus `fuzz/Cargo.toml`; a root solution with `src/` and `tests/` gave three `dotnet test` entries). That contradicted "the same proposal as before". Packages of the root's stack are now left out by default with a note, and explicit `--packages` still includes them (with a "may run twice" note). Tests: the node-plus-e2e, Rust-plus-fuzz, root-solution and mixed-stack cases in `test/monorepo.test.mjs`, and `--packages` keeping a covered package.
- Nits fixed: the 40-package cap no longer applies to an explicit `--packages` (it said "No package found" for `p45`), and `--packages ./` means the root. Not changed: note volume for very large repos.

**Review round 2** (PR #8: blocking)
- The left-out rule dropped packages under a bare workspace root (`{"private":true}` plus `packages/*`), leaving an empty proposal and a false note. A package is now covered only when the root proposes every stage the package would add. Tests: the bare-root and lint-only-root cases. The test count in this log said 367 for `main`; it is 350.

### stats: `harness stats` (2026-11-22)

**Shipped**
- **Metrics log** (`lib/metrics.mjs`, `lib/state.mjs`): `recordMetric` / `readMetrics` own `.harness/state/metrics.jsonl` (v1 lines with `ts`, rotation at 1 MiB keeping the newest half through temp file + rename, malformed and unknown-`v` lines skipped). Every function fails open (one short stderr line, nothing on stdout). Entries are rebuilt from a per-policy whitelist and strings are short identifiers, so command text, output, file contents, env values and paths can't be stored. `lib/state.mjs` (`ensureStateDir`) is now the one place that creates `.harness/state/` and its self-ignoring `.gitignore`; `verify-gate` uses it too.
- **Recording**: a Verdict may carry `metrics`; `runHook` records it (adding event, policy id and session) and is the only writer. `guard-bash` (allow, or deny with a stable rule id; `blockedCommands` is its own id), `guard-paths`, `format-on-edit` (`ok`/`failed`/`skipped`/`timeout`, ms), `session-context` and `verify-gate` (per-stage `configured`/`ran`/`result`/`filesChecked`/`ms`, fingerprint, changed-file count, outcome `pass`/`block`/`nothing-ran`/`gave-up`/`deadline`, attempt).
- **`stats [--session <id> | --last | --since <7d|24h|date>] [--json]`** (`lib/stats.mjs` is the pure aggregation and text renderer): verification coverage from the last gate run, stages, gate stops/blocks/final outcome, caught (blocks followed by a pass, by failed stage), formatter results, guard denies; totals plus per-session lines for `--since`. Exit 0 for a report or `stats: no data`, 2 for usage errors or an unreadable state dir. `skills/stats/SKILL.md` (`/harness:stats`).
- README "Stats" section (definitions, `--json` keys, privacy, known gaps), CHANGELOG, rationale ("Measuring the harness", next step: escape tracking).

**Verified**
- `npm test`: 468/468 passing (416 on `main`).
  - `test/metrics.test.mjs` (new): round trip, filters, malformed/unknown-`v` lines, rotation keeps the newest half as valid JSONL, unwritable state dir and log (no throw, one stderr line, nothing on stdout), the whitelist (a deny of a command with a fake token stores only the rule id), every guard-bash rule id.
  - `test/stats.test.mjs` (new): coverage table (`n/a`, `no checks ran`, lower bound, cap, rounding), caught counting, gate outcomes incl. gave-up and deadline, the human block (equal to the example in the task), multi-session `--since`, `--json` keys, `parseSince`.
  - `test/cli.test.mjs`: `stats` with no data, fixture data, `--session`, `--since`, a damaged log, nine bad-flag cases and an unreadable state dir (exit 2).
  - `test/e2e.test.mjs`: the replayed session now ends with `stats --json` (coverage 50%, one failure caught, one bash and one path deny) and checks the log holds no command text or paths; a second test runs the hooks with the log made unwritable and asserts identical output.
  - `test/harness.test.mjs`, `verify-gate`, `format-on-edit`, `guard-paths`, `session-context`: metrics emitted per outcome, nothing on silent paths, no paths or output.
- Existing policy tests compare verdicts without `metrics` (`bare()` in `test/helpers.mjs`).
- `claude plugin validate .` passes.

**Changes from the task**
- Recording uses the optional `metrics` field on the verdict (the task's allowed alternative), so `verify-gate` and `format-on-edit` don't call `recordMetric` themselves; `runHook` is the only writer. A `metrics` that isn't a plain object is ignored rather than invalidating the verdict.
- No `metrics.enabled` config key (the task said to avoid it).
- `changedFiles` in a gate entry is the files the stages can see (not deleted, not under `.harness/`), so coverage's denominator isn't inflated by files no check can look at.
- `unchanged` isn't recorded; neither are the two fail-open paths for an unreadable or unsaveable attempt counter (no outcome in the schema fits).
- `stats` times are UTC; a configured stage that was skipped reads `skipped` and an unconfigured one `not configured`.
- The `stats` row in the status table is labelled `stats`, not a version: the version wasn't bumped.
- The auto-resume launchd job was written but not loaded: the session that wrote it couldn't ask for the "yes" the task required.

**Known gaps**
- Coverage is a lower bound (no paths are stored, so it is the largest set any one stage checked).
- Escapes (problems found after the gate passed: CI, reviewers, reverts) aren't measured; that's the next step in the rationale.
- Only the Stop gate counts toward coverage; a manual `verify` isn't recorded. A `deadline` run that never reached a stage shows `0%` and `no checks ran`, which describes that run.
- Every guard check is recorded (allows too, as the task asked), so a very long session can pass 1 MiB and lose its oldest half, undercounting `caught`; recording also creates `.harness/state/` in projects without a config.
- Two concurrent hook processes can race on a rotation and lose a line; accepted for a local log.

**Review round 1** (PR #9, reviewer Hawkeye: no blockers, three should-fix)
- Coverage was overstated for a command that takes no paths but has a `files` filter or a `cwd` (`eslint .` filtered to `.ts` counted every changed file). `planStage` now also returns the root-relative paths a command covers, and `runStage` reports `checkedCount`, the distinct files covered across a stage's entries (overlapping entries count once). The gate records that as `filesChecked`. Tests: `runStage` `checkedCount` table, the gate's filtered whole-project case.
- After `gave-up` the last gate entry has every stage skipped, so coverage read `0% (no checks ran)` right after real checks. Coverage and stages now come from the last run that isn't a `gave-up` (the final outcome still is the last run's). Test: block, block, gave-up. This departs from the task's "LAST verify-gate entry"; recorded in the README and rationale.
- Volume and rotation: kept recording allows (the task asks for them); documented the trim and the state-dir side effect as known gaps rather than dropping data `stats` doesn't yet use.
- Nits fixed: `--since` rejects `2026-11-31` and reads an offset-less time as UTC; inherited names (`constructor`, `__proto__`) can't be policies or counter keys; a test ties each registered policy's function name to its metrics id. Not changed: the rotation race (documented).

### cap: hook-string cap (2026-11-23)

**Shipped:** `MAX_TEXT` in `lib/harness.mjs` is 9,500 (was 16 KB). Claude Code replaces `additionalContext` and `systemMessage` strings over 10,000 characters with a file path and a 2,000-character preview, so context between 10,000 and 16 KB reached the model only as that preview.
**Verified:** `npm test` 468/468 passing. `test/harness.test.mjs` checks the 9,500 cap on every event with the marker, plus text exactly at the limit left untouched.
**Changes from the sketch:** reasons (`reason`, `permissionDecisionReason`) use the same limit: the reference doesn't say whether they share the cap, and the verify-gate's longest reason (8 KB tail plus header) fits.
**Known gaps:** the cap is by character count, not bytes; session context for a very large monorepo can still reach it and is truncated with the marker. A gate block whose command lists many `{files}` can push the reason over the cap, and truncation then drops the closing "fix it, the gate will re-run" line; lowering the 8 KB output tail would avoid that.


### guards: close the cheapest guard gaps (2026-11-24)

**Shipped**
- `stdinScripts` in `guard-bash`: for a shell with no script file and no `-c`, the word after `<<<` and the text of an `echo`/`printf` directly before it in the pipeline (`-n/-e/-E` flags, `--`, a printf format and a trailing literal `\n` dropped; a redirect on the producer means nothing is piped) are checked as commands, recursively like `bash -c`.
- `allowPaths` (default `[]`): a path matching one of its globs is allowed before `protectedPaths` is consulted. Same glob rules (`**/` patterns also match outside the root).
- `**/.git/**` in the default protected paths. The block reason says `allowPaths` exists and the built-in patterns can't be removed.

**Verified:** `npm test` passes (see PR). New cases: 7 must-block and 5 must-allow commands in `test/guard-bash.test.mjs` (including `bash -c "…" <<< "rm -rf /"`, which stays allowed because `-c` ignores stdin); `allowPaths` and nested `.git` tests in `test/guard-paths.test.mjs`; two invalid-config cases; the README defaults block and the `ship` skill's list stay in sync by their existing tests.

**Changes from the sketch:** the sketch offered "an `allowPaths` setting or default exclusions"; the user chose `allowPaths`. It overrides every protected pattern, including the secrets defaults, if the project lists them: the README says to keep entries exact.

**Known gaps**
- Only `echo`/`printf` (optionally through `cat`/`tee`) are followed into a shell. Other producers (`python -c … | sh`, `cat file | bash`, `base64 -d | sh`) and quoting forms such as `echo "$VAR"` are not inspected.
- `echo 'rm -rf /' | bash --rcfile x` is allowed: a long option's value is read as the script file.
- `allowPaths` entries are trusted as written; there's no warning for a broad glob like `.env*`.
- Found in the PR #18 review and fixed in [`guard-redirects`](#guard-redirects-close-the-piped-script-bypasses-2026-11-30): `bash -`, a redirect on a shell that reads the pipe or precedes a here-string, and a literal `\n` in `printf` or `echo` text. That step also fixed the `--rcfile x` case above.

### 0.3.0: Release and doc fix (2026-11-24)

**Shipped**
- Version 0.3.0 in `plugin.json` and `package.json` (minor: `stats` and `allowPaths` add features). The changelog's Unreleased section became `[0.3.0]`; the README's version line and tag example follow.
- The README known-limitations line "`harness-init` reads the project root only" now states the real 0.2.0 limits (packages one or two levels down, no workspace globs, first stack per directory). It contradicted the README's own `harness-init` section.

**Verified:** `npm test` (see PR). `test/release.test.mjs` checks the version fields and the changelog entry.
**Changes from the sketch:** none. The OnLah dogfood of 0.2.0 found the stale line: `init` detected .NET and three packages, and `dotnet format --verify-no-changes --include <file>` from `apps/backend` exited 0 in about 5.4s.
**Known gaps:** the 0.1.0 completion log still lists "Detection reads the root directory only"; it is history and was left. The dogfood isn't finished (agents and remaining skills not yet invoked).

**Follow-up (2026-11-25):** the `harness--v0.3.0` tag and GitHub release were created from `main`. The changelog link footer gained `[0.3.0]` and `[0.2.0]` and `[Unreleased]` compares from v0.3.0. `.gitignore` now ignores `.claude/worktrees/` and `.claude/settings.local.json`, so the untracked `.claude/` no longer makes `claude plugin tag` refuse a clean tree.

### docker-tests: .NET tests that need Docker (2026-11-27)

**Shipped:** `detectDotnet` reads the projects listed in the `.sln`/`.slnx` the command runs (or the lone project) and adds a note when a test project references Testcontainers.

**Verified:** `npm test` (see PR), new cases in `test/monorepo.test.mjs`. Found by dogfooding on OnLah: bare `dotnet test` failed 121 of 183 tests with Docker stopped, while the unit project passed 171 of 171 in about 2s.

**Changes from the sketch:** the dogfood note suggested detection could propose the unit test project. It only offers it, because narrowing the command stops compiling projects the unit tests don't reference (an OnLah review found exactly that).

**Known gaps**
- Only direct `PackageReference`s are seen; Testcontainers pulled in through a shared test library, `Directory.Build.props`, or another service dependency (a local database, Aspire) isn't noticed.
- From the same dogfood, not fixed: when `jest` is configured with a narrow `testMatch`, `jest --findRelatedTests --passWithNoTests` passes while the package's other runner (`node --test`) never runs. Detection doesn't read the `test` script for a second runner.
- Also from it: a test command filtered to source extensions misses other files tests read (Markdown, HTML, CSS).
- A project path with characters outside letters, digits and `_ .,'()+@/-` is ignored, so it is never put into a suggested command.

**Review round 1** (PR #14, four blocking)
- Regexes backtracked quadratically on malformed input: `.sln` is now matched line by line, tags can't span `<`, and comments are stripped without a regex. Timed tests cover each.
- Suggested paths are filtered and quoted; missing files, and files that resolve outside the directory, are skipped.
- The rationale's duplicate item number is fixed.
- Non-blocking, also fixed: only the target solution is read; stricter test-project detection; the narrower command names the build target when needed.

### dogfood-monorepo: OnLah (2026-11-27, in progress)

**Shipped:** nothing in the plugin from this entry itself. The project (OnLah: a .NET backend and two Node apps) had a typecheck-only harness config; the expanded one and the new tests are now on its `main` (OnLah PRs #90 and #91). It led to the 0.3.0 README fix and the `docker-tests` step.

**Verified**
- `init` dry run (0.2.0, and the same proposal on 0.3.0): .NET and three packages detected, with per-package `cwd` commands. The plugin update from 0.2.0 to 0.3.0 worked.
- Stop gate and format-on-edit (0.3.0, hooks run by hand with hook input on stdin): a badly spaced C# line was reformatted; a broken search rule blocked; a harmless change passed; a tree back at `HEAD` for that file reported `no checks ran`; after the build was added to the command, a compile error in an API file blocked.
- Headless `claude -p` sessions (about $2.27 for all six):
  - `harness:test-writer` added 52 cases and changed only the test file; the 223 unit tests passed. Format-on-edit ran in this session after each of its four edits (4/4 ok in `stats`).
  - `/harness:review` found that the configured mobile command never ran one of its two test suites, confirmed it and left the working tree unchanged.
  - `/harness:verify` and `/harness:stats` quoted the CLI and said what was not checked.
  - `/harness:plan` wrote a plan file and stopped without changing code.
  - `/harness:handoff` appended an entry and said it ran no tests.
- With Docker running, the full `dotnet test` passed (223 unit, 183 integration tests); with it stopped, 121 integration tests failed.

**Changes from the sketch:** none; this is use, not new design. The proposed test command was edited by hand: the solution is built, then only the unit tests run, and the mobile app runs both of its suites instead of `jest --findRelatedTests`.

**Known gaps**
- Not run: `/harness:ship`, the `harness-init` skill, and any interactive session. `SessionStart` context appeared in the headless runs; the Stop gate was exercised mainly by hand.
- Detection misses a second test runner (rationale, next step 7).
- A test command filtered to source extensions misses other files that tests read (there: Markdown, HTML, CSS and a Git hook); still open in that project.
- `jest` and `vitest` commands in a checkout without installed dependencies weren't tried; they may block the gate.
- The proposed typecheck has no "dependencies not installed" skip; the project kept its own command, which has one.
- `verify` leaves `.harness/` files out of its changed-file count without saying so, so the count differed from `git status`.
- The headless allowlist denied some compound shell commands, including the manual `dotnet format` calls, so the test-writer session made no explicit format check; the format-on-edit hook did run after each of its four edits. The denials came from the run's setup, not a plugin fault.

### second-runner: a second JavaScript test runner (2026-11-27)

**Shipped:** `detectNode` reads the `test` and `test:*` scripts and notes any runner other than the proposed one, with a command that runs those scripts.

**Verified:** `npm test` (see PR), new cases in `test/detect.test.mjs`. Found by dogfooding: a mobile app's `jest` matched only its render tests, so the proposed command never ran its `node --test` suite and still passed.

**Changes from the sketch:** none beyond the rationale's item: the proposal isn't changed, because the other script is usually a whole-suite command.

**Known gaps**
- Runners behind wrappers (`run-s`, `turbo`, a shell script, a script not named `test`) aren't seen.
- A single runner whose config matches only some test files isn't noticed.
- The script is read as text, not parsed as shell, so a quoted `;` or `&&` can split a command wrongly.

### 0.3.1: release the `init` warnings (2026-11-28)

**Shipped:** version 0.3.1 with the `docker-tests` and `second-runner` notes, and fixes for non-blocking findings from their reviews (PRs #14 and #16).

**Verified:** `npm test` and `claude plugin validate .` (see PR), with new cases in `test/detect.test.mjs` and `test/monorepo.test.mjs`.

**Changes from the sketch:** none. When several .NET files are present and no name is safe to put in a command, no test command is proposed.

**Known gaps**
- Second runners behind these aren't seen: quoted environment values with spaces, flags of `c8` or `nyc`, `(mocha)`, `env`, `dotenv`, `pnpm dlx`, `yarn dlx`, `bun x`, `node` running a runner that isn't under `bin/`.
- A watch mode set in a runner's config file, or through a short flag, isn't noticed.
- A suggested command can rerun the proposed runner when one script starts both.

**Review round 1** (PR #17, one blocking)
- `mocha --ui <name>` was read as watch mode; `--ui` now counts only for `vitest` and `playwright test`, and a following `false` switches a watch flag off.
- Non-blocking, also fixed: more `node` options with values, `--watch-path` and `tsx watch`, `#` and `&` allowed in quoted .NET names, a note when a solution is passed over, and the README's expected warnings.

### roadmap-plan: plan the remaining steps (2026-11-30)

**Shipped**
- Rows and unticked checklists for `guard-redirects`, `session-scope-gate`, `monorepo-gaps` and `escape-tracking`, to be done in that order, then the open `dogfood-monorepo` items.
- README: the "Known limitations" lines about `echo '…' | bash` and `.env.example` now describe the `guards` behaviour; a doubled comma in the hooks table is gone.
- Rationale: both open questions recorded as decided by default (made during an unattended run, reversible by the user), the order of the next steps, the plugin icon deferred, and no release tags without the user's go-ahead.

**Verified:** `npm test`: 561/561 passing. The README statements were checked by calling `guardBash` and `guardPaths` directly: `echo`, `printf`, `cat`-piped and here-string scripts were blocked; the forms the README lists as getting past were allowed; `.env.example` was blocked by default and allowed with `allowPaths`, while `.env` stayed blocked.

**Changes from the sketch:** docs only; no code, version or tag changes. `dogfood-monorepo` keeps its place in the table, with a note that it finishes last.

**Known gaps**
- The new checklists are plans: none of their behaviour is designed in detail or built yet.

**Review round 1** (PR #18, one blocking)
- The README Quickstart said the repository is private; it is public. It now says HTTPS needs no account or token, and the checkout command uses the HTTPS URL. Checked: `gh repo view` reports `PUBLIC`, and an anonymous clone succeeds. With Claude Code 2.1.332, an empty config directory, no git credentials and a stub `ssh` that always fails, `claude plugin marketplace add`, `install`, `marketplace update` and `update` succeeded from a shell over HTTPS. `/plugin` inside a session wasn't tried.
- The suggested sentence that `/plugin` installs and plugin updates don't fall back to HTTPS was left out. The host-marketplace docs say it about a `github` plugin source; this plugin's source is `./`, inside the marketplace clone. The README gives `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` as the remedy if SSH still fails.
- Non-blocking: more bypasses added to the README limitation and the `guards` known gaps, each confirmed by calling `guardBash`, with the fix planned as `guard-redirects`. Rationale follow-up 1 no longer says the recorded fingerprint serves escape tracking.

### guard-redirects: close the piped-script bypasses (2026-11-30)

**Shipped**
- The parser reads an unquoted redirection as a word of its own (`bash>log` is `bash`, `>log`; `>|` is no longer a pipe) and records it. A segment now has `argv` (arguments without redirections and their targets) and `redirects`. Redirections before the command are skipped, so `| 2>&1 bash` is a shell.
- Whether a shell reads stdin, its `-c` script and the `cat` stages are all read from `argv`. `-` ends a shell's options like `--`, `/dev/stdin` as the script file is stdin, `--rcfile` and `--init-file` take a value, and a `#` ends the shell's arguments. Here-strings come from `redirects`, so their order among other redirections doesn't matter.
- `force-push-main` and `delete-main` read a push's arguments without its redirections (`git push -f origin 2>&1` on `main` is blocked). Bash and zsh read `>! word` differently, so these rules and the `-c` check try both: the word as an argument and as the file.
- After a here-string, an argument that may expand to nothing (`$FLAGS`, `$(…)`) isn't taken for the shell's script file. `rm-rf-dangerous` removes backslashes from the targets `echo` or `printf` feeds `xargs`, as `xargs` does.
- A command that is only a redirection stays in its pipeline, so `destructive-sql` still sees its here-string.
- `echo` and `printf` text fed to a shell is checked with `\n` read as a new line, including `echo` without `-e` (not with `-E`). `echo` text is also still checked as written. A `printf` format is reused while arguments remain (`printf '%s\n' true 'rm -rf /'`); `%b` arguments are expanded, `%s` arguments aren't.
- Inside double quotes, a backslash is dropped only before `$`, a backtick, `"`, `\` or a new line, as in a POSIX shell, so `printf "true\n…"` keeps its `\n`.
- The regex that trimmed trailing `\n` could backtrack quadratically; it is now a loop.

**Verified:** `npm test`: 722/722 passing, with new must-block and must-allow tables (and push cases on a `main` and a feature branch) and long inputs (many redirections, long digit and operator runs, recycled `printf` formats) that each finish within 1 s. Shell behaviour was checked with harmless `echo` markers: bash runs the piped or here-stringed text with `-`, `2>&1`, `>log`, `>|` and a recycled format; `sh`, `dash` and `zsh` expand `\n` in `echo` without `-e`, while `bash` doesn't; zsh still reads the pipe when the shell also has `< file`. The new cases were not run against the previous guard.

**Changes from the sketch**
- The checklist covers `\n` in `printf` and `echo -e`; `echo` without `-e` is covered too (found in review).
- Piped text is checked even when the shell's stdin is also redirected from a file (`… | bash < file`): bash reads only the file, but zsh reads both.
- Redirections are split in the parser, not only for the shell checks, so other rules also see `rm -rf />log`, `git push -f origin main>log` and `2>/dev/null rm -rf /`.
- Some commands blocked before are now allowed. These, because a shell doesn't run them as they were read:
  - a backslash the shell keeps inside double quotes (`rm -rf "\/"` names no real target);
  - a script file or `-n` after a here-string (`bash <<< '…' script.sh`), or a `-c` script there that doesn't read it;
  - `>|`, which was read as a pipe (`curl … >| sh` writes a file);
  - a redirect's target as an argument (`git push -f origin > main` on a feature branch);
  - a `printf` format reused over its arguments joining words (`printf 'rm -rf %s' / x` writes `rm -rf /rm -rf x`).
- More are newly allowed although a shell does run the here-string, all with options after it: any `-c` script that itself reads or hands on stdin (such as `bash <<< '…' -c bash`, where the child shell reads it, or `-c '. /dev/stdin'`), and zsh with `--emulate sh` or a digit option (`zsh <<< '…' -1`).

**Known gaps** (apart from the first, from reading the code; not run)
- A redirect set apart by a space on the producer or on a `cat` stage is taken to mean nothing is piped, but zsh (multios) writes to both: `echo '…' > f | bash` runs the text in zsh and is allowed. This was already true before this step.
- `… | source /dev/stdin` isn't followed, nor is text from a group or subshell (`{ echo '…'; } | bash`), a heredoc passed through `cat`, or a script fed to a shell given a zsh long option with a value or a digit option (`zsh --emulate sh`, `zsh -1`) or a `-c` script that itself reads or hands on stdin (`bash -c bash`, `bash -c '. /dev/stdin'`).
- Only `\n` and `\\` are expanded: a tab, octal or hex escape isn't, and neither is `$'…\n…'` in a here-string or `-c` script.
- A comment is read as ordinary words outside the shell check, so on `main`, `git push -f # note` takes `#` for the remote and is allowed. This was already true before this step.
- A recycled `printf` format is expanded to about 100,000 characters at most; the arguments are still checked as text.
- `>!` before a command name is read only as zsh does, so bash's reading isn't checked. This was already true before this step.

**Review round 1** (PR #19, two blocking)
- The push rules read the split-off redirections as arguments, so `git push -f origin>log` on `main`, blocked before this step, was allowed. They now leave redirections out.
- A redirected `tee` stopped passing text on (`… | tee copy > log | bash`), though zsh pipes it. Only a redirected `cat` stops now.
- Non-blocking, also fixed: a redirect attached to the producer's last word (`'…'>log | bash`) and `bash <<< '…' /dev/stdin` were newly allowed.
- A further pass for newly allowed commands, by reading the code, found two more, now fixed: a comment after a here-string (`bash <<< '…' # note`) and a here-string with no command piped to a database client.

**Review round 2** (PR #19, three newly allowed commands, found by reading the code)
- A variable or substitution after a here-string was taken for the script file (`bash <<< '…' $FLAGS`).
- `>!` was only read as zsh does, so `git push -f >! origin main` was allowed and `bash >! -c '…'` wasn't checked.
- `echo "\/" | xargs rm -rf` kept the backslash that `xargs` removes.

### session-scope-gate: check only the session's changes (2026-11-30)

**Shipped**
- `lib/session-scope.mjs` owns per-session snapshots in `.harness/state/sessions/` (`HEAD`, or null when unborn, and a content signature for each uncommitted file, rename sources included). `saveSnapshot` creates one only for `source` `startup` or `clear` and never replaces one; `sessionScope` returns the files the session changed and the uncommitted ones it left out, or every file that differs from `HEAD` when there is no usable snapshot. Writes are atomic (temp file and hard link). Limits: 50 snapshots (least recently used pruned), 5,000 entries and 1 MiB each, 16 MiB per file and 128 MiB per pass hashed; whatever they leave out is checked.
- `lib/git.mjs`: `headCommit`, `committedPaths` (`git diff-tree` between two commits, or the empty tree) and an exported `workingTreeFiles` that can list rename sources. `changedFiles`, and so `verify`, behave as before.
- `session-context` saves the snapshot and says that the gate checks the session's changes and how many earlier files it leaves out.
- `verify-gate` checks the scope. Notices end with the number of earlier uncommitted files left out, a stop with only those says so once per session (kept in `verify-gate.json` as `told`), a block reason names up to five, and a scoped fingerprint includes the session id.
- `stats` shows a `left out` line (`coverage.excluded` in `--json`) from a new `excludedFiles` metric.
- README "Session scope" section, template, `verify` and `harness-init` skill wording, CHANGELOG and rationale.

**Verified**
- `npm test`: 762/762 passing. `test/session-scope.test.mjs` uses real temp git repos: earlier work of each kind; edits, reverts, stashes, mode and symlink changes; commits, amends, resets, reverts, branch switches, merges, rebases, pulls, detached `HEAD`, a shallow clone, a root in a repository subdirectory, unborn and orphan `HEAD`; every source value; unusable snapshots; limits; pruning; and parallel processes starting sessions. Gate, context, stats and metrics cases were added, and `test/e2e.test.mjs` runs a session through `runHook` with a mid-turn commit.
- The `source` values and the SessionStart timing were read from the Claude Code hooks reference, and session ID behaviour from the sessions, environment variable and Agent SDK pages. They were not checked in a live session.

**Changes from the sketch**
- The snapshot lives in its own module and files, not in the gate's state.
- A resumed, compacted or forked session without a snapshot gets none: one taken then would hide earlier work of the same conversation.
- Earlier work that the session commits, reverts, stashes or deletes is in scope.
- The fingerprint includes the session id (found while implementing: two sessions' identical deletion-only lists would otherwise match).
- Not in the checklist: the left-out counts in notices, block reasons, context and `stats`.

**Known gaps**
- No live session yet: startup, resume, `/clear` and compaction were simulated with hook input.
- Commits that aren't in the checked-out tree at the stop (made on a branch since left, or reset away) aren't checked.
- Without a usable snapshot, mid-session commits are missed as before: sessions resumed from before this step, forks, an evicted snapshot, a plugin loaded mid-session, `git clean -x` removing the state, or a stop from another project root (a worktree).
- Over-checks: files brought in by pull, merge, rebase, reset or branch switch; edits by the user or a concurrent session; nested repositories and files past the limits, which are always in scope.
- After `/clear`, failing work the previous session left isn't checked until it changes; commits it made aren't mentioned.
- Whole-project commands still read left-out files and can fail because of them.
- A command that hangs inside a file list split over several runs is allowed, not blocked (with the "did not run" notice and no recorded pass). The same goes for a hang that follows split entries which used over half of the stage's limit.
- A large change set that fits in one command can still run a stage past `stopGate.timeoutSec`, which blocks (up to `maxAttempts` a turn) for the rest of the session. Not fixed: a hanging test looks the same. Likewise an unsplit command that follows split entries which used under half the limit.
- `stats` coverage can read 100% from the stages that ran while another did not run; the stage line and `final: not-run` say so.
- `stats` counts a failure as caught only when a later run passes, so one fixed in a session whose later runs are all `not-run` isn't counted.
- A batched command runs more than once, so a tool that judges the whole list (a coverage threshold, "no related tests" as an error) may fail on a share of it. Batches stop at the first failure.
- A shell that starts but can't run the tool (exit 126 or 127) still blocks, as before.
- A stage reported as not run saves no fingerprint, so every later stop runs the checks again, up to the stage's time limit.
- The gate's state file is still read-modify-written without a lock, so concurrent sessions can lose an attempt count or repeat a notice.

**Review round 1** (PR #20, two blocking)
- **Long file lists (blocking).** A branch switch of 15,000 files made the command impossible to start, and the gate blocked on it every turn. `planBatches` in `lib/verify.mjs` now splits `{files}`, `{dirs}` and `format` lists so no command exceeds 100,000 bytes, under the stage's one time limit; `verify` uses it too, which also closes step 4's `verify --all` argument-limit gap. A command that still can't be started, or a batched list that runs out of time, returns `notRun`: the gate runs the other stages, allows the stop with a "did not run" notice, resets the attempt count, saves no fingerprint and records `not-run`; `verify` exits 1.
- **Left-out warning (blocking).** `runHook`'s 9,500-character cap cut it off. The warnings now come before the command and output, the command is shortened to 1,000 characters, names to 120, and the output gets the remaining room.
- A directory where commits differ (submodule bump, file turned into a directory) is listed as deleted, so it never reaches `{files}`.
- A block reason says when `HEAD` moved a file, and asks the agent to tell the user before editing code it didn't write.
- README names every source of a `fork` start. Tests added for submodules, file and directory swaps, and a snapshot that appears during a run (the lost-snapshot case already had one).
- Verified: `npm test` 780/780. The reviewer's scripts: 15,000 files pass in one stop; the submodule and file-to-directory paths are listed as deleted; all three block reasons keep the warning and aren't truncated. Removing the fingerprint guard fails both snapshot-change tests.

**Review round 2** (PR #20, two blocking, both in the not-run path)
- **Hang after a split entry (blocking).** One split entry made every later timeout in the stage "not run", so a hanging whole-project command was allowed. Now the entry that timed out decides: it was split, or split entries before it used over half of the stage's limit.
- **`stats` caught (blocking).** A batched timeout was logged as `timeout` and counted as a failure caught. It is now logged as `not-run`, and `stats` shows the stage as `did not run`.
- Known gaps, README and rationale say plainly that a hang inside a split list is allowed. The CHANGELOG no longer says `verify` is unchanged, only that it picks files as before.
- Verified: `npm test` 783/783. The reviewer's `probe3.mjs` blocks the mixed-entry hang and counts only the test failure as caught.

### monorepo-gaps: workspaces, root dependencies and solution tsconfig (2026-11-30)

**Shipped**
- `lib/workspaces.mjs`: the directories listed by a root `pnpm-workspace.yaml`, `package.json` `workspaces`, Cargo `[workspace] members` and `exclude`, and `go.work`, parsing only that part of each format. `*`, `?`, `**` and `!` exclusions; one walk with caps (100 patterns per list, depth 8, 5,000 directories, 400 matches, 1 MiB per file); no symlinks, `..` or absolute paths; unreadable syntax, unsupported patterns and missing literal paths become notes. Detection adds these directories to the layout's.
- Root tool dependencies: a package without its own lockfile, tool or same-named script gets the root's eslint, Biome, Prettier, Vitest or Jest. The entry is left out when the root's command for that stage is proposed too.
- `lib/tsconfig.mjs` and `typecheckPlan`: for a solution-style config (`files: []` or `include: []` plus `references`), one `tsc --noEmit --composite false --incremental false [--declaration true] -p <config>` per referenced project that references nothing itself, nested solutions followed (at most 50); the rest are named in notes. A root solution's typecheck covers only the packages whose configs it checks.
- Under a solution root and in workspace-only packages, a TypeScript typecheck writes nothing or isn't proposed (other stacks' commands are as before: `cargo check` writes `target/`, `mypy` a cache). Elsewhere a `composite` or `incremental` config gets a note with the quiet flags.
- Detection reads manifests only inside the project, and a package's Rust edition search stops at the project root.
- `harness-init` skill, README, CHANGELOG and rationale.
- PR #20 leftovers: the CHANGELOG states the half-limit exception for unsplit timeouts, the rationale no longer says `verify` is unchanged, and the "did not run" stats test uses a 5 s stage limit instead of 1 s.

**Verified**
- `npm test`: 932/932 passing. New table-driven tests are in `test/workspaces.test.mjs` and `test/tsconfig.test.mjs` (discovery per format, unparsable input, symlinks and outside paths, caps, long malformed inputs under 3 s, inheritance, solution layouts, monorepo coverage, and a stub `tsc` receiving the arguments through `npx`).
- `tsc` behaviour: TypeScript 5.6.3 and 5.9.3, already installed in other local projects, run on fixtures in a temporary directory; nothing was installed. The proposed commands for a Vite-style solution and a deep `composite` workspace package were then run through `runStage` with each: they passed on good code, failed with TS2322 on a bad line and wrote no file.
- The proposals for this repo and two other local projects are identical before and after (verify, packages and notes).

**Changes from the sketch**
- `tsc -b` isn't proposed: it writes build output, and `-b --noEmit` still writes `.tsbuildinfo`.
- The parsers are in two new modules, not in `lib/detect.mjs`.
- Inherited entries are dropped when the root covers them, so the default proposal for an existing layout doesn't run anything twice.
- `tsc --noEmit` on a solution config was already proposed and checked nothing; it is replaced.

**Known gaps**
- Workspace files below the root aren't read. Cargo path dependencies that are members implicitly aren't found. An excluded directory the layout finds is still proposed. Wildcards skip directories such as `bin`, `out` and `vendor`, silently.
- A project that references other projects isn't type-checked by a solution's command, nor as a package under a solution root or listed only by a workspace file. Under a solution root this also drops a `tsc --noEmit` that was proposed before and may have worked once the references were built.
- `extends` through a package name isn't followed, so `composite` may go unseen (a note says to add `--declaration true` on TS5069).
- A solution-style `tsconfig.json` at a root with no `package.json`, and solutions under another file name, aren't looked at.
- Non-solution configs that were already proposed keep `tsc --noEmit`, which writes `.tsbuildinfo` when `composite` or `incremental`, and fails on unbuilt references.
- A solution's command checks every listed project on any TypeScript change, under one stage time limit; with many projects it is long in `CLAUDE.md` and the session context. In a package, a change in a referenced project outside its directory doesn't run it.
- TypeScript 6 and 7 weren't tried. Neither were `pnpm exec` or `yarn` finding a root-installed tool from a package, or a real workspace project.
- The Rust edition search for the project root itself still reads parent directories above the project, as before.

### escape-tracking: what got past the gate (2026-11-30)

**Shipped**
- `lib/passes.mjs` owns `.harness/state/passes.jsonl`: for each passing gate run, the time, session, passed stages and `sha256(path, git blob id)` of each file a passing stage covered and that didn't change during the checks. Rotates at 1 MiB; 2,000 files per pass. The metrics schema is unchanged.
- `verify-gate` hashes the files before the stages and records the pass after them; `runStage` also reports `checkedPaths`. Recording fails open.
- `lib/github.mjs`, the only code that runs `gh`: `gh api --method GET` with argument arrays, 30 pull requests, 100 records a call, 15 s a call and 90 s in all, responses rebuilt from checked fields, failures as fixed reasons.
- `lib/escapes.mjs`: reverts and fix-ups that name their commit, failed GitHub Actions runs and review findings, each matched by content to earlier passes as linked, partial, ambiguous or unlinked with a reason. Nothing is stored.
- `stats --escapes [--offline]`: an `escapes` row under coverage (`not checked` without the flag), a section listing sources and events, and new `--json` keys. `/harness:stats` uses it only when asked what got past.
- New read-only queries in `lib/git.mjs`; the log rotation moved to `lib/state.mjs` for both logs.
- `plugin.json` `network.hosts` is `["api.github.com"]`; README (Escapes, privacy, known gaps), CHANGELOG and rationale ("Tracking escapes").

**Verified**
- `npm test`: 976/976 passing (932 on `main`). `test/escapes.test.mjs` uses real temp git repos (squash merge, rebase, amend, merge revert, subdirectory root, shallow clone, unborn `HEAD`) and a stub `gh` that is the only one on `PATH` (`test/gh-stub.mjs`). `test/passes.test.mjs` covers the record, and gate, stats, CLI and e2e cases were added.
- `claude plugin validate .` passes, with the expected icon warning.
- CI on the first push (`4edb870`): one job of ten failed, `test (ubuntu-latest, 22)`, 975/976: `killing the hook process with SIGTERM also kills the running stage's process group` timed out waiting for the killed processes to go. The same commit passed that job in the other run. The test and the kill code predate this step and weren't changed; the cause wasn't investigated.
- Live, read-only, against `rajitharx/jj-harness` with gh 2.97.0: all three sources read as `checked` in about 18 s. It listed 3 failing commits (PRs #4, #8 and #10; `gh run list` shows the same three, one of them with two failed runs), 0 review findings with 7 comment-only reviews not classified, and 3 `fix:` commits naming no commit. All 3 events are `no pass records yet`. PR #10's failing head matched 5 files, as `gh pr view` lists.
- On a scratch clone with one **synthetic** pass record holding 3 of those 5 files, the same live run reported that CI failure as partly linked, 3/5. No link from a real session has been seen.
- `gh` messages for a missing remote, a non-GitHub remote, bad credentials, no sign-in and an unknown commit were observed and the error mapping follows them. A rate limit wasn't triggered; its message is assumed.

**Changes from the sketch**
- Content hashes, not commit ids, and in their own log, not a metrics field or a results store.
- No "within N days" window between a change and its fix: only fix-ups that name a commit count, and `--since` (default 30 days) bounds the reports.
- Not in the checklist: `--offline`.
- Review findings are change requests and line comments; summary-only reviews are counted, not classified.

**Known gaps**
- A link is a correlation. No link isn't safety: unnamed fixes, other CI systems, timed out or cancelled runs, re-run successes, conversation comments and summary-only reviews (how this repository reviews) aren't matched or aren't seen at all. Flaky runs and product reverts count; a revert later undone is still listed.
- Only passes recorded from this version, in the same checkout (a worktree has its own state), and made before the report. An agent that stops after CI has failed shows as `passed-after`.
- Content changed after the pass (amend, conflict resolution, a squash merge with other edits to the file) doesn't match. Symlinks, files over 16 MB and files past 2,000 in one pass aren't recorded.
- A command without a file filter counts every file in scope as checked, as coverage does.
- Commits are never fetched; only `HEAD`'s newest 2,000 are scanned for reverts. A shallow clone's boundary commit can't be a target.
- In a busy repository reviews read `partly checked` past 30 pull requests, and CI past 100 failed runs or when a failure's pull request isn't among those read; there is no flag to raise the limits. GitHub Enterprise wasn't tried.
- The SIGKILL on a hashing timeout reaches git only, so a hung clean-filter process it started may keep running (added in `dogfood-monorepo`, where it was reproduced).
- The gate now runs `git hash-object` twice on each run with changes. Measured with a no-op stage and no clean filter: 2,000 small files, 0.23 s for the whole stop; 100 files of 5 MB, 2.4 s; 200 files of 15 MB, 14 s. Each pass is capped (review round 2), so slow or failing clean filters leave the record partial or empty.

**Review round 1** (PR #22, four blocking, all missing data read as a full answer)
- **Shallow clone (blocking).** A cut inside the window makes the git source partial; it read `checked`, `none found`.
- **No merge base (blocking).** With the base here but no merge base, the failing commit was compared with its own change and could read `linked`. It is now unavailable, as is a merge base found across a shallow cut.
- **Unread pull request (blocking).** With the list full (or a record unreadable) a failing commit without a match is `pull-not-read` and CI partial. The commit's own change is used for a default-branch commit only when a local or remote-tracking branch of that name contains it. A branch whose pull requests don't contain the commit, or two that fit, are no longer matched.
- **Lazy fetch (blocking).** The escape-tracking git calls set `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL`, so a partial clone fetches nothing under either a current git or one that ignores the first.
- Non-blocking, fixed: unreadable `gh` records make a source partial; one unreadable file costs only its own key (batches are halved, and it is logged); a review's files count each commented file once and all of them; unread line comments leave findings unmatched; the `--since` totals count events matched to unlisted sessions (and a double negative in that row is gone); runs are matched to branches by repository too; both hashing passes stop at the gate deadline; damaged pass records are counted; an unexpected `--escapes` error is no longer blamed on the records.
- The SIGTERM test treats a zombie as dead on Linux, waits up to 20 s and names the surviving processes and their state. The zombie explanation of the earlier failure isn't proven.
- Recorded, not changed: pass-record retention (about 15 passes of 2,000 files), the line a rotation can lose, and the README's CI and partial-clone limits.
- Verified: `npm test` 992/992 (976 at the first push). The reviewer's scripts: the shallow cases read partial, the truncated list (`pull-not-read`) and the partial clone (object still absent after the scan) are fixed. Live against this repository, read-only: all sources `checked`, four failing commits (the three earlier and this PR's first push) with their pull requests.
- Mutation checks: undoing the shallow, merge-base, cut-merge-base and unread-pull-request fixes each fails a test, as does dropping the empty `GIT_ALLOW_PROTOCOL`. Dropping only `GIT_NO_LAZY_FETCH` isn't detected while the other still blocks every transport; the two overlap on purpose.
- CI on `153c74f`: the four Ubuntu jobs failed, 991/992. The new partial-clone test committed in a clone without setting an identity, which a runner doesn't have. Fixed in the test; reproduced locally first with the global and system git config switched off, where the whole suite now passes.

**Review round 2** (PR #22, one blocking, introduced by round 1)
- **Hashing starved the checks (blocking).** Round 1's batch halving had only the gate deadline as its bound and also halved after a timeout, so a hanging clean filter could use the whole budget before any stage ran, and the stop was then allowed unchecked. Each hashing pass now gets at most 20 s and a tenth of the time left, ends at the first git run that times out, and ends after 30 failed runs; what is left isn't recorded, and the count and reason are logged.
- CI failures and reviews compared with one commit's own change are marked `commit only` (`commitOnly` in `--json`).
- Recorded as known gaps, not changed: with a pull request open from the default branch, a failure on its tip is compared with everything since that base (read from the code, not reproduced); a review of one file at two commits with one version recorded reads `no pass recorded this content`.
- Verified: `npm test` 998/998. New tests: a hanging clean filter with a failing stage still blocks (and with a passing one still passes, recording nothing); a timeout isn't halved; failed runs are capped; one pass takes a small share of the time left; what was hashed before giving up is kept. Undoing the bounds, together or one at a time, fails a test. The reviewer's `starve.mjs` cases now block in 6 s (16 files, 60 s gate budget) and 10 s (60 hanging files; 600 files at 50 ms each), as at `14d2040` or sooner, and `failfast.mjs` takes 0.3 s.

### dogfood-monorepo: the final code (2026-12-01)

**Setup.** The plugin under test was this repository's working tree (`--plugin-dir`, shown as `harness@inline` 0.3.1), plus a throwaway plugin that only logged hook input. Claude Code 2.1.332, Sonnet 5.5, normal (`manual`) permission mode, narrow `--allowedTools`, `--setting-sources project,local --strict-mcp-config`, so no user settings, user plugins or MCP servers. The only installed copy of the harness (0.3.0) is scoped to the original OnLah checkout: in the clone, whose settings enable it, Claude Code logged that it "isn't installed", so only the copy under test ran. Apart from `ship`, which ran in this repository, everything ran in throwaway directories: a clone of OnLah with its remote removed and its harness config deleted, and an npm workspace made for this (a solution-style `tsconfig.json`, a package three levels down, 450 directories without a manifest, a local bare repository as remote, TypeScript 5.6.3 copied from a local install).

**Verified**
- `npm test`: 1021/1021 passing (998 on `main`).
- `/harness:harness-init` as a skill (headless, two turns on the clone): it ran the dry run, reported the three packages, raised the Docker and second-runner problems, tried the backend commands only, said none was verified (the run's allowlist refused `dotnet`; it found no `jest`, `vitest` or `tsc` installed), asked its questions, then ran `init --write`, edited the config to the answers and ran `init --write` again. `verify`, `protectedPaths` and `blockedCommands` matched the config that had been deleted. Detection didn't reproduce it (its proposal differed): the clone's `CLAUDE.md` harness block and progress notes still described that config, the skill's recommendations cited them, and the answers accepted those recommendations. The gate then showed `no checks ran`.
- Interactive sessions, **run through a Python pseudo-terminal driver; no person used them**. The implementing agent (Claude) chose each prompt and sent it after reading the screen (the driver only types what it is given; no script held the prompts). In the same way it accepted the workspace trust prompt for the fixture and answered "No" to every permission prompt.
  - Hooks: SessionStart, both guards (a force-push to `main` and an edit of `.env` were denied; the remote and the file were unchanged), format-on-edit (4/4 ok), and the Stop gate.
  - Session scope with real SessionStart input (`source` `startup`, and `clear` after `/clear`; `resume` in the headless run kept the first snapshot): a file left dirty before the session, which would have failed lint, was left out and named. A commit made mid-turn was checked: the gate blocked it on lint three times (the agent wouldn't go against the instruction that caused the failure), gave up and said so, and passed after the follow-up commit, leaving one pass record. After `/clear` it said nothing had changed in the session and one earlier file was left out.
  - Skills `stats`, `review`, `verify`, `plan` and `handoff`, and the agents `harness:reviewer` (approve with two findings; it changed nothing) and `harness:test-writer` (two tests added, 3/3 passing).
- **A live pass was linked.** After reverting the two commits, `stats --escapes --offline` showed the revert of the fix as `linked` (1/1 files) and the revert of the first commit, whose `price.js` never passed, as `partly` (1/2 files), both to that session's pass.
- Workspaces: on the fixture, `main` dropped the deep package ("match 457 directories; only the first 400"); the fixed code proposes it. The proposed typecheck passed, failed with TS2322 on a bad line, wrote no file, and `npx` found the root's `tsc` from the package directory (npm; not pnpm or yarn).
- Reproduced outside a session: after a hashing timeout, a clean filter that only sleeps keeps running.
- `/harness:ship` (headless, this repository, this branch): it ran `verify --base main` and reported `nothing ran`, not a pass (this repository has no harness config), staged the 25 changed files by path, committed with `git commit -F`, pushed, opened [PR #23](https://github.com/rajitharx/jj-harness/pull/23) and didn't merge. It then tried `npm test`, as `CLAUDE.md` asks, was refused by the allowlist, and said in the PR body that it hadn't seen a pass. The box was ticked in a commit after that one.

**Cost** (Claude Code's own figures, about $1.53 in all): `harness-init` $0.29, the interactive sessions $0.63 and $0.40, `ship` $0.21. A first `harness-init` attempt was refused by the account's 5-hour usage limit before any model call and was run again after the reset.

**Found and fixed**
- `**` in a workspace pattern could drop real packages: the 400 cap counted directories without a manifest (review leftover, confirmed on the fixture).
- A quoted Cargo `members` or `exclude` key was ignored without a note (review leftover).
- The workspace note claimed commands run from the root, beside packages whose commands don't; `verify` printed `1 changed files`.
- The block reason's `HEAD moved` note read as if a pull had happened after the agent's own commit.
- `stats` said `3 failures fixed before stop` for one failure blocked three times, then given up on.
- The `guard-paths` reason called secrets "off-limits to the agent", but reads aren't blocked (the session read the fixture's `.env`).
- `init --write` printed the proposal's notes beside a kept config without saying so.
- Models wrapped commands (`init; echo …`, `verify; echo …`, `for … cat`, `cd … && cat`), which needed approval and were refused; the skills and agents now say to run one command at a time.
- Docs: "writes nothing" is true of `tsc` only; the CHANGELOG now has the Rust edition search change; the SIGKILL gap is recorded.

**Changes from the sketch:** the dogfood ran on a clone of OnLah and a made-up workspace, not on OnLah itself.

**Denials** (none worked around): in `harness-init`, a compound `init; echo …; git show …`, `git log …`, `dotnet build … && dotnet test …` and `dotnet test`. In the interactive sessions, four reviewer commands (a `cat` loop, `verify --base` with `; echo` appended, the lint script, an inline `node` probe) and one test-writer command (`cd … && cat …; git diff`). In `ship`, `npm test`. The sessions carried on with allowed tools and reported what they couldn't run.

**Known gaps**
- No person has used an interactive session. `harness-init` and `ship` didn't run in one.
- `ship` wasn't seen refusing on `main`, meeting a protected file, filling a PR template or stopping on a failed check.
- The wording fixes above came out of these sessions and are covered by tests only; the one-command instruction was seen followed by `verify`, and not re-run for the reviewer or the test-writer.
- Compaction, forks and `--continue` weren't tried live. Neither were `pnpm`, `yarn`, Cargo, `go.work` or a solution-style project in a real repository.
- Escapes: no live link from CI or a review (the fixture has no GitHub remote), and no link in a real project.
- On the clone, no session ran `dotnet`, `jest` or `vitest` commands, so the earlier question of how they behave without installed dependencies is still open, as are file filters that miss non-source files tests read.
- `harness-init` with a `CLAUDE.md` harness block but no config replaces the block with its proposal, which here would have lost better commands; the dry run only says `would update`. The model noticed and asked.
- `.harness/` files count toward the gate's fingerprint, so writing a plan or a handoff note re-ran the checks on an unchanged test file.
- In a workspace whose root has no tools, the root still gets a "No related-test command" note.
- `stats` counts blocked stops, not distinct failures (the label now says so).

**Review round 1** (PR #23, one blocking)
- **Checklist (blocking).** The interactive box read as covering `harness-init` and `ship`, and two boxes kept wording from when they were open. They now name what ran, and the rationale's next step lists the two that haven't run interactively.
- The entry says the implementing agent sent the interactive prompts, and why the `harness-init` result matched the deleted config.
- Added a test for the limit of 5,000 matched directories checked for a manifest; the CHANGELOG says the directory limits can still leave packages out. The rationale counts both live links.
- No new nested sessions. `npm test`: 1023/1023 passing.

### 0.4.0: Release (2026-12-01)

**Shipped**
- Version 0.4.0 in `plugin.json` and `package.json` (minor: `stats --escapes`, workspace detection, and a Stop gate that picks files differently). It releases `guard-redirects`, `session-scope-gate`, `monorepo-gaps`, `escape-tracking` and the `dogfood-monorepo` fixes.
- CHANGELOG: Unreleased became `[0.4.0]`, opening with the behaviour changes. Two entries that fixed workspace detection before it was ever released (the `**` cap and the quoted Cargo key) are folded into its Added entry. The check that can't be done moved to Changed. A missing entry was added for the commands `guard-bash` newly allows. The hashing limit is described per round, two to a gate run. Compare links updated.
- README: version line, tag example, two "this version" phrases now name 0.4.0, and the TypeScript known limitation also names packages only a workspace file lists, which get no typecheck when they reference other projects.

**Verified**
- `npm test`: 1023/1023 passing.
- `claude plugin validate .` (Claude Code 2.1.333; CI pins 2.1.330) passes with the two expected warnings (root `CLAUDE.md`, no icon) and lists `api.github.com` as a declared host. `claude plugin validate --strict .claude-plugin/marketplace.json` passes.
- `guardBash` and `guardPaths` called directly, 0.3.1 against this code: the piped-text bypasses in the README's guard limitation are still allowed (aliases, encoded commands and scripts written then run weren't probed), `.env.example` is blocked by default and allowed with `allowPaths`, and the commands the CHANGELOG calls newly blocked or newly allowed changed that way. With harmless `echo` markers, bash and zsh 5.9 do run the three newly allowed here-string forms.
- `detectProject` on temporary fixtures: no typecheck for a referencing package under a workspace-only path, `tsc --noEmit` kept for one found by layout, and the quiet flags for a root solution and a workspace-only `composite` package.
- The other "Known limitations" lines were compared with the code by reading it, apart from agent and skill behaviour and Windows, which weren't checked.

**Changes from the sketch:** none; docs and version only.

**Known gaps**
- No person has used the harness in an interactive session. The interactive runs were driven by the implementing agent, and `harness-init` and `ship` ran headlessly only.
- No escape from CI or a review has been linked from a real session. The live links are two `git` reverts in a made-up workspace.
- No live session was run for this release, and upgrading an installed 0.3.x wasn't tried. Compaction and forks are still untried live.
- The `harness--v0.4.0` tag and GitHub release aren't created in this change; they wait for the user's go-ahead after the merge. Until the tag exists, the changelog's 0.4.0 and Unreleased compare links don't resolve. The version bump on `main` is what installed copies update to, tag or not.

**Review of the release** (PR #24, three findings, fixed after the merge and before the tag)
- The CHANGELOG undercounted the here-string forms `guard-bash` newly allows: any `-c` script that reads or hands on stdin gets through, not only `-c bash`. The `guard-redirects` entry and the README limitation had the same gap, and the limitation also missed the zsh digit option.
- "The metrics log is unchanged" was true only of pass records: the release adds `excludedFiles` and `not-run` to that log.
- "Never a hook" for network use now carries the partial-clone caveat, in the CHANGELOG and the README.
- Checked by calling `guardBash` (the forms are allowed, a plain here-string and a plain pipe are blocked) and by running the same forms with `echo ran` markers from zsh and bash, which all ran. The partial-clone fetch itself wasn't reproduced.
