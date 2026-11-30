// Escape tracking against real temp git repos, with a stub `gh` as the only gh on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.deepEqual(result.passRecords, { count: 1, since: "2026-11-10T10:00:00.000Z", bySession: { s1: 1 } });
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
  assert.deepEqual(scan(join(shallow, "c")).events.map(brief), [unlinked("revert", "target-not-found")]);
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
      name: "a branch name two pull requests share isn't guessed: the commit alone",
      pulls: [pull(7, { head: f.squash, base: f.base, ref: "feat" }), pull(8, { head: f.squash, base: f.base, ref: "feat" })],
      runs: [run(f.tip, { branch: "feat" })],
      expected: partly("ci-failure", 1, 2),
    },
    {
      name: "a fork's branch name isn't ours",
      pulls: [pull(7, { head: f.squash, base: f.base, ref: "feat", fork: true })],
      runs: [run(f.tip, { branch: "feat" })],
      expected: partly("ci-failure", 1, 2),
    },
    { name: "a push to main: the squash commit's own change", pulls: [], runs: [run(f.squash)], expected: partly("ci-failure", 2, 3) },
    { name: "two runs of one commit are one event, from the first", pulls: [], runs: [run(f.first, { at: day(26) }), run(f.first, { at: day(25) })], expected: linked("ci-failure") },
    { name: "a commit this clone doesn't have", pulls: [], runs: [run("c".repeat(40))], expected: unlinked("ci-failure", "commit-unavailable") },
    { name: "a base this clone doesn't have", pulls: [pull(7, { head: f.tip, base: "d".repeat(40) })], runs: [run(f.tip)], expected: unlinked("ci-failure", "commit-unavailable"), pr: 7 },
    { name: "failed before the pass was made", pulls: [], runs: [run(f.first, { at: day(9) })], expected: unlinked("ci-failure", "passed-after", 1) },
  ];
  for (const { name, pulls, runs, expected, pr } of cases) {
    const result = online(f.root, [pullsRoute(pulls), runsRoute(runs), { match: "/reviews", body: [] }]);
    const ci = result.events.filter((e) => e.source === "ci");
    assert.deepEqual(ci.map(brief), [expected], name);
    assert.equal(ci[0].pr, pr, name);
    assert.deepEqual(result.sources.ci, { state: "checked" }, name);
  }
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
    },
    { name: "a summary only", reviews: [review(1, "COMMENTED", f.tip)], expected: [], unidentified: 1 },
    { name: "replies only", reviews: [review(1, "COMMENTED", f.tip)], comments: [comment(1, "src/a.ts", f.tip, 99)], expected: [] },
    { name: "dismissed", reviews: [review(1, "DISMISSED", f.tip)], expected: [], unidentified: 1 },
    { name: "approved, even with comments", reviews: [review(1, "APPROVED", f.tip)], comments: [comment(1, "src/a.ts", f.tip)], expected: [] },
    { name: "pending", reviews: [review(1, "PENDING", f.tip)], expected: [] },
    { name: "before the window", reviews: [review(1, "CHANGES_REQUESTED", f.tip, "2026-10-01T00:00:00Z")], expected: [] },
  ];
  for (const { name, reviews, comments = [], expected, unidentified = 0 } of cases) {
    const result = online(f.root, [pullsRoute([pull(7, { head: f.tip, base: f.base })]), runsRoute([]), reviewsRoute(7, reviews), commentsRoute(7, comments)]);
    assert.deepEqual(result.events.map(brief), expected, name);
    assert.equal(result.unidentified.reviews, unidentified, name);
    assert.deepEqual(result.sources.reviews, { state: "checked" }, name);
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
  assert.deepEqual(online(app, routes(["app/src/a.ts", "other/x.ts"])).events.map(brief), [linked("review")]);
  assert.deepEqual(online(app, routes(["other/x.ts"])).events.map(brief), [unlinked("review", "no-content")]);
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
        ci: { state: "partial", reason: "pull requests not read (not found on GitHub, or no access), so each failing commit is compared with its parent only" },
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
    reason: "only the 1 most recently updated pull requests were read; only the first 1 reviews of a pull request were read; only the newest 1 line comments of a pull request were read",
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
