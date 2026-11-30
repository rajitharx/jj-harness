// The session scope against real temp git repos: what counts as changed by a
// session, how the snapshot is stored, and what happens when it can't be used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LIMITS, SESSIONS_DIR, saveSnapshot, sessionScope } from "../lib/session-scope.mjs";
import { git, makeProject, makeRepo, writeFile } from "./helpers.mjs";

const FILES = {
  "a.ts": "a\n",
  "b.ts": "b\n",
  "c.ts": "c\n",
  "src/d.ts": "d\n",
  ".gitignore": "*.ignored\n",
};
const repo = () => makeRepo(undefined, FILES);
const commit = (root, message = "change") => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
};
/** Commit `path` on a new branch `name`, then go back to where HEAD was. */
const sideBranch = (root, name, path, content = `${name}\n`) => {
  git(root, "checkout", "-q", "-b", name);
  writeFile(root, path, content);
  git(root, "add", "--", path);
  git(root, "commit", "-q", "-m", name);
  git(root, "checkout", "-q", "-");
};

const start = (root, session = "s1", source = "startup", options = {}) =>
  saveSnapshot(root, session, source, { log: () => {}, ...options });

/** The scope as two lists of paths, deleted ones marked with `-`. */
function scope(root, session = "s1", options = {}) {
  const logs = [];
  const r = sessionScope(root, session, { log: (m) => logs.push(m), ...options });
  const names = (list) => list.map((f) => (f.deleted ? `-${f.path}` : f.path));
  return { scoped: r.scoped, files: names(r.files), excluded: names(r.excluded), logs };
}

const snapshots = (root) => readdirSync(join(root, SESSIONS_DIR)).sort();
const snapshotOf = (root) => {
  const [name, ...rest] = snapshots(root);
  assert.equal(rest.length, 0, "one snapshot expected");
  return { file: join(root, SESSIONS_DIR, name), data: JSON.parse(readFileSync(join(root, SESSIONS_DIR, name), "utf8")) };
};

