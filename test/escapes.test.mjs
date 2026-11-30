// Escape tracking against real temp git repos, with a stub `gh` as the only gh on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { findEscapes, LIMITS } from "../lib/escapes.mjs";
import { LIMITS as GITHUB_LIMITS } from "../lib/github.mjs";
import { contentKeys, recordPass } from "../lib/passes.mjs";
import { buildReport, renderReport, withEscapes } from "../lib/stats.mjs";
import { comment, commentsRoute, ghStub, pull, pullsRoute, review, reviewsRoute, run, runsRoute } from "./gh-stub.mjs";
import { git, makeProject, makeRepo, writeFile } from "./helpers.mjs";

const SINCE = new Date("2026-11-01T00:00:00Z");
const NOW = new Date("2026-11-30T00:00:00Z");
const day = (d, t = "10:00") => `2026-11-${String(d).padStart(2, "0")}T${t}:00Z`;

const repo = (files = { "src/a.ts": "a0\n", "src/b.ts": "b0\n", "README.md": "r\n" }) => {
  const root = makeRepo(undefined, files);
  git(root, "branch", "-M", "main");
  return root;
};
const head = (root) => git(root, "rev-parse", "HEAD").trim();

/** Run a git command that creates commits, dated `iso`. */
function at(root, iso, ...args) {
  const env = { ...process.env, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso };
  execFileSync("git", args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  return head(root);
}

/** Write `files` (null deletes) and commit them. */
function commit(root, iso, message, files = {}) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, path));
    else writeFile(root, path, content);
  }
  git(root, "add", "-A");
  return at(root, iso, "commit", "-q", "--allow-empty", "-m", message);
}

/** A gate pass at `iso` that checked `paths` as they are now. */
function pass(root, iso, paths, session = "s1", cwd = root) {
  const ok = recordPass(cwd, { session, before: contentKeys(cwd, paths), checked: paths, stages: ["test"] }, { now: new Date(iso) });
  assert.ok(ok, `recorded ${paths}`);
}

const scan = (root, options = {}) => findEscapes(root, { since: SINCE, now: NOW, offline: true, ...options });
const online = (root, routes, options = {}) => {
  const stub = ghStub(routes);
  return { ...scan(root, { offline: false, env: stub.env, ...options }), calls: stub.calls };
};
/** The parts of an event most cases compare. */
const brief = (e) => ({
  kind: e.kind,
  status: e.status,
  ...(e.reason ? { reason: e.reason } : {}),
  files: e.files,
  matched: e.matched,
  sessions: e.passes.map((p) => p.session),
});
const linked = (kind, files = 1, sessions = ["s1"]) => ({ kind, status: "linked", files, matched: files, sessions });
const unlinked = (kind, reason, files = 0) => ({ kind, status: "unlinked", reason, files, matched: 0, sessions: [] });

// ---------------------------------------------------------------- git

/** A checked change to src/a.ts, committed. */
function checkedChange(root, { passAt = day(10), commitAt = day(10, "11:00") } = {}) {
  writeFile(root, "src/a.ts", "a1\n");
  if (passAt) pass(root, passAt, ["src/a.ts"]);
  return commit(root, commitAt, "feat: change a");
}

test("a revert is linked to the pass that checked the reverted content", () => {
  const root = repo();
  const target = checkedChange(root);
  const by = at(root, day(12), "revert", "--no-edit", target);
  const result = scan(root);
  assert.deepEqual(result.events, [
    {
      source: "git",
      kind: "revert",
      at: "2026-11-12T10:00:00.000Z",
      target,
      by,
      status: "linked",
      files: 1,
      matched: 1,
      passes: [{ session: "s1", ts: "2026-11-10T10:00:00.000Z", stages: ["test"] }],
    },
  ]);
  assert.deepEqual(result.sources.git, { state: "checked" });
  assert.deepEqual(result.passRecords, { count: 1, since: "2026-11-10T10:00:00.000Z", bySession: { s1: 1 }, skipped: 0 });
});

test("squash merge, rebase and amend: content is matched, not commit ids", () => {
  const cases = [
    {
      name: "a squash merge of two commits, each checked by another session",
      history: (root) => {
        git(root, "checkout", "-q", "-b", "feat");
        writeFile(root, "src/a.ts", "a1\n");
        pass(root, day(10), ["src/a.ts"], "s1");
        commit(root, day(10, "11:00"), "one");
        writeFile(root, "src/b.ts", "b1\n");
        pass(root, day(11), ["src/b.ts"], "s2");
        commit(root, day(11, "11:00"), "two");
        git(root, "checkout", "-q", "main");
        git(root, "merge", "-q", "--squash", "feat");
        git(root, "branch", "-q", "-D", "feat");
        return at(root, day(12), "commit", "-q", "-m", "feat: both (#1)");
      },
      expected: linked("revert", 2, ["s1", "s2"]),
    },
    {
      name: "a rebase onto a main that moved other files",
      history: (root) => {
        git(root, "checkout", "-q", "-b", "feat");
        checkedChange(root);
        git(root, "checkout", "-q", "main");
        commit(root, day(11), "other", { "src/b.ts": "b1\n" });
        git(root, "checkout", "-q", "feat");
        const target = at(root, day(12), "rebase", "-q", "main");
        git(root, "checkout", "-q", "main");
        git(root, "merge", "-q", "--ff-only", "feat");
        return target;
      },
      expected: linked("revert"),
    },
    {
      name: "a squash merge where main had changed the same file: the merged content was never checked",
      history: (root) => {
        const lines = (first, last) => `${first}\n2\n3\n4\n5\n6\n7\n8\n${last}\n`;
        commit(root, day(9), "long", { "src/a.ts": lines("1", "9") });
        git(root, "checkout", "-q", "-b", "feat");
        writeFile(root, "src/a.ts", lines("mine", "9"));
        pass(root, day(10), ["src/a.ts"]);
        commit(root, day(10, "11:00"), "mine");
        git(root, "checkout", "-q", "main");
        commit(root, day(11), "theirs", { "src/a.ts": lines("1", "theirs") });
        git(root, "merge", "-q", "--squash", "feat");
        return at(root, day(12), "commit", "-q", "-m", "squash");
      },
      expected: unlinked("revert", "no-match", 1),
    },
    {
      name: "an amend that changed one file after the pass",
      history: (root) => {
        writeFile(root, "src/a.ts", "a1\n");
        writeFile(root, "src/b.ts", "b1\n");
        pass(root, day(10), ["src/a.ts", "src/b.ts"]);
        commit(root, day(10, "11:00"), "both");
        writeFile(root, "src/b.ts", "b2 never checked\n");
        git(root, "add", "-A");
        return at(root, day(11), "commit", "-q", "--amend", "--no-edit");
      },
      expected: { kind: "revert", status: "partial", files: 2, matched: 1, sessions: ["s1"] },
    },
  ];
  for (const { name, history, expected } of cases) {
    const root = repo();
    const target = history(root);
    at(root, day(20), "revert", "--no-edit", target);
    const result = scan(root);
    assert.deepEqual(result.events.map(brief), [expected], name);
    assert.equal(result.events[0].target, target, name);
  }
});

