# Design rationale

## Problem

I want one agent harness I can reuse across projects of any stack, without copying files between repos. It should make agents safer (no destructive commands, no secret edits), more correct (they can't stop with failing checks), and better at continuing work across sessions. It's a greenfield project, so the only constraint is Claude Code's own plugin and hook contract.

## Usage (caller's view)

```sh
/plugin install harness@jj-harness      # once per machine
/harness:harness-init                    # once per project → .harness/config.json + CLAUDE.md
```

After that the user does nothing different. The hooks run on their own. Skills are invoked by name (`/harness:verify`, `/harness:ship`) or picked up from their descriptions.

## Shape

- **The plugin is the unit of reuse.** It contains hooks, skills and agents. Updates happen through `/plugin update`, not by copying files.
- **One per-project file**: `.harness/config.json`, owned by `lib/config.mjs`. No other module knows its path or defaults (per *split ownership*).
- **One hook entry point**: `hooks/run.mjs <Event>`. `hooks.json` only routes events. `hooks/policies/index.mjs` is the single list of policies for each event. A test fails if the two disagree (per *hand-synced list*).
- **Deep runtime**: `runHook(event, input) → HookResult` is the whole hook-side public surface. Policies return a small `Verdict` union, and merging it into Claude Code's exit codes and JSON happens in one place, so the wire protocol doesn't leak into the policies.
- **Two audiences, two channels**: `block` and `context` verdicts are for the agent. A `notice` verdict is for the user: `runHook` puts it in the common `systemMessage` field on every event, next to any block or context. The Stop gate uses it to report what it did (`harness: lint ✓ (1 file) test ✓ (1 file)`, each count being the files that stage's command was given), because the agent's last message is written before Stop fires and can't know. Stop's own `additionalContext` would continue the turn, so it isn't used for this.
- **Fail open**: if a policy crashes, it logs to stderr and allows. A broken harness must never brick a session. Guards are the exception: they are unit-tested and nearly pure. The only I/O is `guard-bash` reading `.git/HEAD` to find the current branch, and it allows the command if that read fails.
- **Zero dependencies**: Node ≥22 stdlib only, so installing the plugin never runs `npm install`.
- **Related tests only**: the Stop gate checks what changed, not the whole suite. Any `verify.*` command may contain `{files}` (the shell-quoted changed files; which count is each caller's choice, see "Scoping the gate to the session") or `{dirs}` (their directories), which `lib/verify.mjs` substitutes; with nothing to pass, that stage is skipped. An entry may be `{ "run", "files": [globs] }`: only matching changed files reach the command, and it is skipped when none match, so docs and config changes never reach strict tools. Commands without a placeholder, such as typecheck, run as written, and `format` gets the edited path appended. A command built from a list is kept under 100,000 bytes (Linux caps one `sh -c` argument at 128 KiB), so a longer list runs in batches under the stage's one time limit.
- **Detection is code, not prose**: `lib/detect.mjs` turns a project's manifests into proposed commands (`vitest related --run {files}`, `jest --findRelatedTests {files}`, `go test {dirs}`, `pytest --testmon`, …) and notes where a stack has no related-test mode. It reads files only, inside the project, and table-driven fixture tests pin it down. Within one directory, multiple stacks aren't merged (one entry has one filter); the first stack with commands wins and the rest are reported. Across directories they are: the root and each package (an immediate subdirectory, a child of `apps/`, `packages/` or `services/`, or a directory a root workspace file lists, holding a manifest) contribute their own commands, and a package's commands carry its path as `cwd`. .NET (`*.sln`, `*.slnx`, `*.csproj`) is a stack like the others.
- **A small CLI for the skills**: `bin/harness.mjs init [--write] [--force-config] [--packages <paths>]` and `verify [--all | --base <ref>]`. Skills reach it through their base directory (`<skill base dir>/../../bin/harness.mjs`), so the deterministic parts (detection, merging the `CLAUDE.md` marker block, running the checks) are tested code, and the skills keep only the judgement: confirming commands, asking the user, reporting. `verify` runs through the same `runStage` as the Stop gate, on `changedFiles(root, base?)` from `lib/git.mjs`, where `--base` adds the branch's committed changes (`<base>...HEAD`) so committed work can be checked. The gate starts from the same list and narrows it to the session (below).

- **Agents are prompts with least-privilege tools**: `reviewer` gets `Read, Grep, Glob, Bash` and must verify each finding before reporting it, and `test-writer` gets an explicit list without network tools. Skills reference them as `harness:<name>`, and a test checks that every reference resolves.

## Measuring the harness (`stats`)

The harness wants to say how much of a change it checked and what it caught. It could have said "the harness is 87% effective", and it deliberately doesn't.

- **Why no single effectiveness %.** Any such ratio has a denominator the harness can't see: the problems it missed. Failures that checks caught are in the log; of the bugs that got through, only those that reach CI, a reviewer or a revert can be found at all, and linking them is correlation ("Tracking escapes"). A score would read as if it measured quality. A number that looks like quality and isn't is worse than none, because people tune it. So `stats` reports counts and outcomes, plus one percentage whose meaning is narrow and stated.
- **What coverage means.** Verification coverage is the share of the changed files that at least one stage which *ran* looked at, from the session's last gate run (a `gave-up` run, which executes nothing on purpose, is skipped in favour of the stop before it). "Checked", not "correct": a lint pass on a file says the linter had nothing to say. The log doesn't store paths (they can be private and they aren't needed for counts), so "checked by at least one stage" is the largest set any single stage was given, which makes it a lower bound. The denominator is the files the stages can see (not deleted, not `.harness/`), so a file no check could ever look at doesn't drag it down. `n/a` for no files and `0%` with "no checks ran" for all-skipped keep a skipped gate from reading as a clean one, the same rule as `nothing-ran` in `verify`.
- **How it is recorded.** `lib/metrics.mjs` owns `.harness/state/metrics.jsonl` and its schema, like `lib/config.mjs` owns the config. The question was how policies report without writing files or hook JSON themselves. Two options: policies call `recordMetric`, or a verdict carries an optional `metrics` object that `runHook` records. I took the second: `runHook` stays the only writer (so a policy is still a pure function from input and config to a Verdict), one place adds the event, policy id and session, and one `try` makes recording unable to change a verdict. The Verdict validation is unchanged for the four kinds; `metrics` is plain data that is ignored if it isn't an object. `verify-gate` and `format-on-edit` fill in their details (stages, files given, durations) because only they have them; the guards put a rule id on a deny. Policies that have nothing to report (a tool they don't handle, the silent "no new changes" path) omit `metrics`, so nothing is recorded for them.
- **Privacy by construction.** An entry is rebuilt from a per-policy whitelist of fields, and strings are limited to short identifiers, so command text, output, file contents, env values and paths can't be recorded even by a policy bug. The guard-bash rules got stable ids for this reason.
- **Fail open.** Every function in the module catches its own errors, and `runHook` catches again. A metrics failure costs the numbers, never a verdict.

## Scoping the gate to the session

The gate's question changed from "what differs from `HEAD`?" to "what did this session change?". The first was stateless but wrong in both directions: it blocked on work the session never touched, and a commit made mid-turn emptied it. `lib/session-scope.mjs` answers the second from a snapshot that `session-context` saves at SessionStart: `HEAD`, and a content signature for each uncommitted file.

**The bias.** Every unknown leaves a file in scope. A file the snapshot doesn't list, couldn't hash or had no room for counts as changed, so the size limits cost extra checking and never skip any. A snapshot that is missing, unreadable, or points at a commit that isn't there gives exactly the old behaviour (every file that differs from `HEAD`). That fallback loses mid-session commits, as before; failing open still means "don't block because of a harness fault", not "check less".

**The decisions**

- *Scope* = the tree difference between the snapshot's commit and `HEAD`, plus uncommitted changes new since the snapshot, plus earlier uncommitted files whose signature changed (including ones now clean or gone). Only earlier work that is still uncommitted, unchanged and untouched by any commit is left out. Committing earlier work therefore brings it in: the session published it.
- *Content, not mtime*, for earlier files. A formatter or an editor rewriting the same bytes isn't a change, and a restored mtime can't hide one. The pass fingerprint still uses mtime and size, where a false "changed" only costs a re-run.
- *Trees, not history*, when `HEAD` moves. `git diff-tree` between two commits needs no ancestry, so shallow clones, amends, rebases, resets and detached heads need no special cases. The price is over-checking: a pull or branch switch brings in files the session didn't write. Filtering to the session's own commits (by reflog or author) was rejected, because a wrong guess there skips checks. What isn't in the final tree (a commit on a branch since left) can't be checked by commands that run on the working tree, and is a documented gap.
- *Only `startup` and `clear` create a snapshot*, and nothing replaces one. The hooks reference gives `source` as `startup`, `resume`, `clear`, `compact` or `fork`, and describes `session_id` only as the current session's. Its sessions pages say `/clear` starts a new session and a fork gets its own ID, and `CLAUDE_CODE_SESSION_ID` is documented to match the resumed ID on `--resume <id>`; whether compaction keeps the ID isn't stated. So the code doesn't depend on it: `resume`, `compact` and `fork` use a snapshot that exists and otherwise fall back, because one taken then would count the conversation's earlier work as "before". The docs also say SessionStart hooks may run in the background at launch, but Claude's first response waits for them, so the snapshot precedes the agent's edits.
- *`/clear` makes the previous session's work "earlier work".* That includes work it left failing. Carrying failures over was rejected: the new session's input doesn't name the old one, and "last session" is ambiguous with concurrent sessions. Instead the gate says what it left out: on every notice, once per session when there is nothing else to check, in block reasons (by name, so the agent can tell a whole-project failure in someone else's file from its own) and in the session context.
- *One file per session*, `.harness/state/sessions/<sha256 of the id>.json`, created by hard-linking a finished temp file, so concurrent sessions never read-modify-write anything shared and a second SessionStart can't overwrite. At most 50 are kept, least recently used first; an evicted session falls back.
- *The fingerprint hashes the session id when the list is scoped.* Two sessions start from different trees, so the same short list (one deleted file, say) can stand for different work, and a pass in one mustn't silence the other. Within a session, committing already-checked content leaves the list and its mtimes alone, so nothing re-runs.
- *Metrics.* Coverage's denominator is now the session's files; the number left out is recorded beside it, so 100% can't be read as "everything uncommitted". A stop with nothing in scope records nothing, like a clean tree did, so it doesn't replace the last real run's coverage.
- *`verify` picks files as before*: it is the way to check everything uncommitted. It does share the batching of long lists below.

**Large and unrunnable checks** (from the PR #20 review). Scoping made very long lists routine: one branch switch can put thousands of files in scope for the rest of the session. Two ways out were to give up on long lists (allow, and say nothing ran) or to batch them. Batching was chosen, because it still checks everything; its cost is that a command runs more than once. Separately, a block is only useful when the agent can act on it, so a command that can't be started, or a batched list that runs out of time, is reported as `notRun`: the gate allows, says so and records no pass, while `verify` still exits 1. This is a real hole: **a command that hangs inside a split list is allowed**, with the notice, not blocked. A command that wasn't split and times out still blocks, because a hanging test looks the same. In a stage with several entries the timed-out one decides; the exception is when split entries before it used over half of the shared limit, since it then never had a fair run. Since an over-checked file may be someone else's, a block reason puts the warnings (`HEAD` moved, files left out) before the command and output and budgets the output, so the cap can't cut them.

The costs are a second state file format and, with large uncommitted files, hashing at session start and at each stop (bounded at 128 MB a pass).

## Public surface

Three things outside code can depend on, each kept small:
- `runHook(event, input)` for hooks (one entry point, `hooks/run.mjs`).
- The config file: per stage, a string or `{ run, files, cwd }` (or an array of them), with `{files}`/`{dirs}`, plus `protectedPaths`, `blockedCommands`, `stopGate` and `formatTimeoutSec`. Both entry forms normalize to one internal shape in `lib/config.mjs`, so the object form adds schema but no second code path.
- The CLI: three subcommands (`init`, `verify`, `stats`) and a handful of flags (`stats --escapes` is the only one that uses the network). The skills test reads the subcommand list from the CLI module, so a skill can't call one that doesn't exist.

**Monorepos (0.2.0).** One command per stage can't express "each package's own tests in its own directory". The two ways out were a single generated shell command that loops over the packages, or extending the schema; I extended the schema: an entry may have a `cwd`, and a stage may be an array of entries.

- *Why not a shell loop.* `{files}` is substituted with every changed file, root-relative. A loop would have to split that list per package, strip each package's prefix and `cd` in POSIX `sh`, inside a string that also has to survive JSON, the shell's quoting and `files` filters written against root-relative paths. That logic is the part most likely to be wrong, it would be generated text nobody can unit-test, and the user would have to read and edit it. A `cwd` field is the same logic written once, in `planStage`, with table-driven tests.
- *Why it stays small.* `cwd` is one more key on the object form, and the array form is the same entry repeated. `lib/config.mjs` is still the only module that knows the schema: it validates (`cwd` must be relative with no `..`, so a config can't point outside the project) and normalizes (one entry stays an object, so every single-stack config and every consumer that reads `config.verify.<stage>` is unchanged; several become an array, read through `stageEntries`). `runStage` runs the entries in order, stops at the first failure and gives the whole stage one time limit, so the gate's existing deadline arithmetic still holds and its callers see one result per stage.
- *Semantics.* With `cwd`, only changed files below it count, and they are made relative to it before the `files` globs, `{files}` and `{dirs}` are applied. The filter is therefore written as if the package were the repo (`**/*.ts`), which is what detection reuses per stack and what a human editing the config expects. A command with a `cwd` and no placeholder (`dotnet test`) runs only when something below it changed, which a bare `dotnet test` in a shell loop could not do.
- *.NET has no related-test mode.* `dotnet test` is proposed (it is what the project runs), but the note says it runs the whole suite when any `.cs`, `.csproj`, `.razor` or props/targets file changes, and the skill asks before keeping it. This is the same rule as for Rust, with the opposite default: the user named `dotnet test` as the command, so it is proposed and flagged, not silently decided and not silently omitted.
- *`init --packages`.* The skill has to ask which packages the gate should check. Removing entries from several arrays in `config.json` by hand is easy to get wrong, so `init` takes `--packages a,b` and detection filters instead. The package list is also printed (`packages`) so the question has something to ask about.
- *Root and packages together.* A root project's commands have no `cwd` and see every file. So a package whose primary stack is the root's, and whose stages the root also proposes (a nested `e2e/` or `fuzz/` project, the `src/` and `tests/` projects of a root solution) is left out by default, with a note saying so: proposing it would run the same checks twice, and for `dotnet test` that means the whole suite once per project. This also keeps a single-stack repo's proposal what it was before packages existed. An explicit `--packages` is taken as given, so the user can still add such a package, and then gets a "may run twice" note. A package inherits its lockfile, tool configs (eslint, prettier, biome) and, since `monorepo-gaps`, tool dependencies from the root, because those are found by walking up.

The object form is the costliest addition, since every user config can now hold it. It's justified because without it `{files}` hands `README.md` to eslint, pytest or `go vet`, and the only alternative was asking every tool to tolerate arbitrary paths. The CLI is the cheapest way to keep detection and file merging testable instead of leaving them as instructions the model re-derives on each run.

## Workspaces, root tools and solution `tsconfig.json`

Three places where a monorepo's proposal was incomplete or wrong. The decisions were made during an unattended run and are the user's to reverse.

**Workspace files**

- *Union, never a filter.* The directories a root workspace file lists are added to the ones the layout finds. Restricting packages to the workspace would drop ones already proposed, such as a Go tool beside a pnpm workspace. So an `exclude` or `!` pattern only limits what that file adds.
- *A parser per format, for the list only.* With no dependencies, YAML, TOML and `go.work` are read just far enough to find the list. Everything else is a note naming the line or pattern. A guessed directory would become a `cwd` in the config; a missing one is visible in `packages`.
- *One walk, no regexes.* Patterns are matched segment by segment while walking only directories some pattern can still reach, with caps on patterns, depth (8), directories read (5,000) and matches (400). Compiling project text to a regex (as `lib/glob.mjs` does for the user's own globs) could backtrack badly. `..`, absolute paths and symlinks are never followed, and a file or manifest that links outside the project isn't read.
- *The cap of 40 packages* keeps layout packages first, so listing more in a workspace can't push out one proposed before.

**Root tool dependencies**

- *Only where the package says nothing.* A tool is inherited when the package has none of its own for that stage, no script named for the stage (an `ng test` package doesn't use the root's Jest) and no lockfile of its own (it installs separately).
- *Never twice.* The root's commands have no `cwd` and see every file, and a root that lists a tool always proposes its stage. So an inherited entry is proposed only when the root's isn't, which in practice means `--packages` without the root. Proposing it always would have doubled lint and format in every such repo. An inherited command also doesn't make `node` the primary stack over a package's own Python or Go commands.

**Solution-style `tsconfig.json`**

The old proposal, `tsc --noEmit`, exits 0 on a solution config whatever the code says. The roadmap suggested `tsc -b`. Run against real TypeScript 5.6.3 and 5.9.3 (installed in other local projects; fixtures in a temporary directory):

| Command | Result |
| ------- | ------ |
| `tsc --noEmit` on the solution | passes with a type error present |
| `tsc -b` | writes `.js`, `.d.ts` and `.tsbuildinfo` |
| `tsc -b --noEmit` | still writes `.tsbuildinfo`; fails (TS6310) when one project references another |
| `tsc --noEmit -p <project>` | writes `.tsbuildinfo` when the project is `composite` or `incremental` |
| the same with `--composite false --incremental false` | writes nothing; TS5069 if `composite` was all that allowed `declarationMap`, `emitDeclarationOnly` or `isolatedDeclarations`, fixed by `--declaration true` |
| the same on a project that imports from a referenced one | TS6305: the referenced output isn't built |

So the command checks each referenced project that has no references of its own, with those flags (`--declaration true` when `composite` is set, which `composite` implies anyway), and the rest are named as unchecked. Checking some projects was preferred to proposing nothing; the note keeps the gap visible. Building into a temporary directory was rejected: it needs a generated config in or around the tree and a cleanup step.

**What stays as it was.** An existing `tsc --noEmit` proposal for a non-solution config is unchanged even when it writes a `.tsbuildinfo` (`incremental` is common in Next.js projects, where the file is ignored by git); a note offers the quiet flags. The TypeScript commands that are new, for packages only a workspace file lists and for packages under a solution root, write nothing or aren't proposed. The rule covers `tsc` only: other stacks' commands are proposed as before, and `cargo check` writes `target/` and `mypy` a cache.

**Modules.** Parsing lives in `lib/workspaces.mjs` and `lib/tsconfig.mjs`, which get file access as functions from `lib/detect.mjs`. That keeps the "inside the project" rule in one place and `detect.mjs` readable.

## Tracking escapes

`stats --escapes` sets what was reported later beside what was covered. It was designed and built in an unattended run, so these decisions are the user's to reverse.

**What a pass records.** The gate fingerprint hashes mtimes and can't be matched to anything later. Two things could be: the commit `HEAD` pointed to, or the content checked. A commit id fails where it matters: the gate usually passes *before* the commit exists, and this repo's own squash merges (like rebases and amends) replace the ids. So a pass records, per file a passing stage covered, `sha256(path, git blob id)`. Git computes the blob id (`hash-object`), so attributes and line-ending filters match what a commit will hold. Files are hashed before the checks and again after, and only unchanged ones are recorded, so an autofix or a concurrent edit is never claimed as checked. A hash of both, rather than either, keeps paths and blob ids out of the log.

- *Evidence never costs checks.* `hash-object` runs the project's clean filters, which can hang or always fail. Retrying around bad files without a bound of its own could spend the gate's whole budget before the first stage (found in review). Each pass now has a small budget (20 s, and no more than a tenth of what is left), gives up at the first timeout and caps failed runs. A missing record is acceptable; a check that didn't run is not. The timeout's SIGKILL reaches git alone, so a hung clean filter can outlive it (seen with a filter that only sleeps). Killing a process group would need an asynchronous spawn in place of `execFileSync`; not done.
- *Covered files only, not every file in scope.* A file no stage looked at didn't get past a check. It shows as unmatched, which makes a link `partial`.
- *Passes only.* Blocks, `nothing-ran`, `not-run` and `gave-up` stops let nothing "pass".
- *A separate log* (`lib/passes.mjs`), not new fields on the metrics entry. The metrics log records every guard check and rotates at 1 MiB, which can be days; a revert arrives later than that. A second file keeps the metrics schema untouched, and old logs read as before.

**What a link means**, and no more: a pass made before the report recorded the same content that the reported change holds. Not that the problem is in that file, that a command could have found it, or that the report is right. So the words are "linked", never "missed", and there is no rate: the numerator is only what was reported and could be matched.

**Never guess.** Everything short of an exact match has its own name.

- Only a commit that names its target counts (`This reverts commit`, `Fixes: <id>`, `fixup!`/`amend!` with one matching subject). The sketch's "a fix-up commit within N days" would need file or line overlap to pick a target, which in an active repository links almost any `fix:` to almost any earlier change. Such commits are counted as naming nothing. With explicit targets there is no N: `--since` (default 30 days) bounds the reports, not their age relative to the target.
- A file recorded by two sessions is `ambiguous`; all are listed and none chosen.
- A pass after the report doesn't count. It is the strict reading of "got past", at a known cost: an agent that pushes and stops after CI has already failed shows as `passed-after`.
- Reviews are classified by structure (a change request, comments on lines), not by reading their text. In this repository reviewers post summary-only comment reviews, so its findings show as unclassified. That is the honest answer; a text heuristic would not be.
- A review's line comments narrow the match to the commented files, and every one of them stays in the count. A CI failure can't be narrowed, so it takes everything the branch changed up to the failing commit.

**Say when it wasn't all read** (from the PR #22 review, which found four places where missing data read as a clean or a full answer). The commit's own change is a narrower comparison than a branch's, so falling back to it silently can turn `partly` into `linked`. It is used only when there is no base: the commit is on the default branch (by name *and* by what the local branches contain), already in the base, or has no pull request among all of them. No merge base, a cut shallow history, an unread pull request or unread comments leave the event unmatched and the source partial. git is also kept from fetching: reading a missing object in a partial clone would use the network from an `--offline` scan.

**Network and trust.** `lib/github.mjs` is the only code that runs `gh`, only `api --method GET` with an argument array, only from this command (no hook), with bounds on records, calls and time. Responses are rebuilt field by field with shape checks; nothing a person wrote is kept, and `gh`'s error output is never shown, so output and storage can't carry review text, tokens in URLs or terminal escapes. Failures map to fixed reasons and read `not checked`, never zero. Commits are not fetched: that is a second network path that changes the repository, for the few cases where a branch commit is missing locally.

**Where results live.** Nowhere: `--escapes` computes them each time, so nothing goes stale and the pass log is the only new storage. A flag on `stats` rather than a subcommand puts escapes in the same report as coverage, and plain `stats` says they weren't checked.

## Synthesis decision

I compared two whole shapes (single-model synthesis; no multi-model arena runners were available here):

- **A. Copy-in template** (`npx create-harness` writes `.claude/` into each repo). It's simple, but every repo ends up with its own copy that drifts. That's a hand-synced list across repos, and fixes don't propagate.
- **B. Plugin plus a per-project config file** (chosen). The behavior lives in one place, and a project only states facts about itself (its commands and protected paths).

B is the base. From A I kept generating `CLAUDE.md` into the project, because project knowledge belongs to the project.

## Tradeoffs accepted

- We accept depending on Claude Code's plugin system in exchange for zero drift. `AGENTS.md` keeps the instructions readable by other agents, but hooks are Claude Code-only.
- We accept a Stop gate that slows the end of a turn in exchange for agents never claiming "done" with red checks. `maxAttempts` bounds the cost.
- We accept fail-open policies in exchange for never blocking a session because of a harness bug.

## Alternatives considered

- **Copy-in template**: see above. Shallow, because each repo has to understand and maintain the harness internals.
- **One script per hook in hooks.json**: hooks.json becomes a second policy list, and each script re-implements config loading and output formatting.

## Open questions and risks

- ~~Should the Stop gate run the full test suite, or only tests related to changed files?~~ Decided in step 3: only related files, through `{files}`.
- ~~Should guard-bash also confirm `git push` to non-protected branches, or only deny force-push to main?~~ Decided by default on 2026-11-30, during an unattended run, and reversible by the user: no confirmation for pushes to non-protected branches (the status quo).
- ~~Do we also want Cursor/Codex adapters for the skills, or is Claude Code the only target?~~ Decided by default on 2026-11-30, during an unattended run, and reversible by the user: Claude Code is the only target, with no Cursor or Codex adapters for now.

## Next implementation step

0.4.0 releases everything up to `dogfood-monorepo`. After its release PR is merged, tag `harness--v0.4.0` and create the GitHub release (README, "Release checklist" step 4), once the user gives the go-ahead. No roadmap step is planned after that. What is still open, none of it scheduled (details in [the roadmap](../ROADMAP.md)): a person using the harness in an interactive session; `harness-init` and `ship` in an interactive session (both ran headlessly only); live compaction and forks; an escape linked from CI or a review in a real project; test commands where dependencies aren't installed, and file filters that miss non-source files tests read; `harness-init` replacing a `CLAUDE.md` block that has no config behind it.

The plugin icon (follow-up 8) waits until a public-directory submission is planned. Releases aren't tagged without the user's go-ahead.

Follow-ups, from the ROADMAP known gaps (their numbers are kept because the completion log cites them):

1. ~~**Track escapes.**~~ Done: see "Tracking escapes". Still open: the only links from live use are two `git` reverts in a made-up workspace (one linked, one partly); pull request conversation comments and non-Actions CI aren't read, pass records don't travel between checkouts, and a report that beats the gate pass isn't linked. Don't read coverage as quality, or an empty escape list as safety.
2. ~~**Finish the dogfood.**~~ Done: `harness-init` as a skill and `ship` (both headless), and interactive sessions running the hooks, five other skills and both agents (the implementing agent sent the prompts through a pseudo-terminal), ran on the final code, after the gate, agents and other skills had run on OnLah. A real session's gate pass was linked after a revert. Still open: see "Next implementation step".
3. ~~**Scope the Stop gate to the session's own changes.**~~ Done: see "Scoping the gate to the session". Still open: commits that left the checked-out tree aren't checked, a fallback session misses mid-session commits, and a large change set that fits in one command can still time a stage out on every turn.
4. ~~**Close the cheapest guard gaps**~~ Done: scripts piped or here-stringed into a shell are checked, `allowPaths` exempts exact paths such as `.env.example`, and `**/.git/**` is protected.
5. ~~**Fit Claude Code's 10,000-character hook-string cap.**~~ Done: `runHook` caps reasons and context at 9,500 characters. The reference doesn't say whether `reason` shares the cap, so it uses the same limit. A monorepo's session context is still the likeliest to approach it.
6. ~~**Monorepo gaps**~~ Done: see "Workspaces, root tools and solution `tsconfig.json`". `tsc -b` isn't proposed, because it writes files. Still open: workspace files below the root aren't read, and projects that reference other projects aren't type-checked.
7. ~~**Second test runners**~~ Done: `harness-init` notes a `test` script that starts a runner other than the proposed one. A single runner whose config matches only some test files still goes unnoticed.
8. **Plugin icon** (`ICON_MISSING`): waits until a public-directory submission is planned.
9. ~~**Guard redirects**~~ Done: `bash -`, redirects on a shell that reads a script and a literal `\n` in `printf` or `echo` text no longer get past the piped-script check. The push rules also ignore redirections now, so `git push -f origin 2>&1` on `main` is blocked. What still gets past is in the `guard-redirects` known gaps; the notable one is zsh piping past a producer's redirect.