test("what a session changed: `before` is the state it started in, `act` what happened in it", () => {
  const cases = [
    {
      name: "earlier uncommitted work of every kind, untouched",
      before: (r) => {
        writeFile(r, "a.ts", "wip\n");
        writeFile(r, "new.ts", "new\n");
        rmSync(join(r, "b.ts"));
        writeFile(r, "c.ts", "staged\n");
        git(r, "add", "c.ts");
        git(r, "mv", "src/d.ts", "src/e.ts");
      },
      files: [],
      excluded: ["a.ts", "-b.ts", "c.ts", "new.ts", "src/e.ts"],
    },
    {
      name: "new and modified files, with earlier work left alone",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => (writeFile(r, "b.ts", "session\n"), writeFile(r, "new.ts", "n\n"), rmSync(join(r, "c.ts"))),
      files: ["b.ts", "-c.ts", "new.ts"],
      excluded: ["a.ts"],
    },
    {
      name: "an already dirty file edited again",
      before: (r) => (writeFile(r, "a.ts", "wip\n"), writeFile(r, "new.ts", "n\n")),
      act: (r) => writeFile(r, "a.ts", "wip, then more\n"),
      files: ["a.ts"],
      excluded: ["new.ts"],
    },
    {
      name: "content decides, not mtime: the same bytes rewritten are untouched",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => (writeFile(r, "a.ts", "wip\n"), utimesSync(join(r, "a.ts"), new Date(0), new Date(0))),
      files: [],
      excluded: ["a.ts"],
    },
    {
      name: "content decides, not mtime: a same-size edit with the old mtime restored is a change",
      before: (r) => (writeFile(r, "a.ts", "one\n"), utimesSync(join(r, "a.ts"), new Date(1000), new Date(1000))),
      act: (r) => (writeFile(r, "a.ts", "two\n"), utimesSync(join(r, "a.ts"), new Date(1000), new Date(1000))),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "an already dirty file reverted to HEAD, and an untracked one removed",
      before: (r) => (writeFile(r, "a.ts", "wip\n"), writeFile(r, "new.ts", "n\n")),
      act: (r) => (git(r, "checkout", "-q", "--", "a.ts"), rmSync(join(r, "new.ts"))),
      files: ["a.ts", "-new.ts"],
      excluded: [],
    },
    {
      name: "earlier work stashed",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => git(r, "stash", "-q"),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "an earlier deletion restored",
      before: (r) => rmSync(join(r, "a.ts")),
      act: (r) => git(r, "checkout", "-q", "--", "a.ts"),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "an earlier staged rename undone",
      before: (r) => git(r, "mv", "a.ts", "z.ts"),
      act: (r) => git(r, "mv", "z.ts", "a.ts"),
      files: ["a.ts", "-z.ts"],
      excluded: [],
    },
    {
      name: "an earlier untracked file renamed",
      before: (r) => writeFile(r, "new.ts", "n\n"),
      act: (r) => renameSync(join(r, "new.ts"), join(r, "moved.ts")),
      files: ["moved.ts", "-new.ts"],
      excluded: [],
    },
    {
      name: "the executable bit set on earlier work",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => chmodSync(join(r, "a.ts"), 0o755),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "a symlink pointed elsewhere",
      before: (r) => (symlinkSync("a.ts", join(r, "link")), symlinkSync("b.ts", join(r, "kept"))),
      act: (r) => (rmSync(join(r, "link")), symlinkSync("c.ts", join(r, "link"))),
      files: ["link"],
      excluded: ["kept"],
    },
    {
      name: "staging earlier work changes nothing",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => git(r, "add", "a.ts"),
      files: [],
      excluded: ["a.ts"],
    },
    {
      name: "ignored files never count",
      act: (r) => writeFile(r, "x.ignored", "x\n"),
      files: [],
      excluded: [],
    },
    {
      name: "work committed mid-session",
      before: (r) => writeFile(r, "b.ts", "earlier\n"),
      act: (r) => (writeFile(r, "a.ts", "session\n"), writeFile(r, "new.ts", "n\n"), git(r, "add", "a.ts", "new.ts"), git(r, "commit", "-q", "-m", "x")),
      files: ["a.ts", "new.ts"],
      excluded: ["b.ts"],
    },
    {
      name: "earlier work committed mid-session is the session's",
      before: (r) => (writeFile(r, "a.ts", "wip\n"), writeFile(r, "new.ts", "n\n")),
      act: (r) => commit(r),
      files: ["a.ts", "new.ts"],
      excluded: [],
    },
    {
      name: "a deletion and a rename committed: both sides of the rename",
      act: (r) => (rmSync(join(r, "a.ts")), git(r, "mv", "b.ts", "z.ts"), commit(r)),
      files: ["-a.ts", "-b.ts", "z.ts"],
      excluded: [],
    },
    {
      name: "a committed file edited again afterwards",
      act: (r) => (writeFile(r, "a.ts", "one\n"), commit(r), writeFile(r, "a.ts", "two\n")),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "a commit reverted by a later commit leaves nothing to check",
      act: (r) => (writeFile(r, "a.ts", "oops\n"), commit(r), git(r, "revert", "--no-edit", "HEAD")),
      files: [],
      excluded: [],
    },
    {
      name: "amend: the files of the amended commit",
      act: (r) => (writeFile(r, "a.ts", "amended\n"), git(r, "commit", "-q", "-a", "--amend", "-m", "init again")),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "amend of the message only",
      act: (r) => git(r, "commit", "-q", "--amend", "-m", "reworded"),
      files: [],
      excluded: [],
    },
    {
      name: "reset to an older commit",
      before: (r) => (writeFile(r, "a.ts", "second\n"), commit(r)),
      act: (r) => git(r, "reset", "-q", "--hard", "HEAD~1"),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "soft reset: the undone commit's files",
      before: (r) => (writeFile(r, "a.ts", "second\n"), commit(r)),
      act: (r) => git(r, "reset", "-q", "--soft", "HEAD~1"),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "branch switch: every file the two branches differ in; earlier work carried across stays out",
      before: (r) => (sideBranch(r, "other", "src/other.ts"), writeFile(r, "a.ts", "wip\n")),
      act: (r) => git(r, "checkout", "-q", "other"),
      files: ["src/other.ts"],
      excluded: ["a.ts"],
    },
    {
      name: "commits left on another branch aren't in the tree, so there is nothing to check",
      act: (r) => sideBranch(r, "feature", "feature.ts"),
      files: [],
      excluded: [],
    },
    {
      name: "earlier work committed on a side branch: it left the tree, which is a change",
      before: (r) => writeFile(r, "a.ts", "wip\n"),
      act: (r) => (git(r, "checkout", "-q", "-b", "side"), commit(r), git(r, "checkout", "-q", "-")),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "merge: the merged branch's files",
      before: (r) => (sideBranch(r, "other", "other.ts"), writeFile(r, "mine.ts", "m\n"), git(r, "add", "mine.ts"), git(r, "commit", "-q", "-m", "mine")),
      act: (r) => git(r, "merge", "-q", "--no-edit", "other"),
      files: ["other.ts"],
      excluded: [],
    },
    {
      name: "rebase: the upstream files it brought in",
      before: (r) => {
        sideBranch(r, "upstream", "up.ts");
        git(r, "checkout", "-q", "-b", "topic");
        writeFile(r, "mine.ts", "m\n");
        commit(r);
      },
      act: (r) => git(r, "rebase", "-q", "upstream"),
      files: ["up.ts"],
      excluded: [],
    },
    {
      name: "commits on a detached HEAD",
      before: (r) => git(r, "checkout", "-q", "--detach"),
      act: (r) => (writeFile(r, "a.ts", "detached\n"), commit(r)),
      files: ["a.ts"],
      excluded: [],
    },
    {
      name: "awkward file names, committed and not",
      before: (r) => writeFile(r, "old name's.ts", "o\n"),
      act: (r) => (writeFile(r, "dir/f g.ts", "x\n"), commit(r), writeFile(r, "-rf é.ts", "y\n")),
      files: ["-rf é.ts", "dir/f g.ts", "old name's.ts"],
      excluded: [],
    },
  ];
  for (const { name, before, act, files, excluded } of cases) {
    const root = repo();
    before?.(root);
    assert.equal(start(root), true, name);
    act?.(root);
    const got = scope(root);
    assert.deepEqual({ scoped: got.scoped, files: got.files, excluded: got.excluded }, { scoped: true, files, excluded }, name);
    assert.deepEqual(got.logs, [], name);
  }
});