test("why an event is not linked, or ambiguous", () => {
  const cases = [
    { name: "no pass records at all", setup: (root) => checkedChange(root, { passAt: null }), expected: unlinked("revert", "no-records", 1) },
    {
      name: "records of other content",
      setup: (root) => {
        writeFile(root, "src/b.ts", "b1\n");
        pass(root, day(9), ["src/b.ts"]);
        git(root, "checkout", "-q", "--", "src/b.ts");
        return checkedChange(root, { passAt: null });
      },
      expected: unlinked("revert", "no-match", 1),
    },
    { name: "the only pass came after the revert", setup: (root) => checkedChange(root, { passAt: day(25) }), expected: unlinked("revert", "passed-after", 1) },
    {
      name: "two sessions passed the same content",
      setup: (root) => {
        writeFile(root, "src/a.ts", "a1\n");
        pass(root, day(9), ["src/a.ts"], "s1");
        pass(root, day(10), ["src/a.ts"], "s2");
        return commit(root, day(10, "11:00"), "a");
      },
      expected: { kind: "revert", status: "ambiguous", files: 1, matched: 1, sessions: ["s1", "s2"] },
    },
    {
      name: "one session passed it twice: its first pass",
      setup: (root) => {
        writeFile(root, "src/a.ts", "a1\n");
        pass(root, day(9), ["src/a.ts"]);
        pass(root, day(10), ["src/a.ts"]);
        return commit(root, day(10, "11:00"), "a");
      },
      expected: linked("revert"),
      ts: "2026-11-09T10:00:00.000Z",
    },
    { name: "a deletion has no content to match", setup: (root) => commit(root, day(10), "drop", { "src/a.ts": null }), expected: unlinked("revert", "no-content") },
    { name: "harness files alone are not check input", setup: (root) => commit(root, day(10), "cfg", { ".harness/progress.md": "x\n" }), expected: unlinked("revert", "no-content") },
  ];
  for (const { name, setup, expected, ts } of cases) {
    const root = repo();
    const target = setup(root);
    at(root, day(20), "revert", "--no-edit", target);
    const result = scan(root);
    assert.deepEqual(result.events.map(brief), [expected], name);
    if (ts) assert.equal(result.events[0].passes[0].ts, ts, name);
  }
});

test("only a commit that names its target is matched; others are counted, never guessed", () => {
  const cases = [
    { name: "a Fixes trailer", message: (t) => `fix: a\n\nFixes: ${t.slice(0, 12)} ("feat: change a")`, expected: [linked("fixes")] },
    { name: "a Fixes trailer in capitals", message: (t) => `repair\n\nFixes: ${t.toUpperCase()}`, expected: [linked("fixes")] },
    { name: "a fixup! of a unique subject", message: () => "fixup! feat: change a", expected: [linked("fixup")] },
    { name: "an amend! of it", message: () => "amend! feat: change a", expected: [linked("fixup")] },
    { name: "a fixup! of a fixup!", message: () => "fixup! fixup! feat: change a", expected: [linked("fixup")] },
    { name: "a revert line inside a squashed body", message: (t) => `feat: other (#2)\n\n* try\n\n    This reverts commit ${t}.`, expected: [linked("revert")] },
    { name: "the same commit named twice is one event", message: (t) => `x\n\nThis reverts commit ${t}.\nThis reverts commit ${t.slice(0, 10)}.`, expected: [linked("revert")] },
    { name: "an unknown commit", message: () => `x\n\nThis reverts commit ${"1".repeat(40)}.`, expected: [unlinked("revert", "target-not-found")] },
    { name: "a fixup! of no known subject", message: () => "fixup! feat: nothing like it", expected: [unlinked("fixup", "target-not-found")] },
    { name: "a revert naming nothing", message: () => 'Revert "feat: change a"', expected: [], unidentified: { reverts: 1, fixCommits: 0 } },
    { name: "a fix naming nothing, on the same file", message: () => "fix(a): repair it", expected: [], unidentified: { reverts: 0, fixCommits: 1 } },
    { name: "an issue number is not a commit", message: () => "chore: x\n\nFixes #12", expected: [], unidentified: { reverts: 0, fixCommits: 0 } },
    { name: "an ordinary commit", message: () => "feat: more", expected: [], unidentified: { reverts: 0, fixCommits: 0 } },
  ];
  for (const { name, message, expected, unidentified = { reverts: 0, fixCommits: 0 } } of cases) {
    const root = repo();
    const target = checkedChange(root);
    commit(root, day(20), message(target), { "src/a.ts": "a2\n" });
    const result = scan(root);
    assert.deepEqual(result.events.map(brief), expected, name);
    assert.deepEqual(result.unidentified, { ...unidentified, reviews: 0 }, name);
  }
});

test("a fixup! whose subject two earlier commits share is ambiguous, and a commit off its history doesn't count", () => {
  const root = repo();
  commit(root, day(5), "wip", { "src/a.ts": "a1\n" });
  commit(root, day(6), "wip", { "src/a.ts": "a2\n" });
  commit(root, day(20), "fixup! wip", { "src/a.ts": "a3\n" });
  assert.deepEqual(scan(root).events.map(brief), [{ kind: "fixup", status: "ambiguous", reason: "several-targets", files: 0, matched: 0, sessions: [] }]);

  const other = repo();
  const target = checkedChange(other);
  git(other, "checkout", "-q", "-b", "side", "HEAD~1");
  commit(other, day(11), "feat: change a", { "src/b.ts": "side\n" });
  git(other, "checkout", "-q", "main");
  commit(other, day(20), "fixup! feat: change a", { "src/a.ts": "a2\n" });
  git(other, "merge", "-q", "--no-edit", "side");
  const [event] = scan(other).events;
  assert.deepEqual([event.status, event.target], ["linked", target]);
});