/** A repo with `source`'s repo added as the submodule vendor/sub, and committed. */
function withSubmodule(source) {
  const root = repo();
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", pathToFileURL(source).href, "vendor/sub");
  git(root, "commit", "-q", "-m", "add submodule");
  return root;
}

test("a directory is never listed as a file to check: submodules and file-to-directory changes", () => {
  const source = repo();
  const bump = (root) => {
    writeFile(source, "a.ts", `${Math.random()}\n`);
    commit(source);
    git(join(root, "vendor/sub"), "pull", "-q");
  };
  const cases = [
    {
      name: "a committed submodule bump",
      make: () => withSubmodule(source),
      act: (r) => (bump(r), git(r, "commit", "-q", "-a", "-m", "bump")),
      files: ["-vendor/sub"],
    },
    {
      name: "a submodule moved by a branch switch",
      make: () => {
        const r = withSubmodule(source);
        git(r, "checkout", "-q", "-b", "bumped");
        bump(r);
        git(r, "commit", "-q", "-a", "-m", "bump");
        git(r, "checkout", "-q", "-");
        git(r, "submodule", "update", "-q");
        return r;
      },
      act: (r) => git(r, "checkout", "-q", "bumped"),
      files: ["-vendor/sub"],
    },
    {
      name: "a submodule dirty at the start and clean again",
      make: () => withSubmodule(source),
      before: (r) => writeFile(r, "vendor/sub/a.ts", "wip\n"),
      act: (r) => git(join(r, "vendor/sub"), "checkout", "-q", "--", "a.ts"),
      files: ["-vendor/sub"],
    },
    {
      name: "a file committed as a directory",
      make: repo,
      act: (r) => (rmSync(join(r, "a.ts")), writeFile(r, "a.ts/inner.ts", "i\n"), commit(r)),
      files: ["-a.ts", "a.ts/inner.ts"],
    },
    {
      name: "a directory committed as a file",
      make: repo,
      act: (r) => (rmSync(join(r, "src"), { recursive: true }), writeFile(r, "src", "now a file\n"), commit(r)),
      files: ["src", "-src/d.ts"],
    },
  ];
  for (const { name, make, before, act, files } of cases) {
    const root = make();
    before?.(root);
    start(root);
    act(root);
    assert.deepEqual(scope(root).files, files, name);
  }
});

test("headMoved: only when the snapshot's commit and HEAD differ in a file under the root", () => {
  const cases = [
    ["uncommitted work", (r) => writeFile(r, "a.ts", "x\n"), false],
    ["a message-only amend", (r) => git(r, "commit", "-q", "--amend", "-m", "again"), false],
    ["a commit", (r) => (writeFile(r, "a.ts", "x\n"), commit(r)), true],
    ["a branch switch", (r) => (sideBranch(r, "other", "o.ts"), git(r, "checkout", "-q", "other")), true],
  ];
  for (const [name, act, expected] of cases) {
    const root = repo();
    start(root);
    act(root);
    assert.equal(sessionScope(root, "s1").headMoved, expected, name);
  }
});

test("pull: commits fetched during the session are in scope", () => {
  const origin = repo();
  const clone = mkdtempSync(join(tmpdir(), "harness-clone-"));
  git(clone, "clone", "-q", pathToFileURL(origin).href, ".");
  writeFile(clone, "a.ts", "wip\n");
  start(clone);
  writeFile(origin, "b.ts", "upstream\n");
  commit(origin);
  git(clone, "pull", "-q", "--ff-only");
  assert.deepEqual(scope(clone).files, ["b.ts"]);
  assert.deepEqual(scope(clone).excluded, ["a.ts"]);
});

test("a shallow clone: only the two trees are compared, no history is needed", () => {
  const origin = repo();
  writeFile(origin, "a.ts", "second\n");
  commit(origin);
  const clone = mkdtempSync(join(tmpdir(), "harness-shallow-"));
  git(clone, "clone", "-q", "--depth", "1", pathToFileURL(origin).href, ".");
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "commit.gpgsign", "false");
  assert.equal(git(clone, "rev-parse", "--is-shallow-repository").trim(), "true");
  start(clone);
  writeFile(clone, "b.ts", "session\n");
  commit(clone);
  assert.deepEqual(scope(clone).files, ["b.ts"]);

  writeFile(origin, "c.ts", "upstream\n");
  commit(origin);
  git(clone, "fetch", "-q", "--depth", "1");
  git(clone, "reset", "-q", "--hard", "FETCH_HEAD");
  assert.deepEqual(scope(clone).files, ["c.ts"], "a shallow fetch and reset still compares; the dropped commit left the tree");
});

test("a project root in a repository subdirectory sees only its own files, root-relative", () => {
  const top = makeRepo(undefined, { "app/a.ts": "a\n", "app/b.ts": "b\n", "app/c.ts": "c\n", "outside.ts": "o\n" });
  const root = join(top, "app");
  mkdirSync(join(root, ".harness"));
  writeFile(top, "app/b.ts", "wip\n");
  writeFile(top, "outside.ts", "wip\n");
  start(root);
  writeFile(top, "app/a.ts", "committed\n");
  writeFile(top, "outside.ts", "also committed\n");
  git(top, "add", "app/a.ts", "outside.ts");
  git(top, "commit", "-q", "-m", "x");
  writeFile(top, "app/c.ts", "uncommitted\n");
  const got = scope(root);
  assert.deepEqual(got.files, ["a.ts", "c.ts"]);
  assert.deepEqual(got.excluded, ["b.ts"]);
});