test("a reverted merge is compared with the parent it went back to", () => {
  const root = repo();
  git(root, "checkout", "-q", "-b", "feat");
  checkedChange(root);
  git(root, "checkout", "-q", "main");
  commit(root, day(11), "main moves", { "src/b.ts": "b1\n" });
  const merge = at(root, day(12), "merge", "-q", "--no-ff", "--no-edit", "feat");
  at(root, day(20), "revert", "--no-edit", "-m", "1", merge);
  assert.deepEqual(scan(root).events.map(brief), [linked("revert")]);
  const body = git(root, "log", "-1", "--format=%B");
  assert.match(body, /reversing\s+changes made to [0-9a-f]{40}/, "git still writes the line this reads");
});

test("only reports inside the window are listed; targets may be older", () => {
  const root = repo();
  const target = checkedChange(root);
  at(root, day(12), "revert", "--no-edit", target);
  assert.deepEqual(scan(root, { since: new Date(day(13)) }).events, []);
  assert.equal(scan(root, { since: new Date(day(11)) }).events.length, 1);
});

test("a project in a repository subdirectory matches its own files, relative to it", () => {
  const top = repo({ "app/src/a.ts": "a0\n", "other/x.ts": "x0\n" });
  const app = join(top, "app");
  writeFile(top, "app/src/a.ts", "a1\n");
  writeFile(top, "other/x.ts", "x1\n");
  pass(top, day(10), ["src/a.ts"], "s1", app);
  const target = commit(top, day(10, "11:00"), "both");
  at(top, day(20), "revert", "--no-edit", target);
  assert.deepEqual(scan(app).events.map(brief), [linked("revert")]);
});

test("history that can't be read: not a repository, an unborn HEAD, a shallow clone", () => {
  const none = scan(mkdtempSync(join(tmpdir(), "harness-nogit-")));
  for (const source of ["git", "ci", "reviews"]) assert.deepEqual(none.sources[source], { state: "not-checked", reason: "git can't read a repository here" }, source);

  const unborn = makeProject();
  git(unborn, "init", "-q");
  assert.deepEqual([scan(unborn).sources.git, scan(unborn).events], [{ state: "checked" }, []]);

  const root = repo();
  const target = checkedChange(root);
  at(root, day(20), "revert", "--no-edit", target);
  const shallow = mkdtempSync(join(tmpdir(), "harness-shallow-"));
  git(shallow, "clone", "-q", "--depth", "2", `file://${root}`, "c");
  // The target is the boundary commit: without its parent, its change is unknown.
  const cut = scan(join(shallow, "c"));
  assert.deepEqual(cut.events.map(brief), [unlinked("revert", "target-not-found")]);
  assert.equal(cut.sources.git.state, "partial");
});

/** A shallow clone of `root`'s checked-out branch, `depth` commits deep, with its pass records. */
function shallowClone(root, depth, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "harness-shallow-"));
  git(dir, "clone", "-q", "--depth", String(depth), ...args, `file://${root}`, "c");
  const clone = join(dir, "c");
  if (existsSync(join(root, ".harness"))) cpSync(join(root, ".harness"), join(clone, ".harness"), { recursive: true });
  return clone;
}

test("a shallow clone cut inside the window is partly checked, never 'none found'", () => {
  const root = repo();
  const target = checkedChange(root);
  at(root, day(20), "revert", "--no-edit", target);
  commit(root, day(21), "chore: later");
  assert.deepEqual(scan(root).events.map(brief), [linked("revert")]);

  const clone = shallowClone(root, 1);
  const result = scan(clone);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.sources.git, { state: "partial", reason: "a shallow clone: its history is cut inside the window" });
  const text = renderReport(withEscapes(buildReport([], { scope: "last" }), result));
  assert.match(text, /^reverts and fix-ups {5}none found; partly checked: a shallow clone/m);

  // A project in a subdirectory of the clone sees the cut too.
  mkdirSync(join(clone, "src"), { recursive: true });
  assert.equal(scan(join(clone, "src")).sources.git.state, "partial");

  // Cut before the window: everything in it is here.
  assert.deepEqual(scan(clone, { since: new Date(day(22)) }).sources.git, { state: "checked" });
});

test("a fix-up isn't called unique when not all history was read", () => {
  const root = repo();
  commit(root, "2026-10-01T00:00:00Z", "feat: old");
  commit(root, day(20), "fixup! feat: nothing", { "src/a.ts": "a1\n" });
  const clone = shallowClone(root, 2);
  assert.deepEqual(scan(clone).sources.git, {
    state: "partial",
    reason: "not all history was read, so another commit may share a fix-up's subject; 1 event couldn't be compared (the events list says why)",
  });
});

test("a partial clone is read as it is: nothing is fetched, whatever git's version", () => {
  const origin = repo();
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  const clone = () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-partial-"));
    git(dir, "clone", "-q", "--filter=blob:none", `file://${origin}`, "c");
    const root = join(dir, "c");
    // The clone commits below; CI has no global identity.
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Test");
    git(root, "config", "commit.gpgsign", "false");
    return root;
  };
  const clones = [clone(), clone(), clone()];
  // A commit made after the clones: only the remote has it.
  git(origin, "checkout", "-q", "-b", "later");
  const only = commit(origin, day(6), "remote only", { "src/a.ts": "remote\n" });
  const here = (root) => {
    try {
      execFileSync("git", ["cat-file", "-e", only], { cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  for (const root of clones) commit(root, day(20), `x\n\nThis reverts commit ${only}.`);

  // A git too old to know GIT_NO_LAZY_FETCH, stood in for by one that never sees it.
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const old = mkdtempSync(join(tmpdir(), "harness-oldgit-"));
  writeFileSync(join(old, "git"), `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nexec '${real}' "$@"\n`);
  chmodSync(join(old, "git"), 0o755);

  const [current, older, control] = clones;
  const expect = (root, name) => {
    const result = scan(root);
    assert.deepEqual(result.events.map(brief), [unlinked("revert", "target-not-found")], name);
    assert.equal(result.sources.git.state, "partial", name);
    assert.equal(here(root), false, `${name}: not fetched`);
  };
  expect(current, "this git");
  const path = process.env.PATH;
  process.env.PATH = `${old}${delimiter}${path}`;
  try {
    expect(older, "an older git");
  } finally {
    process.env.PATH = path;
  }
  // The control: unrestricted, asking for the commit does fetch it, so the checks above mean something.
  assert.equal(here(control), false);
  git(control, "rev-parse", "--verify", "--quiet", `${only}^{commit}`);
  assert.equal(here(control), true, "this setup does fetch lazily when allowed");
});

test("bounded: too many commits or events make the source partial", () => {
  const root = repo();
  const target = checkedChange(root);
  for (const d of [20, 21, 22]) commit(root, day(d), `x${d}\n\nThis reverts commit ${target}.`);
  const few = scan(root, { limits: { ...LIMITS, events: 2 } });
  assert.equal(few.events.length, 2);
  assert.deepEqual(few.sources.git, { state: "partial", reason: "only the newest 2 events are listed" });
  const short = scan(root, { limits: { ...LIMITS, commits: 2 } });
  assert.deepEqual(short.sources.git, { state: "partial", reason: "only the newest 2 commits were read" });
});

// ---------------------------------------------------------------- gh

/** main, plus a branch of two checked commits (a, then b and the README) that is squash-merged. */
function pullFixture() {
  const root = repo();
  const base = head(root);
  git(root, "checkout", "-q", "-b", "feat");
  writeFile(root, "src/a.ts", "a1\n");
  pass(root, day(10), ["src/a.ts"]);
  const first = commit(root, day(10, "11:00"), "one");
  writeFile(root, "src/b.ts", "b1\n");
  pass(root, day(11), ["src/b.ts"]);
  const tip = commit(root, day(11, "11:00"), "two", { "README.md": "unchecked\n" });
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--squash", "feat");
  const squash = at(root, day(12), "commit", "-q", "-m", "squash");
  return { root, base, first, tip, squash };
}
const partly = (kind, matched, files) => ({ kind, status: "partial", files, matched, sessions: ["s1"] });

test("a failed CI run is matched through what the commit's branch changed", () => {
  const f = pullFixture();
  const cases = [
    { name: "the pull request's head: the whole branch", pulls: [pull(7, { head: f.tip, base: f.base })], runs: [run(f.tip)], expected: partly("ci-failure", 2, 3), pr: 7 },
    {
      name: "an earlier commit, found by its branch name",
      pulls: [pull(7, { head: f.tip, base: f.base, ref: "feat" })],
      runs: [run(f.first, { branch: "feat" })],
      expected: linked("ci-failure"),
      pr: 7,
    },
    {
      name: "a branch whose pull requests don't contain the commit isn't guessed",
      pulls: [pull(7, { head: f.squash, base: f.base, ref: "feat" })],
      runs: [run(f.tip, { branch: "feat" })],
      expected: unlinked("ci-failure", "pull-unknown"),
    },
    {
      name: "two pull requests from the branch contain it",
      pulls: [pull(7, { head: f.tip, base: f.base, ref: "feat" }), pull(8, { head: f.tip, base: f.base, ref: "feat" })],
      runs: [run(f.first, { branch: "feat" })],
      expected: { ...unlinked("ci-failure", "several-pulls"), status: "ambiguous" },
    },
    {
      name: "two pull requests have it as their head",
      pulls: [pull(7, { head: f.tip, base: f.base }), pull(8, { head: f.tip, base: f.base })],
      runs: [run(f.tip)],
      expected: { ...unlinked("ci-failure", "several-pulls"), status: "ambiguous" },
    },
    {
      name: "a fork's run on a branch of the same name isn't this repository's pull request",
      pulls: [pull(7, { head: f.tip, base: f.base, ref: "feat" })],
      runs: [run(f.first, { branch: "feat", repo: "someone/fork" })],
      expected: linked("ci-failure"),
    },
    {
      name: "nor is this repository's run a fork's pull request",
      pulls: [pull(7, { head: f.tip, base: f.base, ref: "feat", fork: true })],
      runs: [run(f.first, { branch: "feat" })],
      expected: linked("ci-failure"),
    },
    {
      name: "a fork's run belongs to the fork's pull request",
      pulls: [pull(7, { head: f.tip, base: f.base, ref: "feat", fork: true })],
      runs: [run(f.first, { branch: "feat", repo: "someone/fork" })],
      expected: linked("ci-failure"),
      pr: 7,
    },
    {
      name: "a commit the base already has isn't a later pull request's from the same branch",
      pulls: [pull(7, { head: f.tip, base: f.first, ref: "feat" })],
      runs: [run(f.base, { branch: "feat" })],
      expected: unlinked("ci-failure", "no-match", 3),
    },
    { name: "a push to main: the squash commit's own change", pulls: [], runs: [run(f.squash)], expected: partly("ci-failure", 2, 3) },
    { name: "two runs of one commit are one event, from the first", pulls: [], runs: [run(f.first, { at: day(26) }), run(f.first, { at: day(25) })], expected: linked("ci-failure") },
    { name: "a commit this clone doesn't have", pulls: [], runs: [run("c".repeat(40))], expected: unlinked("ci-failure", "commit-unavailable"), unread: true },
    {
      name: "a base this clone doesn't have",
      pulls: [pull(7, { head: f.tip, base: "d".repeat(40) })],
      runs: [run(f.tip)],
      expected: unlinked("ci-failure", "commit-unavailable"),
      pr: 7,
      unread: true,
    },
    { name: "failed before the pass was made", pulls: [], runs: [run(f.first, { at: day(9) })], expected: unlinked("ci-failure", "passed-after", 1) },
  ];
  for (const { name, pulls, runs, expected, pr, unread = expected.reason === "pull-unknown" } of cases) {
    const result = online(f.root, [pullsRoute(pulls), runsRoute(runs), { match: "/reviews", body: [] }]);
    const ci = result.events.filter((e) => e.source === "ci");
    assert.deepEqual(ci.map(brief), [expected], name);
    assert.equal(ci[0].pr, pr, name);
    assert.equal(result.sources.ci.state, unread ? "partial" : "checked", name);
  }
});

/** A branch of two commits, only the second checked, and the branch's pull request. */
function halfCheckedBranch() {
  const root = repo();
  const base = head(root);
  git(root, "checkout", "-q", "-b", "feat");
  commit(root, day(9), "one", { "src/a.ts": "a1 unchecked\n" });
  commit(root, day(9, "11:00"), "mid");
  writeFile(root, "src/b.ts", "b1\n");
  pass(root, day(11), ["src/b.ts"]);
  const tip = commit(root, day(11, "11:00"), "two");
  return { root, base, tip };
}
const runRoutes = (pulls, runs) => [pullsRoute(pulls), runsRoute(runs), { match: "/reviews", body: [] }];

test("without a merge base a branch failure isn't compared with the head commit alone", () => {
  const f = halfCheckedBranch();
  git(f.root, "checkout", "-q", "main");
  const base = commit(f.root, day(11), "main moves", { "other.txt": "o\n" });
  const routes = runRoutes([pull(7, { head: f.tip, base })], [run(f.tip, { branch: "feat" })]);
  assert.deepEqual(online(f.root, routes).events.map(brief), [partly("ci-failure", 1, 2)], "the full clone");

  // The branch two commits deep, and the base's tip fetched on its own: both are here, what joins them isn't.
  git(f.root, "checkout", "-q", "feat");
  const clone = shallowClone(f.root, 2, "--branch", "feat");
  git(clone, "fetch", "-q", "--depth", "2", "origin", "main");
  const result = online(clone, routes);
  assert.deepEqual(result.events.map(brief), [unlinked("ci-failure", "commit-unavailable")]);
  assert.equal(result.sources.ci.state, "partial");
});

test("a merge base found across a shallow cut isn't trusted", () => {
  const f = halfCheckedBranch();
  git(f.root, "checkout", "-q", "-b", "side", f.base);
  const side = commit(f.root, day(8), "side", { "side.txt": "s\n" });
  git(f.root, "checkout", "-q", "feat");
  const tip = at(f.root, day(12), "merge", "-q", "--no-ff", "--no-edit", "side");
  const routes = runRoutes([pull(7, { head: tip, base: f.base })], [run(tip, { branch: "feat" })]);
  assert.equal(online(f.root, routes).events[0].status, "partial");
  // History cut at the side branch: git still finds the base, through the other parent.
  writeFileSync(join(f.root, ".git", "shallow"), `${side}\n`);
  assert.deepEqual(online(f.root, routes).events.map(brief), [unlinked("ci-failure", "commit-unavailable")]);
});

test("a failing commit whose pull request wasn't read is not matched on its own change", () => {
  const f = halfCheckedBranch();
  const mine = pull(7, { head: f.tip, base: f.base, ref: "feat" });
  const other = pull(8, { head: f.base, base: f.base, updated: "2026-10-01T00:00:00Z" });
  const runs = [run(f.tip, { branch: "feat" })];
  assert.deepEqual(online(f.root, runRoutes([other, mine], runs)).events.map(brief), [partly("ci-failure", 1, 2)]);
  const cases = [
    { name: "the list was full", pulls: [other, mine], limits: { ...GITHUB_LIMITS, pulls: 1 } },
    { name: "its record couldn't be read", pulls: [other, { ...mine, head: null }] },
  ];
  for (const { name, pulls, limits } of cases) {
    const result = online(f.root, runRoutes(pulls, runs), limits ? { githubLimits: limits } : {});
    assert.deepEqual(result.events.map(brief), [unlinked("ci-failure", "pull-not-read")], name);
    assert.equal(result.sources.ci.state, "partial", name);
  }
  // Calling the branch "main" isn't enough: the local main doesn't have the commit.
  const named = online(f.root, runRoutes([other, mine], [run(f.tip)]), { githubLimits: { ...GITHUB_LIMITS, pulls: 1 } });
  assert.deepEqual(named.events.map(brief), [unlinked("ci-failure", "pull-not-read")]);
});

test("a failure on the default branch, of a commit it has, is that commit's own change", () => {
  const root = repo();
  const base = head(root);
  writeFile(root, "src/a.ts", "a1\n");
  pass(root, day(10), ["src/a.ts"]);
  commit(root, day(10, "11:00"), "one");
  writeFile(root, "src/b.ts", "b1\n");
  pass(root, day(11), ["src/b.ts"]);
  const second = commit(root, day(11, "11:00"), "two");
  const tip = commit(root, day(12), "three", { "other.txt": "o\n" });
  const release = pull(7, { head: tip, base, ref: "main" });
  const unread = pull(8, { head: base, base, updated: "2026-10-01T00:00:00Z" });
  const cases = [
    { name: "an older commit isn't a release pull request's", pulls: [release] },
    { name: "with the pull request list full", pulls: [unread, release], limits: { ...GITHUB_LIMITS, pulls: 1 } },
  ];
  for (const { name, pulls, limits } of cases) {
    const result = online(root, runRoutes(pulls, [run(second)]), limits ? { githubLimits: limits } : {});
    assert.deepEqual(result.events.map(brief), [linked("ci-failure")], name);
    assert.deepEqual([result.events[0].pr, result.sources.ci], [undefined, { state: "checked" }], name);
  }
  // A remote-tracking main counts as the branch too.
  git(root, "update-ref", "refs/remotes/upstream/main", second);
  git(root, "checkout", "-q", "-b", "work");
  git(root, "branch", "-q", "-D", "main");
  const tracked = online(root, runRoutes([unread, release], [run(second)]), { githubLimits: { ...GITHUB_LIMITS, pulls: 1 } });
  assert.deepEqual(tracked.events.map(brief), [linked("ci-failure")]);
});

test("records GitHub returns in another shape make the source partly checked", () => {
  const f = halfCheckedBranch();
  const bad = online(f.root, [pullsRoute([{ nope: 1 }]), { match: "/actions/runs", body: { workflow_runs: [{ headSha: "x" }, 5] } }]);
  assert.deepEqual(bad.sources.ci, {
    state: "partial",
    reason: "2 failed run records from GitHub couldn't be read; 1 pull request record from GitHub couldn't be read",
  });
  assert.deepEqual(bad.sources.reviews, { state: "partial", reason: "1 pull request record from GitHub couldn't be read" });

  const pulls = pullsRoute([pull(7, { head: f.tip, base: f.base })]);
  const odd = online(f.root, [pulls, runsRoute([]), reviewsRoute(7, [{ id: 1, state: "NEW_STATE" }, review(2, "PENDING", f.tip, null), review(3, "COMMENTED", f.tip)]), commentsRoute(7, [{ body: "x" }])]);
  assert.deepEqual(odd.sources.reviews, {
    state: "partial",
    reason: "1 review record from GitHub couldn't be read; 1 line comment record from GitHub couldn't be read",
  });
  // A pending review is simply left out.
  const pending = online(f.root, [pulls, runsRoute([]), reviewsRoute(7, [review(2, "PENDING", f.tip, null)])]);
  assert.deepEqual(pending.sources.reviews, { state: "checked" });
});

test("a comparison with one commit's own change says so", () => {
  const f = pullFixture();
  const cases = [
    { name: "a branch's change", pulls: [pull(7, { head: f.tip, base: f.base })], target: f.tip, only: undefined },
    { name: "no pull request has it: the commit alone", pulls: [pull(7, { head: f.base, base: f.base })], target: f.squash, only: true, reviewed: false },
    { name: "already part of the base", pulls: [pull(7, { head: f.squash, base: f.squash })], target: f.squash, only: true },
  ];
  for (const { name, pulls, target, only, reviewed = true } of cases) {
    const reviews = reviewed ? [review(1, "CHANGES_REQUESTED", target)] : [];
    const result = online(f.root, [pullsRoute(pulls), runsRoute([run(target)]), reviewsRoute(7, reviews), commentsRoute(7, [])]);
    assert.equal(result.events.length, reviewed ? 2 : 1, name);
    for (const e of result.events) assert.equal(e.commitOnly, only, `${name}: ${e.source}`);
    const text = renderReport(withEscapes(buildReport([], { scope: "last" }), result));
    assert.equal(/ · commit only$/m.test(text), only === true, `${name}\n${text}`);
  }
  // A line comment narrowed from a commit's own change says so too.
  const narrowed = online(f.root, [
    pullsRoute([pull(7, { head: f.squash, base: f.squash })]),
    runsRoute([]),
    reviewsRoute(7, [review(1, "COMMENTED", f.squash)]),
    commentsRoute(7, [comment(1, "src/a.ts", f.squash)]),
  ]);
  assert.deepEqual([narrowed.events[0].status, narrowed.events[0].commitOnly], ["linked", true]);
  // A revert is its target's own change by definition, so it isn't marked.
  at(f.root, day(20), "revert", "--no-edit", f.squash);
  assert.equal(scan(f.root).events[0].commitOnly, undefined);
});

test("reviews: change requests and line comments are findings; other reviews are only counted", () => {
  const f = pullFixture();
  const cases = [
    { name: "changes requested, no line comment: everything reviewed", reviews: [review(1, "CHANGES_REQUESTED", f.tip)], expected: [partly("review", 2, 3)] },
    {
      name: "line comments: only the files commented on",
      reviews: [review(1, "COMMENTED", f.tip)],
      comments: [comment(1, "src/a.ts", f.tip), comment(1, "src/a.ts", f.tip)],
      expected: [linked("review")],
    },
    {
      name: "one file commented at two commits is one file, matched when each version was checked",
      reviews: [review(1, "COMMENTED", f.tip)],
      comments: [comment(1, "src/a.ts", f.first), comment(1, "src/a.ts", f.tip)],
      expected: [linked("review")],
    },
    {
      name: "a commented file the change doesn't leave content in still counts",
      reviews: [review(1, "COMMENTED", f.tip)],
      comments: [comment(1, "src/a.ts", f.first), comment(1, "src/b.ts", f.first)],
      expected: [partly("review", 1, 2)],
    },
    {
      name: "a comment on a file no pass checked",
      reviews: [review(1, "CHANGES_REQUESTED", f.tip)],
      comments: [comment(1, "README.md", f.tip)],
      expected: [unlinked("review", "no-match", 1)],
    },
    {
      name: "comments on two commits",
      reviews: [review(1, "COMMENTED", f.tip)],
      comments: [comment(1, "src/a.ts", f.first), comment(1, "src/b.ts", f.tip)],
      expected: [linked("review", 2)],
    },
    {
      name: "a comment on a commit this clone doesn't have: nothing is claimed",
      reviews: [review(1, "COMMENTED", f.tip)],
      comments: [comment(1, "src/a.ts", f.tip), comment(1, "src/b.ts", "c".repeat(40))],
      expected: [unlinked("review", "commit-unavailable")],
      state: "partial",
    },
    { name: "a summary only", reviews: [review(1, "COMMENTED", f.tip)], expected: [], unidentified: 1 },
    { name: "replies only", reviews: [review(1, "COMMENTED", f.tip)], comments: [comment(1, "src/a.ts", f.tip, 99)], expected: [] },
    { name: "dismissed", reviews: [review(1, "DISMISSED", f.tip)], expected: [], unidentified: 1 },
    { name: "approved, even with comments", reviews: [review(1, "APPROVED", f.tip)], comments: [comment(1, "src/a.ts", f.tip)], expected: [] },
    { name: "pending", reviews: [review(1, "PENDING", f.tip)], expected: [] },
    { name: "before the window", reviews: [review(1, "CHANGES_REQUESTED", f.tip, "2026-10-01T00:00:00Z")], expected: [] },
  ];
  for (const { name, reviews, comments = [], expected, unidentified = 0, state = "checked" } of cases) {
    const result = online(f.root, [pullsRoute([pull(7, { head: f.tip, base: f.base })]), runsRoute([]), reviewsRoute(7, reviews), commentsRoute(7, comments)]);
    assert.deepEqual(result.events.map(brief), expected, name);
    assert.equal(result.unidentified.reviews, unidentified, name);
    assert.equal(result.sources.reviews.state, state, name);
    for (const e of result.events) assert.equal(e.pr, 7, name);
    assert.doesNotMatch(JSON.stringify(result.events), /SECRET|src\/|README/, name);
  }
});

test("a review comment's path is repository-relative, whatever the project root", () => {
  const top = repo({ "app/src/a.ts": "a0\n", "other/x.ts": "x0\n" });
  const base = head(top);
  const app = join(top, "app");
  writeFile(top, "app/src/a.ts", "a1\n");
  writeFile(top, "other/x.ts", "x1\n");
  pass(top, day(10), ["src/a.ts"], "s1", app);
  const tip = commit(top, day(10, "11:00"), "both");
  const routes = (paths) => [
    pullsRoute([pull(7, { head: tip, base })]),
    runsRoute([]),
    reviewsRoute(7, [review(1, "COMMENTED", tip)]),
    commentsRoute(7, paths.map((p) => comment(1, p, tip))),
  ];
  assert.deepEqual(online(app, routes(["app/src/a.ts"])).events.map(brief), [linked("review")]);
  assert.deepEqual(online(app, routes(["app/src/a.ts", "other/x.ts"])).events.map(brief), [partly("review", 1, 2)]);
  assert.deepEqual(online(app, routes(["other/x.ts"])).events.map(brief), [unlinked("review", "no-content", 1)]);
});

test("one file with two versions, only one checked, is not matched", () => {
  const root = repo();
  const base = head(root);
  git(root, "checkout", "-q", "-b", "feat");
  writeFile(root, "src/a.ts", "a1\n");
  pass(root, day(10), ["src/a.ts"]);
  const one = commit(root, day(10, "11:00"), "one");
  const two = commit(root, day(11, "11:00"), "two", { "src/a.ts": "a2\n" });
  const result = online(root, [
    pullsRoute([pull(7, { head: two, base })]),
    runsRoute([]),
    reviewsRoute(7, [review(1, "COMMENTED", two)]),
    commentsRoute(7, [comment(1, "src/a.ts", one), comment(1, "src/a.ts", two)]),
  ]);
  assert.deepEqual(result.events.map(brief), [unlinked("review", "no-match", 1)]);
});

test("with line comments unread, no review is narrowed, widened or called summary-only", () => {
  const f = pullFixture();
  const routes = [
    pullsRoute([pull(7, { head: f.tip, base: f.base })]),
    runsRoute([]),
    reviewsRoute(7, [review(1, "CHANGES_REQUESTED", f.tip), review(2, "COMMENTED", f.tip), review(3, "COMMENTED", f.tip)]),
    commentsRoute(7, [comment(3, "src/a.ts", f.tip), comment(3, "src/b.ts", f.tip)]),
  ];
  const result = online(f.root, routes, { githubLimits: { ...GITHUB_LIMITS, page: 3 } });
  assert.equal(result.events.length, 2, "full control: both findings, narrowed or whole");
  const cut = online(f.root, [...routes.slice(0, 3), commentsRoute(7, [comment(3, "src/a.ts", f.tip), comment(3, "src/b.ts", f.tip), comment(3, "src/b.ts", f.tip)])], {
    githubLimits: { ...GITHUB_LIMITS, page: 3 },
  });
  assert.deepEqual(cut.events.map(brief), [unlinked("review", "comments-not-read"), unlinked("review", "comments-not-read")]);
  assert.equal(cut.unidentified.reviews, 0);
  assert.equal(cut.sources.reviews.state, "partial");
});

test("damaged pass records are counted, and shown as partly read", () => {
  const root = repo();
  checkedChange(root);
  appendFileSync(join(root, ".harness/state/passes.jsonl"), "{ half a li\n{\"v\":9}\n");
  const result = scan(root);
  assert.equal(result.passRecords.skipped, 2);
  const text = renderReport(withEscapes(buildReport([], { scope: "last" }), result));
  assert.match(text, /^pass records {12}1, the oldest from 2026-11-10; 2 unreadable lines skipped$/m);
});

test("gh is only asked to GET, without prompts or debug output", () => {
  const f = pullFixture();
  const stub = ghStub([pullsRoute([pull(7, { head: f.tip, base: f.base })]), runsRoute([]), reviewsRoute(7, [review(1, "COMMENTED", f.tip)]), commentsRoute(7, [])]);
  scan(f.root, { offline: false, env: { ...stub.env, GH_DEBUG: "api" } });
  assert.deepEqual(
    stub.calls().map((c) => c.args),
    [
      ["api", "--method", "GET", "repos/{owner}/{repo}/pulls?state=all&sort=updated&direction=desc&per_page=30"],
      ["api", "--method", "GET", "repos/{owner}/{repo}/actions/runs?status=failure&created=%3E%3D2026-11-01&per_page=100"],
      ["api", "--method", "GET", "repos/{owner}/{repo}/pulls/7/reviews?per_page=100"],
      ["api", "--method", "GET", "repos/{owner}/{repo}/pulls/7/comments?sort=created&direction=desc&per_page=100"],
    ],
  );
  for (const call of stub.calls()) assert.deepEqual(call.env, { prompt: "1", debug: null });
});

test("--offline runs no gh and says so", () => {
  const f = pullFixture();
  const stub = ghStub([]);
  const result = scan(f.root, { offline: true, env: stub.env });
  assert.deepEqual(stub.calls(), []);
  for (const source of ["ci", "reviews"]) assert.deepEqual(result.sources[source], { state: "not-checked", reason: "--offline" });
});

test("a gh that can't answer is 'not checked' with a fixed reason, never zero, and its output isn't shown", () => {
  const f = pullFixture();
  const secret = "https://x-token:ghp_SECRET@api.github.com";
  const fail = (stderr, exit = 1) => [{ match: ".", stderr: `${stderr} ${secret}`, exit }];
  const cases = [
    ["not installed", null, "gh is not installed", 0],
    ["not signed in (exit 4)", fail("To get started with GitHub CLI, please run:  gh auth login", 4), "gh is not signed in", 1],
    ["bad credentials", fail("gh: Bad credentials (HTTP 401)"), "gh is not signed in", 1],
    ["rate limit", fail("gh: API rate limit exceeded for user ID 1. (HTTP 403)"), "GitHub rate limit", 1],
    ["no remote", fail("unable to expand placeholder in path: no git remotes found"), "no GitHub remote", 1],
    ["not a GitHub remote", fail("unable to expand placeholder in path: none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`"), "no GitHub remote", 1],
    ["forbidden", fail("gh: Resource not accessible (HTTP 403)"), "GitHub refused access", 2],
    ["not found", fail("gh: Not Found (HTTP 404)"), "not found on GitHub, or no access", 2],
    ["anything else", fail("boom"), "gh failed", 2],
    ["not JSON", [{ match: ".", raw: "<html>" }], "gh returned an unexpected response", 2],
    ["not a list", [{ match: ".", body: { message: "x" } }], "gh returned an unexpected response", 2],
  ];
  for (const [name, routes, reason, calls] of cases) {
    const result = online(f.root, routes);
    for (const source of ["ci", "reviews"]) assert.deepEqual(result.sources[source], { state: "not-checked", reason }, `${name}: ${source}`);
    assert.deepEqual(result.sources.git, { state: "checked" }, name);
    // A failure that would repeat stops further calls.
    assert.equal(result.calls().length, calls, name);
    const report = withEscapes(buildReport([], { scope: "last" }), result);
    const text = renderReport(report);
    assert.ok(text.includes(`CI failures             not checked (${reason})`), `${name}\n${text}`);
    assert.doesNotMatch(`${text}${JSON.stringify(report)}`, /SECRET|x-token/, name);
  }
});

test("one source can fail while the others are read, and the result says which part is missing", () => {
  const f = pullFixture();
  const pulls = pullsRoute([pull(7, { head: f.tip, base: f.base }), pull(8, { head: f.tip, base: f.base })]);
  const notFound = (match) => ({ match, stderr: "gh: Not Found (HTTP 404)", exit: 1 });
  const limited = (match) => ({ match, stderr: "gh: API rate limit exceeded (HTTP 403)", exit: 1 });
  const cases = [
    {
      name: "runs fail",
      routes: [pulls, notFound("/actions/"), { match: "/reviews", body: [] }],
      sources: { ci: { state: "not-checked", reason: "not found on GitHub, or no access" }, reviews: { state: "checked" } },
    },
    {
      name: "the pull request list fails",
      routes: [notFound("/pulls\\?"), runsRoute([run(f.squash)])],
      sources: {
        ci: { state: "partial", reason: "pull requests not read (not found on GitHub, or no access); 1 event couldn't be compared (the events list says why)" },
        reviews: { state: "not-checked", reason: "not found on GitHub, or no access" },
      },
    },
    {
      name: "rate limited after the first pull request",
      routes: [pulls, runsRoute([]), reviewsRoute(7, []), limited("/pulls/8/")],
      sources: { ci: { state: "checked" }, reviews: { state: "partial", reason: "GitHub rate limit after 1 of 2 pull requests" } },
    },
    {
      name: "every review call fails",
      routes: [pulls, runsRoute([]), reviewsRoute(7, [review(1, "COMMENTED", f.tip)]), notFound("/comments"), notFound("/pulls/8/")],
      sources: { ci: { state: "checked" }, reviews: { state: "not-checked", reason: "not found on GitHub, or no access" } },
    },
  ];
  for (const { name, routes, sources } of cases) {
    const result = online(f.root, routes);
    assert.deepEqual({ ci: result.sources.ci, reviews: result.sources.reviews }, sources, name);
  }
});

test("bounded: a full page is partial, and time limits stop the calls", () => {
  const f = pullFixture();
  const limits = { ...GITHUB_LIMITS, pulls: 1, page: 1 };
  const full = online(
    f.root,
    [pullsRoute([pull(7, { head: f.tip, base: f.base })]), runsRoute([run(f.tip), run(f.first)]), reviewsRoute(7, [review(1, "COMMENTED", f.tip)]), commentsRoute(7, [comment(1, "src/a.ts", f.tip)])],
    { githubLimits: limits },
  );
  assert.deepEqual(full.sources.ci, { state: "partial", reason: "only the newest 1 failed runs were read" });
  assert.deepEqual(full.sources.reviews, {
    state: "partial",
    reason:
      "only the 1 most recently updated pull requests were read; only the first 1 reviews of a pull request were read; " +
      "only the newest 1 line comments of a pull request were read; 1 event couldn't be compared (the events list says why)",
  });

  const slow = online(f.root, [{ match: ".", body: [], sleepMs: 5000 }], { githubLimits: { ...GITHUB_LIMITS, callMs: 200 } });
  assert.deepEqual(slow.sources.ci, { state: "not-checked", reason: "gh timed out" });
  assert.equal(slow.calls().length <= 1, true);

  const none = online(f.root, [pullsRoute([])], { githubLimits: { ...GITHUB_LIMITS, totalMs: 0 } });
  assert.deepEqual(none.sources.reviews, { state: "not-checked", reason: "ran out of time" });
  assert.deepEqual(none.calls(), []);
});

test("untrusted data: malformed records are dropped, and nothing written by others reaches the output", () => {
  const f = pullFixture();
  const nasty = "\u001b]0;owned\u0007\u001b[2J";
  const result = online(f.root, [
    pullsRoute([null, 5, { number: "7" }, pull(7, { head: f.tip, base: f.base, ref: nasty }), pull(9, { head: "--upload-pack=x", base: f.base })]),
    runsRoute([null, run("--help"), run(`${f.tip}${nasty}`), { ...run(f.tip), updated_at: nasty }, run(f.tip, { branch: nasty })]),
    reviewsRoute(7, [review(1, nasty, f.tip), review(2, "CHANGES_REQUESTED", nasty), review(nasty, "CHANGES_REQUESTED", f.tip)]),
    commentsRoute(7, [comment(2, nasty, "HEAD"), comment(2, 4, f.tip)]),
  ]);
  assert.deepEqual(result.events.map((e) => [e.source, e.target, e.status]).sort(), [
    ["ci", f.tip, "partial"],
    ["reviews", null, "unlinked"],
  ]);
  for (const source of ["ci", "reviews"]) assert.equal(result.sources[source].state, "partial", source);
  const text = renderReport(withEscapes(buildReport([], { scope: "last" }), result));
  assert.doesNotMatch(`${text}${JSON.stringify(result)}`, /\u001b|owned|upload-pack/);
});

test("a commit dated beyond what a date can hold is skipped, not a crash", () => {
  const root = repo();
  const target = checkedChange(root);
  const tree = git(root, "rev-parse", "HEAD^{tree}").trim();
  const text = [`tree ${tree}`, `parent ${target}`, "author a <a@x> 99999999999999 +0000", "committer a <a@x> 99999999999999 +0000", "", `This reverts commit ${target}.`, ""].join("\n");
  const odd = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], { cwd: root, input: text, encoding: "utf8" }).trim();
  git(root, "update-ref", "refs/heads/main", odd);
  const result = scan(root);
  assert.deepEqual([result.sources.git, result.events], [{ state: "checked" }, []]);
});

test("commit messages never reach the output", () => {
  const root = repo();
  const target = checkedChange(root);
  commit(root, day(20), `fixup! \u001b[2J SECRET\n\nThis reverts commit ${target}.`);
  const result = scan(root);
  assert.doesNotMatch(`${JSON.stringify(result)}${renderReport(withEscapes(buildReport([], { scope: "last" }), result))}`, /SECRET|\u001b|change a/);
});