test("an unborn HEAD: later commits are compared with the empty tree", () => {
  const root = makeProject();
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "config", "commit.gpgsign", "false");
  writeFile(root, "earlier.ts", "e\n");
  start(root);
  assert.equal(snapshotOf(root).data.head, null);
  assert.deepEqual(scope(root), { scoped: true, files: [], excluded: ["earlier.ts"], logs: [] });
  writeFile(root, "a.ts", "a\n");
  assert.deepEqual(scope(root).files, ["a.ts"]);
  commit(root, "first");
  assert.deepEqual(scope(root).files, ["a.ts", "earlier.ts"]);
});

test("HEAD becoming unborn (an orphan branch) keeps the files in scope", () => {
  const root = repo();
  start(root);
  git(root, "checkout", "-q", "--orphan", "empty");
  git(root, "rm", "-q", "-r", "-f", ".");
  const got = scope(root);
  assert.equal(got.scoped, true);
  assert.deepEqual(got.files, ["-.gitignore", "-a.ts", "-b.ts", "-c.ts", "-src/d.ts"]);
});

test("the harness's own state never counts, even without its .gitignore", () => {
  const root = repo();
  start(root);
  rmSync(join(root, ".harness/state/.gitignore"));
  assert.deepEqual(scope(root).files, []);
  git(root, "add", "-A", "-f");
  git(root, "commit", "-q", "-m", "state committed by mistake");
  assert.deepEqual(scope(root).files, []);
});

test("only startup and clear create a snapshot; nothing else guesses where a session began", () => {
  const cases = [
    ["startup", true],
    ["clear", true],
    ["resume", false],
    ["compact", false],
    ["fork", false],
    ["something-new", false],
    [undefined, false],
  ];
  for (const [source, created] of cases) {
    const root = repo();
    writeFile(root, "a.ts", "wip\n");
    assert.equal(saveSnapshot(root, "s1", source, { log: assert.fail }), created, String(source));
    assert.equal(existsSync(join(root, SESSIONS_DIR)), created, String(source));
    const got = scope(root);
    assert.equal(got.scoped, created, String(source));
    assert.deepEqual(got.files, created ? [] : ["a.ts"], "without a snapshot every uncommitted file is checked");
  }
});

test("a later SessionStart never replaces the first snapshot", () => {
  for (const source of ["startup", "clear", "resume", "compact", "fork"]) {
    const root = repo();
    start(root);
    const first = readFileSync(snapshotOf(root).file, "utf8");
    writeFile(root, "a.ts", "session\n");
    commit(root);
    writeFile(root, "b.ts", "session\n");
    assert.equal(start(root, "s1", source), false, source);
    assert.equal(readFileSync(snapshotOf(root).file, "utf8"), first, source);
    assert.deepEqual(scope(root).files, ["a.ts", "b.ts"], source);
  }
});

test("sessions have their own snapshots: what one left is earlier work to the next", () => {
  const root = repo();
  start(root, "first");
  writeFile(root, "a.ts", "left by first\n");
  start(root, "second", "clear");
  writeFile(root, "b.ts", "by second\n");
  assert.deepEqual(scope(root, "first").files, ["a.ts", "b.ts"], "a concurrent session's edits are checked too");
  assert.deepEqual(scope(root, "second").files, ["b.ts"]);
  assert.deepEqual(scope(root, "second").excluded, ["a.ts"]);
  assert.equal(snapshots(root).length, 2);
});

test("no session id, no git or no snapshot: not scoped, and no state is created", () => {
  for (const session of [undefined, "", 7, null]) {
    const root = repo();
    assert.equal(saveSnapshot(root, session, "startup", { log: assert.fail }), false);
    writeFile(root, "a.ts", "x\n");
    const got = sessionScope(root, session, { log: assert.fail });
    assert.deepEqual(got, { scoped: false, headMoved: false, files: [{ path: "a.ts", deleted: false }], excluded: [] });
    assert.equal(existsSync(join(root, ".harness/state")), false);
  }
  const plain = makeProject({});
  const logs = [];
  assert.equal(saveSnapshot(plain, "s1", "startup", { log: (m) => logs.push(m) }), false);
  assert.match(logs.join("\n"), /no snapshot for this session/);
  assert.equal(existsSync(join(plain, ".harness/state")), false);
  assert.throws(() => sessionScope(plain, "s1"), "like changedFiles, so the caller decides");
});

test("an unusable snapshot falls back to every uncommitted file, says why, and is left alone", () => {
  const cases = [
    ["not JSON", () => "{ nope"],
    ["empty", () => ""],
    ["another version", (d) => ({ ...d, v: 2 })],
    ["another session's", (d) => ({ ...d, session: "s2" })],
    ["a head that isn't a commit id", (d) => ({ ...d, head: "--output=x" })],
    ["no head", ({ head, ...d }) => d],
    ["dirty isn't a list", (d) => ({ ...d, dirty: {} })],
    ["a bad dirty entry", (d) => ({ ...d, dirty: [["a.ts", 1]] })],
    ["a commit that isn't there", (d) => ({ ...d, head: "0123456789".repeat(4) })],
    ["far too large", (d) => " ".repeat(2 * LIMITS.bytes + 8192) + JSON.stringify(d)],
  ];
  for (const [name, broken] of cases) {
    const root = repo();
    writeFile(root, "a.ts", "wip\n");
    start(root);
    const { file, data } = snapshotOf(root);
    const content = broken(data);
    const text = typeof content === "string" ? content : JSON.stringify(content);
    writeFileSync(file, text);
    const got = scope(root);
    assert.deepEqual({ scoped: got.scoped, files: got.files, excluded: got.excluded }, { scoped: false, files: ["a.ts"], excluded: [] }, name);
    assert.match(got.logs.join("\n"), /snapshot/, name);
    assert.equal(start(root, "s1", "startup"), false, name);
    assert.equal(readFileSync(file, "utf8"), text, name);
  }
});

test("a directory where the snapshot goes: not scoped, nothing thrown", () => {
  const root = repo();
  start(root);
  const { file } = snapshotOf(root);
  rmSync(file);
  mkdirSync(file);
  writeFile(root, "a.ts", "x\n");
  assert.equal(start(root), false);
  assert.deepEqual(scope(root).files, ["a.ts"]);
});

test("an unwritable state directory: no snapshot, a log line, no throw", () => {
  const root = repo();
  writeFile(root, ".harness/state", "a file, not a directory");
  const logs = [];
  assert.equal(saveSnapshot(root, "s1", "startup", { log: (m) => logs.push(m) }), false);
  assert.match(logs.join("\n"), /no snapshot/);
});

test("whatever the limits leave out of a snapshot is checked, never skipped", () => {
  const cases = [
    { name: "entry count", limits: { entries: 1 }, files: ["b.ts", "c.ts"], excluded: ["a.ts"] },
    { name: "snapshot size", limits: { bytes: 90 }, files: ["b.ts", "c.ts"], excluded: ["a.ts"] },
    { name: "a file too big to hash", limits: { fileBytes: 10 }, files: ["b.ts"], excluded: ["a.ts", "c.ts"] },
    { name: "the hashing budget", limits: { hashBytes: 10 }, files: ["b.ts"], excluded: ["a.ts", "c.ts"] },
  ];
  for (const { name, limits, files, excluded } of cases) {
    const root = repo();
    writeFile(root, "a.ts", "wip\n");
    writeFile(root, "b.ts", "a much longer change\n");
    writeFile(root, "c.ts", "wip\n");
    const options = { limits: { ...LIMITS, ...limits } };
    start(root, "s1", "startup", options);
    const got = scope(root, "s1", options);
    assert.deepEqual({ files: got.files, excluded: got.excluded }, { files, excluded }, name);
  }
});

test("a nested repository can't be hashed, so it stays in scope", () => {
  const root = repo();
  mkdirSync(join(root, "vendor"));
  git(join(root, "vendor"), "init", "-q");
  writeFile(root, "vendor/x.ts", "x\n");
  start(root);
  assert.deepEqual(scope(root).files, ["vendor/"]);
});

test("the snapshot holds the head, paths and hashes, under a name made from the session id", () => {
  const root = repo();
  writeFile(root, "a.ts", "secret content\n");
  start(root, "../../escape");
  const { file, data } = snapshotOf(root);
  assert.match(file, /sessions\/[0-9a-f]{64}\.json$/);
  assert.deepEqual(Object.keys(data), ["v", "session", "created", "head", "dirty"]);
  assert.equal(data.head, git(root, "rev-parse", "HEAD").trim());
  assert.deepEqual(data.dirty.map(([path]) => path), ["a.ts"]);
  assert.match(data.dirty[0][1], /^f:[0-9a-f]{64}$/);
  assert.ok(!readFileSync(file, "utf8").includes("secret content"));
  assert.equal(readFileSync(join(root, ".harness/state/.gitignore"), "utf8"), "*\n");
  assert.ok(!git(root, "status", "--porcelain", "--untracked-files=all").includes(".harness/state"));
  assert.ok(lstatSync(file).isFile());
});

test("old snapshots are pruned, least recently used first; temp files don't pile up", () => {
  const root = repo();
  const options = { limits: { ...LIMITS, sessions: 3 } };
  const age = (session, seconds) => {
    const before = new Set(existsSync(join(root, SESSIONS_DIR)) ? snapshots(root) : []);
    start(root, session, "startup", options);
    const [name] = snapshots(root).filter((n) => !before.has(n));
    utimesSync(join(root, SESSIONS_DIR, name), new Date(seconds * 1000), new Date(seconds * 1000));
  };
  age("s1", 1000);
  age("s2", 2000);
  age("s3", 3000);
  writeFile(root, `${SESSIONS_DIR}/old.json.1.tmp`, "x");
  utimesSync(join(root, SESSIONS_DIR, "old.json.1.tmp"), new Date(0), new Date(0));
  writeFile(root, `${SESSIONS_DIR}/live.json.2.tmp`, "x");
  writeFile(root, `${SESSIONS_DIR}/notes.txt`, "not ours");
  assert.equal(scope(root, "s1", options).scoped, true, "reading s1 marks it used");
  start(root, "s4", "startup", options);
  const kept = ["s1", "s2", "s3", "s4"].map((s) => scope(root, s, options).scoped);
  assert.deepEqual(kept, [true, false, true, true]);
  assert.deepEqual(
    snapshots(root).filter((n) => !/^[0-9a-f]{64}\.json$/.test(n)),
    ["live.json.2.tmp", "notes.txt"],
  );
});

test("many sessions starting at once all get a whole snapshot, and a shared id gets one", async () => {
  const root = repo();
  writeFile(root, "a.ts", "wip\n");
  const script = join(mkdtempSync(join(tmpdir(), "harness-race-")), "start.mjs");
  const module = new URL("../lib/session-scope.mjs", import.meta.url).href;
  writeFileSync(
    script,
    `import { saveSnapshot } from ${JSON.stringify(module)};\n` +
      `process.stdout.write(String(saveSnapshot(process.argv[2], process.argv[3], "startup")));\n`,
  );
  const ids = ["same", "same", "same", "same", "x", "y", "z"];
  const results = await Promise.all(
    ids.map(
      (id) =>
        new Promise((resolve, reject) => {
          execFile(process.execPath, [script, root, id], (err, stdout) => (err ? reject(err) : resolve([id, stdout])));
        }),
    ),
  );
  assert.equal(results.filter(([id, out]) => id === "same" && out === "true").length, 1);
  assert.equal(snapshots(root).length, 4, "one per id and no temp files");
  for (const id of new Set(ids)) assert.equal(scope(root, id).scoped, true, id);
});

test("an unreadable earlier file stays in scope", { skip: process.getuid?.() === 0 }, () => {
  const root = repo();
  writeFile(root, "new.ts", "n\n");
  chmodSync(join(root, "new.ts"), 0o000);
  try {
    start(root);
    assert.deepEqual(scope(root).files, ["new.ts"]);
    assert.equal(statSync(join(root, "new.ts")).size, 2);
  } finally {
    chmodSync(join(root, "new.ts"), 0o644);
  }
});
