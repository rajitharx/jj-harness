import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../lib/config.mjs";
import { verifyGate } from "../hooks/policies/verify-gate.mjs";
import { saveSnapshot } from "../lib/session-scope.mjs";
import { runHook } from "../lib/harness.mjs";
import { readMetrics } from "../lib/metrics.mjs";
import { contentKeys, readPasses } from "../lib/passes.mjs";
import { buildReport, renderReport } from "../lib/stats.mjs";
import { bare, git, makeProject, makeRepo, writeFile } from "./helpers.mjs";

const PASS = "exit 0";
const FAIL = "echo first line; echo 'boom: expected 1 to equal 2' >&2; exit 1";

/** A command that appends one byte to a counter file outside the repo, then exits with `code`. */
function counter(code = 0) {
  const file = join(mkdtempSync(join(tmpdir(), "harness-count-")), "count");
  writeFileSync(file, "");
  return {
    cmd: `printf x >> '${file}'; exit ${code}`,
    runs: () => readFileSync(file, "utf8").length,
  };
}

/** Run the gate with a captured log. */
async function stop(root, { session = "s1", stop_hook_active = false, deadlineMs } = {}) {
  const logs = [];
  const verdict = await verifyGate({ session_id: session, stop_hook_active, cwd: root }, loadConfig(root), {
    log: (m) => logs.push(m),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  return { verdict: bare(verdict), metrics: verdict.metrics, logs };
}

const repo = (verify, stopGate) => makeRepo({ verify, ...(stopGate ? { stopGate } : {}) }, {
  "README.md": "hello\n",
  "src/a.ts": "export const a = 1;\n",
});
const touch = (root, path = "src/a.ts", content = `// ${Math.random()}\n`) => writeFile(root, path, content);

test("allows without running anything when the tree matches HEAD", async () => {
  const c = counter(1);
  const root = repo({ test: c.cmd });
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" });
  assert.equal(c.runs(), 0);
});

test("allows when disabled or when no gate commands are configured", async () => {
  const c = counter(1);
  const cases = [
    ["disabled", repo({ test: c.cmd }, { enabled: false })],
    ["no commands", repo({})],
    ["only format", repo({ format: c.cmd })],
  ];
  for (const [name, root] of cases) {
    touch(root);
    assert.deepEqual((await stop(root)).verdict, { kind: "allow" }, name);
  }
  assert.equal(c.runs(), 0);
});

test("a failing stage blocks with the stage, command and output tail, and stops there", async () => {
  const later = counter(0);
  const root = repo({ lint: FAIL, test: later.cmd });
  touch(root);
  const { verdict } = await stop(root);
  assert.equal(verdict.kind, "block");
  assert.match(verdict.reason, /the lint stage failed; it exited with code 1/);
  assert.ok(verdict.reason.includes(`Command: ${FAIL}`), verdict.reason);
  assert.match(verdict.reason, /boom: expected 1 to equal 2/);
  assert.match(verdict.reason, /gate will re-run/);
  assert.match(verdict.reason, /Attempt 1 of 3/);
  assert.equal(later.runs(), 0, "test stage did not run after lint failed");
});

test("runs lint, typecheck, test in order", async () => {
  const lint = counter(0);
  const root = repo({ test: FAIL, typecheck: `node -e "process.exit(2)"`, lint: lint.cmd });
  touch(root);
  const { verdict } = await stop(root);
  assert.equal(lint.runs(), 1);
  assert.match(verdict.reason, /the typecheck stage failed; it exited with code 2/);
});

test("output tail is capped at about 8 KB and keeps the end", async () => {
  const root = repo({ test: `node -e "console.log('BEGIN'.toLowerCase() + 'x'.repeat(50000) + 'THE-END'); process.exitCode = 1"` });
  touch(root);
  const { verdict } = await stop(root);
  assert.ok(verdict.reason.includes("THE-END"));
  assert.ok(!verdict.reason.includes("begin"), "start of the output is cut");
  assert.ok(verdict.reason.length < 9 * 1024, `reason length ${verdict.reason.length}`);
});

test("a pass tells the user which checks ran, which were skipped, and how many files each got", async () => {
  const ts = (run) => ({ run, files: ["**/*.ts"] });
  const PASS_FILES = "true {files}";
  const PASS_DIRS = "true {dirs}";
  const cases = [
    {
      name: "every stage ran: a whole-project stage has no count",
      verify: { lint: PASS_FILES, typecheck: PASS, test: PASS_FILES },
      change: (root) => (touch(root), touch(root, "README.md")),
      text: "harness: lint ✓ (2 files) typecheck ✓ test ✓ (2 files)",
    },
    {
      name: "a filter drops files: each stage shows what it received, not what changed",
      verify: { lint: ts(PASS_FILES), test: ts(PASS_FILES) },
      change: (root) => (touch(root), touch(root, "README.md"), touch(root, "docs/x.md")),
      text: "harness: lint ✓ (1 file) test ✓ (1 file)",
    },
    {
      name: "a filtered whole-project stage that ran has no count",
      verify: { lint: ts(PASS_FILES), typecheck: ts(PASS) },
      change: (root) => (touch(root), touch(root, "README.md")),
      text: "harness: lint ✓ (1 file) typecheck ✓",
    },
    {
      name: "a {dirs} stage counts the files its directories came from",
      verify: { lint: PASS_DIRS },
      change: (root) => (touch(root), touch(root, "src/b.ts"), touch(root, "README.md")),
      text: "harness: lint ✓ (3 files)",
    },
    {
      name: "a filtered stage is listed as skipped",
      verify: { lint: ts(PASS_FILES), test: PASS },
      change: (root) => touch(root, "README.md"),
      text: "harness: lint skipped test ✓",
    },
    {
      name: "only configured stages are listed",
      verify: { test: PASS_FILES },
      change: (root) => touch(root),
      text: "harness: test ✓ (1 file)",
    },
    {
      name: "nothing ran is never a pass",
      verify: { lint: ts(PASS_FILES), test: ts(PASS) },
      change: (root) => touch(root, "README.md"),
      text: "harness: no checks ran (lint skipped test skipped)",
    },
    {
      name: "only deletions: {files} stages skip, whole-project stages run",
      verify: { lint: PASS_FILES, typecheck: PASS },
      change: (root) => rmSync(join(root, "src/a.ts")),
      text: "harness: lint skipped typecheck ✓",
    },
  ];
  for (const { name, verify, change, text } of cases) {
    const root = repo(verify);
    change(root);
    assert.deepEqual((await stop(root)).verdict, { kind: "notice", text }, name);
  }
});

test("a pass saves the fingerprint; the next stop allows silently without re-running", async () => {
  const c = counter(0);
  const root = repo({ test: c.cmd });
  touch(root);
  assert.deepEqual((await stop(root)).verdict, { kind: "notice", text: "harness: test ✓" });
  assert.equal(c.runs(), 1);
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" }, "no repeated notice on an unchanged tree");
  assert.deepEqual((await stop(root, { session: "other" })).verdict, { kind: "allow" });
  assert.equal(c.runs(), 1, "not re-run while the tree is unchanged");

  const state = JSON.parse(readFileSync(join(root, ".harness/state/verify-gate.json"), "utf8"));
  assert.match(state.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(root, ".harness/state/.gitignore"), "utf8"), "*\n");
  assert.ok(!git(root, "status", "--porcelain", "--untracked-files=all").includes(".harness/state"), "state is ignored");
});

test("a change after a pass re-runs the checks", async () => {
  const c = counter(0);
  const root = repo({ test: c.cmd });
  touch(root, "src/a.ts", "one\n");
  await stop(root);
  assert.equal(c.runs(), 1);
  const cases = [
    ["edit an already-changed file", () => touch(root, "src/a.ts", "one two\n")],
    ["add an untracked file", () => touch(root, "src/b.ts", "b\n")],
    ["delete a tracked file", () => rmSync(join(root, "README.md"))],
  ];
  let expected = 1;
  for (const [name, change] of cases) {
    change();
    await stop(root);
    assert.equal(c.runs(), ++expected, name);
    await stop(root);
    assert.equal(c.runs(), expected, `${name}: then stable`);
  }
});

test("a changed verify command invalidates the fingerprint", async () => {
  const c = counter(0);
  // Ignore the config, so editing it does not count as a tree change by itself.
  const root = makeRepo({ verify: { test: c.cmd } }, { ".gitignore": ".harness/config.json\n", "a.ts": "a\n" });
  touch(root, "a.ts");
  await stop(root);
  await stop(root);
  assert.equal(c.runs(), 1);
  writeFile(root, ".harness/config.json", JSON.stringify({ verify: { test: c.cmd, lint: PASS } }));
  await stop(root);
  assert.equal(c.runs(), 2);
});

test("gives up after maxAttempts consecutive blocks, then resets for the next turn", async () => {
  const root = repo({ test: FAIL }, { maxAttempts: 2 });
  touch(root);
  const seq = [];
  for (let i = 0; i < 4; i++) {
    const { verdict, logs } = await stop(root, { stop_hook_active: i > 0 });
    seq.push(verdict.kind);
    if (i === 2) {
      assert.match(logs.join("\n"), /gave up after 2 attempts/);
      assert.equal(
        verdict.text,
        "harness: gave up after 2 blocked stops (stopGate.maxAttempts); allowed this stop with checks still failing.",
      );
    }
  }
  assert.deepEqual(seq, ["block", "block", "notice", "block"]);
});

test("stop_hook_active alone does not bypass the gate", async () => {
  const root = repo({ test: FAIL });
  touch(root);
  assert.equal((await stop(root, { stop_hook_active: true })).verdict.kind, "block");
});

test("attempts are counted per session", async () => {
  const root = repo({ test: FAIL }, { maxAttempts: 1 });
  touch(root);
  assert.equal((await stop(root, { session: "A" })).verdict.kind, "block");
  assert.equal((await stop(root, { session: "A" })).verdict.kind, "notice", "A gave up");
  assert.equal((await stop(root, { session: "B" })).verdict.kind, "block", "B has its own budget");
});

test("a pass resets the session's attempt count", async () => {
  const root = repo({ test: `node -e "process.exit(require('fs').existsSync('fixed') ? 0 : 1)"` }, { maxAttempts: 2 });
  touch(root);
  assert.equal((await stop(root)).verdict.kind, "block");
  touch(root, "fixed", "");
  assert.equal((await stop(root)).verdict.kind, "notice", "passed");
  rmSync(join(root, "fixed"));
  assert.equal((await stop(root)).verdict.kind, "block");
  assert.equal((await stop(root)).verdict.kind, "block", "count restarted from 0 after the pass");
});

test("{files} receives only changed, non-deleted files, root-relative", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "harness-argv-")), "argv.json");
  const script = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))`;
  const root = makeRepo(
    { verify: { test: "node argv.cjs {files}" } },
    { "argv.cjs": script, "a.ts": "a\n", "c.ts": "c\n", "e.ts": "e\n", "keep.ts": "k\n" },
  );
  touch(root, "a.ts", "a2\n");
  touch(root, "b.ts", "new\n");
  git(root, "mv", "c.ts", "d.ts");
  rmSync(join(root, "e.ts"));
  touch(root, "dir/f g's.ts", "untracked\n");
  touch(root, ".harness/progress.md", "- harness files are not source\n");
  assert.deepEqual((await stop(root)).verdict, { kind: "notice", text: "harness: test ✓ (4 files)" });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ["a.ts", "b.ts", "d.ts", "dir/f g's.ts"]);
});

test("a {files} stage is skipped when only deletions changed; whole-project stages still run", async () => {
  const typecheck = counter(0);
  const root = repo({ lint: `${FAIL} {files}`, typecheck: typecheck.cmd });
  rmSync(join(root, "src/a.ts"));
  assert.equal((await stop(root)).verdict.kind, "notice");
  assert.equal(typecheck.runs(), 1);
});

test("file filters: a docs-only change skips filtered stages and never reaches strict tools", async () => {
  const lint = counter(1);
  const typecheck = counter(1);
  const root = repo({
    lint: { run: `${lint.cmd} {files}`, files: ["**/*.ts"] },
    typecheck: { run: typecheck.cmd, files: ["**/*.ts"] },
  });
  touch(root, "README.md", "docs only\n");
  assert.deepEqual((await stop(root)).verdict, {
    kind: "notice",
    text: "harness: no checks ran (lint skipped typecheck skipped)",
  });
  assert.equal(lint.runs() + typecheck.runs(), 0);
  touch(root, "src/a.ts");
  assert.equal((await stop(root)).verdict.kind, "block", "a matching change runs the filtered stage");
  assert.equal(lint.runs(), 1);
});

test("a stage that runs past stopGate.timeoutSec fails as timed out", async () => {
  const root = repo({ test: `node -e "setTimeout(() => {}, 30000)"` }, { timeoutSec: 1 });
  touch(root);
  const { verdict } = await stop(root);
  assert.equal(verdict.kind, "block");
  assert.match(verdict.reason, /the test stage failed; it timed out after 1s/);
});

test("fails open when the project is not a git repo", async () => {
  const root = makeProject({ verify: { test: FAIL } });
  const { verdict, logs } = await stop(root);
  assert.deepEqual(verdict, { kind: "allow" });
  assert.match(logs.join("\n"), /could not list changed files/);
});

test("a corrupt state file is treated as empty", async () => {
  const root = repo({ test: FAIL });
  touch(root);
  writeFile(root, ".harness/state/verify-gate.json", "{ not json");
  writeFile(root, ".harness/state/.gitignore", "*\n");
  assert.equal((await stop(root)).verdict.kind, "block");
  assert.ok(existsSync(join(root, ".harness/state/verify-gate.json")));
});

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("stays bounded when the state can't be saved: allows instead of blocking forever", async () => {
  const cases = [
    ["read-only .harness", (root) => chmodSync(join(root, ".harness"), 0o555), isRoot],
    ["a directory at the state file", (root) => mkdirSync(join(root, ".harness/state/verify-gate.json"), { recursive: true }), false],
  ];
  for (const [name, breakState, skip] of cases) {
    if (skip) continue; // root ignores file permissions
    const root = repo({ test: FAIL });
    touch(root);
    breakState(root);
    try {
      const kinds = [];
      const logs = [];
      const texts = [];
      for (let i = 0; i < 5; i++) {
        const r = await stop(root, { stop_hook_active: i > 0 });
        kinds.push(r.verdict.kind);
        texts.push(r.verdict.text);
        logs.push(...r.logs);
      }
      assert.deepEqual(kinds, Array(5).fill("notice"), name);
      assert.match(logs.join("\n"), /could not save state|counter/, name);
      assert.match(
        texts[0],
        /^harness: the test check failed, but the attempt counter in \.harness\/state could not be saved, so the gate allowed this stop/,
        name,
      );
      for (const t of texts) assert.match(t, /allowed this stop/, name);
    } finally {
      chmodSync(join(root, ".harness"), 0o755);
    }
  }
});

test("backstop: an unreadable counter on a continuation allows without running", async () => {
  const c = counter(1);
  const root = repo({ test: c.cmd });
  touch(root);
  mkdirSync(join(root, ".harness/state/verify-gate.json"), { recursive: true });
  const { verdict, logs } = await stop(root, { stop_hook_active: true });
  assert.deepEqual(verdict, {
    kind: "notice",
    text: "harness: checks not run: the attempt counter in .harness/state/verify-gate.json is unreadable, so the gate allowed this stop.",
  });
  assert.equal(c.runs(), 0);
  assert.match(logs.join("\n"), /unreadable/);
});

test("writes .harness/state/.gitignore even when the directory already exists", async () => {
  const root = repo({ test: PASS });
  mkdirSync(join(root, ".harness/state"));
  writeFile(root, ".harness/state/notes.txt", "x");
  touch(root);
  await stop(root);
  assert.equal(readFileSync(join(root, ".harness/state/.gitignore"), "utf8"), "*\n");
  assert.ok(!git(root, "status", "--porcelain", "--untracked-files=all").includes(".harness/state"));
});

test("an overall deadline caps the stages and allows with a notice once it passes", async () => {
  const later = counter(1);
  const root = repo({ lint: `node -e "setTimeout(() => {}, 30000)"`, test: later.cmd });
  touch(root);
  const started = Date.now();
  const { verdict, logs } = await stop(root, { deadlineMs: 500 });
  assert.deepEqual(verdict, {
    kind: "notice",
    text: "harness: ran out of time at the lint check; allowed this stop with the remaining checks unfinished.",
  });
  assert.ok(Date.now() - started < 5000, "lint was cut at the deadline, not at timeoutSec");
  assert.match(logs.join("\n"), /ran out of time/);
  assert.equal(later.runs(), 0);

  const none = await stop(root, { deadlineMs: 0 });
  assert.equal(none.verdict.kind, "notice");
  assert.match(none.verdict.text, /ran out of time at the lint check/);
  assert.equal(later.runs(), 0, "no stage starts after the deadline");
});

test("a deadline notice names the checks that passed before it", async () => {
  const root = repo({ lint: PASS, test: `node -e "setTimeout(() => {}, 30000)"` });
  touch(root);
  const { verdict } = await stop(root, { deadlineMs: 1500 });
  assert.deepEqual(verdict, {
    kind: "notice",
    text: "harness: ran out of time at the test check after lint ✓; allowed this stop with the remaining checks unfinished.",
  });
});

test("silent where nothing was looked at: no changes, disabled, nothing configured, not a git repo", async () => {
  const cases = [
    ["clean tree", repo({ test: PASS })],
    ["disabled", (() => { const r = repo({ test: PASS }, { enabled: false }); touch(r); return r; })()],
    ["nothing configured", (() => { const r = repo({}); touch(r); return r; })()],
    ["not a git repo", makeProject({ verify: { test: PASS } })],
  ];
  for (const [name, root] of cases) assert.deepEqual((await stop(root)).verdict, { kind: "allow" }, name);
});

// ---------------------------------------------------------------- metrics

/** The gate's metrics with the timings dropped (ms is checked separately). */
const shape = ({ metrics }) => ({
  outcome: metrics.outcome,
  attempt: metrics.attempt,
  changedFiles: metrics.changedFiles,
  stages: metrics.stages.map(({ name, configured, ran, result, filesChecked }) => [name, configured, ran, result, filesChecked]),
});

test("metrics: every outcome records the stages, the files each checked and the attempt", async () => {
  const slow = `node -e "setTimeout(() => {}, 30000)"`;
  const never = { run: "exit 0 # {files}", files: ["**/*.py"] };
  const cases = [
    {
      name: "pass: whole-project commands count every changed file",
      root: () => repo({ lint: PASS, test: PASS }),
      expected: { outcome: "pass", attempt: 1, changedFiles: 1, stages: [["lint", true, true, "pass", 1], ["typecheck", false, false, "skipped", 0], ["test", true, true, "pass", 1]] },
    },
    {
      name: "pass: a stage with a files filter counts only the files it was given",
      root: () => {
        const r = repo({ lint: { run: "exit 0 # {files}", files: ["src/**/*.ts"] }, test: PASS });
        writeFile(r, "README.md", "changed\n");
        return r;
      },
      expected: { outcome: "pass", attempt: 1, changedFiles: 2, stages: [["lint", true, true, "pass", 1], ["typecheck", false, false, "skipped", 0], ["test", true, true, "pass", 2]] },
    },
    {
      name: "pass: a whole-project command with a files filter covers only the files that match it",
      root: () => {
        const r = repo({ lint: { run: "exit 0", files: ["src/**/*.ts"] } });
        writeFile(r, "README.md", "changed\n");
        return r;
      },
      expected: { outcome: "pass", attempt: 1, changedFiles: 2, stages: [["lint", true, true, "pass", 1], ["typecheck", false, false, "skipped", 0], ["test", false, false, "skipped", 0]] },
    },
    {
      name: "block: the failing stage is recorded as fail and later stages did not run",
      root: () => repo({ lint: FAIL, test: PASS }),
      expected: { outcome: "block", attempt: 1, changedFiles: 1, stages: [["lint", true, true, "fail", 1], ["typecheck", false, false, "skipped", 0], ["test", true, false, "skipped", 0]] },
    },
    {
      name: "block on a timeout",
      root: () => repo({ test: slow }, { timeoutSec: 1 }),
      expected: { outcome: "block", attempt: 1, changedFiles: 1, stages: [["lint", false, false, "skipped", 0], ["typecheck", false, false, "skipped", 0], ["test", true, true, "timeout", 1]] },
    },
    {
      name: "nothing-ran: every stage skipped",
      root: () => repo({ lint: never, test: never }),
      expected: { outcome: "nothing-ran", attempt: 1, changedFiles: 1, stages: [["lint", true, false, "skipped", 0], ["typecheck", false, false, "skipped", 0], ["test", true, false, "skipped", 0]] },
    },
    {
      name: "changedFiles leaves out deleted files and harness files",
      root: () => {
        const r = repo({ lint: PASS });
        rmSync(join(r, "README.md"));
        writeFile(r, ".harness/progress.md", "notes\n");
        return r;
      },
      expected: { outcome: "pass", attempt: 1, changedFiles: 1, stages: [["lint", true, true, "pass", 1], ["typecheck", false, false, "skipped", 0], ["test", false, false, "skipped", 0]] },
    },
  ];
  for (const { name, root, expected } of cases) {
    const r = root();
    touch(r);
    const result = await stop(r);
    assert.deepEqual(shape(result), expected, name);
    assert.match(result.metrics.fingerprint, /^[0-9a-f]{64}$/, name);
    assert.ok(result.metrics.stages.every((s) => Number.isInteger(s.ms) && s.ms >= 0), name);
  }
});

test("metrics: gave-up and deadline outcomes", async () => {
  const root = repo({ lint: FAIL }, { maxAttempts: 1 });
  touch(root);
  assert.equal((await stop(root)).metrics.outcome, "block");
  const gaveUp = await stop(root);
  assert.deepEqual(shape(gaveUp), {
    outcome: "gave-up",
    attempt: 2,
    changedFiles: 1,
    stages: [["lint", true, false, "skipped", 0], ["typecheck", false, false, "skipped", 0], ["test", false, false, "skipped", 0]],
  });

  const slow = repo({ lint: PASS, test: `node -e "setTimeout(() => {}, 30000)"` });
  touch(slow);
  assert.deepEqual(shape(await stop(slow, { deadlineMs: 1500 })).stages, [["lint", true, true, "pass", 1], ["typecheck", false, false, "skipped", 0], ["test", true, true, "timeout", 1]]);
  const early = await stop(slow, { deadlineMs: 0 });
  assert.equal(early.metrics.outcome, "deadline");
  assert.equal(early.metrics.stages.find((s) => s.name === "lint").ran, false, "no stage started after the deadline");
});

test("metrics: attempt counts the stops since the last pass, and the pass after blocks records it", async () => {
  const root = repo({ test: `test -f ok.flag` });
  touch(root);
  assert.equal((await stop(root)).metrics.attempt, 1);
  assert.equal((await stop(root, { stop_hook_active: true })).metrics.attempt, 2);
  writeFile(root, "ok.flag", "");
  const pass = await stop(root, { stop_hook_active: true });
  assert.deepEqual([pass.metrics.outcome, pass.metrics.attempt], ["pass", 3]);
});

test("metrics: the silent paths record nothing", async () => {
  const unchanged = repo({ test: PASS });
  touch(unchanged);
  assert.equal((await stop(unchanged)).metrics.outcome, "pass");
  assert.equal((await stop(unchanged)).metrics, undefined, "no new changes since the last pass");
  assert.equal((await stop(repo({ test: PASS }))).metrics, undefined, "clean tree");
  const none = repo({});
  touch(none);
  assert.equal((await stop(none)).metrics, undefined, "nothing configured");
  const unreadable = repo({ test: FAIL });
  touch(unreadable);
  mkdirSync(join(unreadable, ".harness/state/verify-gate.json"), { recursive: true });
  assert.equal((await stop(unreadable, { stop_hook_active: true })).metrics, undefined, "unreadable counter");
});

test("metrics: carry no paths, output or commands", async () => {
  const root = repo({ lint: FAIL });
  touch(root);
  const { metrics } = await stop(root);
  const text = JSON.stringify(metrics);
  for (const leak of ["a.ts", "src/", "boom", "first line", "echo", root]) assert.ok(!text.includes(leak), `"${leak}"`);
});

// ---------------------------------------------------------------- session scope

/** A command that records the files it was given, and fails if one of them contains FAIL. */
function recorder() {
  const dir = mkdtempSync(join(tmpdir(), "harness-record-"));
  const out = join(dir, "runs");
  const script = join(dir, "record.cjs");
  writeFileSync(out, "");
  writeFileSync(
    script,
    `const fs = require("fs"); const files = process.argv.slice(2);
     fs.appendFileSync(${JSON.stringify(out)}, files.join(",") + "\\n");
     if (files.some((f) => fs.readFileSync(f, "utf8").includes("FAIL"))) process.exit(1);`,
  );
  return {
    cmd: `node '${script}' {files}`,
    runs: () => readFileSync(out, "utf8").split("\n").slice(0, -1),
  };
}

const begin = (root, session = "s1", source = "startup") => saveSnapshot(root, session, source, { log: () => {} });
const commitAll = (root) => (git(root, "add", "-A"), git(root, "commit", "-q", "-m", "work"));
const LEFT = (n) => `${n} uncommitted file${n === 1 ? "" : "s"} from before this session`;

test("session scope: only the session's files are checked, and the notice counts what was left out", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  touch(root, "src/old.ts", "FAIL: someone's unfinished work\n");
  begin(root);
  touch(root, "src/a.ts", "mine\n");
  const { verdict, metrics } = await stop(root);
  assert.deepEqual(verdict, { kind: "notice", text: `harness: test ✓ (1 file) · left out ${LEFT(1)}` });
  assert.deepEqual(r.runs(), ["src/a.ts"]);
  assert.deepEqual([metrics.changedFiles, metrics.excludedFiles], [1, 1]);
});

test("session scope: work committed mid-turn is checked and can block, though the tree is clean", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  begin(root);
  touch(root, "src/a.ts", "FAIL\n");
  commitAll(root);
  assert.equal(git(root, "status", "--porcelain"), "");
  const blocked = await stop(root);
  assert.equal(blocked.verdict.kind, "block");
  assert.doesNotMatch(blocked.verdict.reason, /before this session/);
  assert.equal(blocked.metrics.changedFiles, 1);

  touch(root, "src/a.ts", "fixed\n");
  commitAll(root);
  assert.deepEqual((await stop(root, { stop_hook_active: true })).verdict, { kind: "notice", text: "harness: test ✓ (1 file)" });
  assert.deepEqual(r.runs(), ["src/a.ts", "src/a.ts"]);
});

test("session scope: committing work that already passed runs nothing again; new committed content does", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  begin(root);
  touch(root, "src/a.ts", "ok\n");
  await stop(root);
  commitAll(root);
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" }, "same content, already checked");
  assert.equal(r.runs().length, 1);
  touch(root, "src/b.ts", "b\n");
  commitAll(root);
  await stop(root);
  assert.deepEqual(r.runs(), ["src/a.ts", "src/a.ts,src/b.ts"], "the new commit changes the scope");
});

test("session scope: a pass in one session never stands for another session's identical-looking scope", async () => {
  const c = counter(0);
  const root = repo({ test: c.cmd });
  begin(root, "s1");
  rmSync(join(root, "src/a.ts"));
  assert.equal((await stop(root, { session: "s1" })).verdict.kind, "notice");
  assert.deepEqual((await stop(root, { session: "s1" })).verdict, { kind: "allow" }, "unchanged within the session");
  git(root, "checkout", "-q", "--", "src/a.ts");
  writeFile(root, "README.md", "committed since\n");
  commitAll(root);
  begin(root, "s2");
  rmSync(join(root, "src/a.ts"));
  assert.equal((await stop(root, { session: "s2" })).verdict.kind, "notice");
  assert.equal(c.runs(), 2);
});

test("session scope: losing the snapshot during a run never marks unchecked files as passed", async () => {
  const root = repo({ test: `rm -rf .harness/state/sessions; printf x >> runs.ignored` });
  writeFile(root, ".git/info/exclude", "*.ignored\n");
  touch(root, "src/old.ts", "never checked\n");
  begin(root);
  touch(root);
  assert.equal((await stop(root)).verdict.kind, "notice");
  assert.equal((await stop(root)).verdict.kind, "notice", "runs again, now on every uncommitted file");
  assert.equal(readFileSync(join(root, "runs.ignored"), "utf8"), "xx");
});

test("session scope: committing earlier work brings it into scope and past the fingerprint", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  touch(root, "src/old.ts", "FAIL\n");
  begin(root);
  touch(root, "src/a.ts", "mine\n");
  assert.equal((await stop(root)).verdict.kind, "notice");
  commitAll(root);
  assert.equal((await stop(root)).verdict.kind, "block");
  assert.deepEqual(r.runs(), ["src/a.ts", "src/a.ts,src/old.ts"]);
});

test("session scope: editing earlier work brings it into scope", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  touch(root, "src/old.ts", "wip\n");
  begin(root);
  assert.equal((await stop(root)).verdict.kind, "notice");
  assert.deepEqual(r.runs(), []);
  touch(root, "src/old.ts", "FAIL now\n");
  assert.equal((await stop(root)).verdict.kind, "block");
  assert.deepEqual(r.runs(), ["src/old.ts"]);
});

test("session scope: with only earlier work uncommitted, nothing runs and the user is told once", async () => {
  const c = counter(1);
  const root = repo({ test: c.cmd });
  touch(root, "src/a.ts", "wip\n");
  touch(root, "src/b.ts", "wip\n");
  begin(root);
  begin(root, "s2");
  const first = await stop(root);
  assert.deepEqual(first.verdict, {
    kind: "notice",
    text: `harness: no checks ran: nothing changed in this session. Left out ${LEFT(2)} (/harness:verify checks them).`,
  });
  assert.equal(first.metrics, undefined, "nothing to measure, so an earlier run's coverage stands");
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" }, "not repeated");
  assert.equal((await stop(root, { session: "s2" })).verdict.kind, "notice", "another session is told too");
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" });
  assert.equal(c.runs(), 0);
});

test("session scope: telling the user keeps the pass fingerprint and the attempt counts", async () => {
  const root = repo({ test: PASS });
  touch(root, "src/a.ts", "wip\n");
  begin(root);
  const saved = { fingerprint: "f".repeat(64), attempts: { other: 2 } };
  writeFile(root, ".harness/state/verify-gate.json", JSON.stringify(saved));
  await stop(root);
  const state = () => JSON.parse(readFileSync(join(root, ".harness/state/verify-gate.json"), "utf8"));
  assert.deepEqual(state(), { ...saved, told: ["s1"] });
  touch(root, "src/b.ts", "mine\n");
  await stop(root);
  assert.deepEqual([state().attempts, state().told], [{ other: 2 }, ["s1"]]);

  writeFile(root, ".harness/state/verify-gate.json", "{ not json");
  rmSync(join(root, "src/b.ts"));
  assert.equal((await stop(root, { stop_hook_active: true })).verdict.kind, "notice");
  assert.equal(readFileSync(join(root, ".harness/state/verify-gate.json"), "utf8"), "{ not json", "an unreadable counter is left alone");
});

test("session scope: uncommitted harness files from before aren't worth a notice or a count", async () => {
  const root = repo({ test: PASS });
  touch(root, ".harness/progress.md", "earlier\n");
  begin(root);
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" });
  touch(root);
  assert.deepEqual((await stop(root)).verdict, { kind: "notice", text: "harness: test ✓" });
});

test("session scope: a block names the left-out files, up to five", async () => {
  const root = repo({ test: FAIL });
  for (let i = 1; i <= 7; i++) touch(root, `old${i}.ts`, "wip\n");
  begin(root);
  touch(root);
  const { verdict, metrics } = await stop(root);
  assert.match(
    verdict.reason,
    /Not counted as this session's changes: 7 uncommitted files from before this session \(old1\.ts, old2\.ts, old3\.ts, old4\.ts, old5\.ts, … \(\+2 more\)\)\./,
  );
  assert.match(verdict.reason, /tell the user rather than changing their work/);
  assert.ok(!JSON.stringify(metrics).includes("old1"));
});

test("session scope: every notice says what was left out", async () => {
  const sentence = (n) => ` Also left out ${LEFT(n)}\\.$`;
  const gaveUp = repo({ test: FAIL }, { maxAttempts: 1 });
  touch(gaveUp, "old.ts", "wip\n");
  begin(gaveUp);
  touch(gaveUp);
  await stop(gaveUp);
  assert.match((await stop(gaveUp)).verdict.text, new RegExp(`^harness: gave up .*\\.${sentence(1)}`));

  const late = repo({ test: PASS });
  touch(late, "old.ts", "wip\n");
  begin(late);
  touch(late);
  assert.match((await stop(late, { deadlineMs: 0 })).verdict.text, new RegExp(`^harness: ran out of time .*\\.${sentence(1)}`));

  const unsaved = repo({ test: FAIL });
  touch(unsaved, "old.ts", "wip\n");
  begin(unsaved);
  touch(unsaved);
  mkdirSync(join(unsaved, ".harness/state/verify-gate.json"));
  assert.match((await stop(unsaved)).verdict.text, new RegExp(`could not be saved.*\\.${sentence(1)}`));
});

test("session scope: /clear makes the last session's failing work earlier work, and says so", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  begin(root);
  touch(root, "src/a.ts", "FAIL\n");
  assert.equal((await stop(root)).verdict.kind, "block");
  begin(root, "s2", "clear");
  const after = await stop(root, { session: "s2" });
  assert.match(after.verdict.text, /nothing changed in this session\. Left out 1 uncommitted file/);
  assert.equal((await stop(root)).verdict.kind, "block", "the first session, resumed, still checks it");
});

test("session scope: resume and compact keep the first snapshot", async () => {
  for (const source of ["resume", "compact"]) {
    const r = recorder();
    const root = repo({ test: r.cmd });
    begin(root);
    touch(root, "src/a.ts", "FAIL\n");
    commitAll(root);
    begin(root, "s1", source);
    assert.equal((await stop(root)).verdict.kind, "block", source);
  }
});

test("session scope: without a usable snapshot the gate checks every uncommitted file, as before", async () => {
  const cases = [
    ["no snapshot", () => {}],
    ["resumed without one", (root) => begin(root, "s1", "resume")],
    ["another session's only", (root) => begin(root, "other")],
    [
      "a corrupt one",
      (root) => {
        begin(root);
        const dir = join(root, ".harness/state/sessions");
        for (const name of readdirSync(dir)) writeFileSync(join(dir, name), "{");
      },
    ],
  ];
  for (const [name, prepare] of cases) {
    const r = recorder();
    const root = repo({ test: r.cmd });
    touch(root, "src/old.ts", "FAIL\n");
    prepare(root);
    const { verdict, metrics } = await stop(root);
    assert.equal(verdict.kind, "block", name);
    assert.doesNotMatch(verdict.reason, /before this session/, name);
    assert.equal(metrics.excludedFiles, 0, name);
    assert.deepEqual(r.runs(), ["src/old.ts"], name);
  }
});

// ---------------------------------------------------------------- checks that can't run, long lists, block reasons

// Longer than any system passes to a process.
const UNSTARTABLE = `true # ${"x".repeat(2_000_000)}`;
const savedState = (root) => JSON.parse(readFileSync(join(root, ".harness/state/verify-gate.json"), "utf8"));

test("a command that can't be started never blocks and is never recorded as a pass", async () => {
  const later = counter(0);
  const root = repo({ lint: UNSTARTABLE, test: later.cmd });
  touch(root);
  for (let i = 0; i < 5; i++) {
    const { verdict, metrics, logs } = await stop(root, { stop_hook_active: i > 0 });
    assert.equal(verdict.kind, "notice");
    assert.match(
      verdict.text,
      /^harness: lint did not run test ✓ · not a pass, but the stop is allowed\. lint: could not start: .*E2BIG.*\.$/,
    );
    assert.equal(metrics.outcome, "not-run");
    assert.deepEqual(
      metrics.stages.map((s) => [s.name, s.ran, s.result, s.filesChecked]),
      [["lint", false, "not-run", 0], ["typecheck", false, "skipped", 0], ["test", true, "pass", 1]],
    );
    assert.match(logs.join("\n"), /lint stage did not run/);
  }
  assert.equal(later.runs(), 5, "nothing was fingerprinted, so each stop checks again");
  assert.deepEqual(savedState(root), { fingerprint: null, attempts: {} });
});

test("a real failure still blocks beside a command that can't be started, and the counter still bounds it", async () => {
  const root = repo({ lint: UNSTARTABLE, test: FAIL }, { maxAttempts: 2 });
  touch(root);
  const kinds = [];
  for (let i = 0; i < 3; i++) kinds.push((await stop(root, { stop_hook_active: i > 0 })).verdict.kind);
  assert.deepEqual(kinds, ["block", "block", "notice"]);
});

test("a command that can't be started resets the attempt count and leaves an earlier pass alone", async () => {
  const root = repo({ test: "true" });
  touch(root);
  writeFile(root, ".harness/state/verify-gate.json", JSON.stringify({ fingerprint: "a".repeat(64), attempts: { s1: 2, s2: 1 } }));
  writeFile(root, ".harness/config.json", JSON.stringify({ verify: { test: UNSTARTABLE } }));
  await stop(root);
  assert.deepEqual(savedState(root), { fingerprint: "a".repeat(64), attempts: { s2: 1 } });
});

test("session scope: a branch switch bringing a very long list is checked in full and doesn't block", async () => {
  const r = recorder();
  const root = repo({ test: r.cmd });
  const dir = "packages/web-application/src/components";
  const n = 3000;
  git(root, "checkout", "-q", "-b", "other");
  for (let i = 0; i < n; i++) writeFile(root, `${dir}/SomeComponentName${i}.test.tsx`, `${i}\n`);
  commitAll(root);
  git(root, "checkout", "-q", "-");
  begin(root);
  git(root, "checkout", "-q", "other");
  const { verdict, metrics } = await stop(root);
  assert.deepEqual(verdict, { kind: "notice", text: `harness: test ✓ (${n} files)` });
  assert.ok(r.runs().length > 1, "split over several commands");
  assert.equal(new Set(r.runs().flatMap((line) => line.split(","))).size, n);
  assert.equal(metrics.stages.find((s) => s.name === "test").filesChecked, n);
  assert.deepEqual((await stop(root)).verdict, { kind: "allow" });
});

test("a long list that runs out of time is not run, not a block", async () => {
  const root = repo({ test: `node -e "setTimeout(() => {}, 30000)" -- {files}` }, { timeoutSec: 1 });
  const long = "d".repeat(200);
  for (let i = 0; i < 600; i++) writeFile(root, `${long}/${long.slice(0, 100)}${i}.ts`, "x");
  const { verdict, metrics } = await stop(root);
  assert.equal(verdict.kind, "notice");
  assert.match(verdict.text, /test did not run · not a pass.*ran out of time \(1s\) on a file list split over several runs/);
  assert.equal(metrics.outcome, "not-run");
});

test("session scope: the left-out warning and the instructions survive runHook's cap, whatever the sizes", async () => {
  const noisy = `node -e "for (let i = 0; i < 2000; i++) console.log('error line ' + i); console.log('THE-END'); process.exit(1)"`;
  const dir = `packages/web/${"deeply-nested-directory-name/".repeat(7)}`;
  const cases = [
    { name: "long output and many files", lint: `${noisy} -- {files}`, session: 25, earlier: 2 },
    { name: "a very long command, long output and long left-out names", lint: `${noisy} -- {files}`, session: 400, earlier: 8, prefix: dir },
    { name: "a long command as written", lint: `${noisy} # ${"c".repeat(20_000)}`, session: 1, earlier: 1 },
  ];
  for (const { name, lint, session, earlier, prefix = "" } of cases) {
    const root = repo({ lint });
    git(root, "checkout", "-q", "-b", "other");
    writeFile(root, "upstream.ts", "u\n");
    commitAll(root);
    git(root, "checkout", "-q", "-");
    for (let i = 0; i < earlier; i++) writeFile(root, `${prefix}earlier${i}.ts`, "wip\n");
    const input = { cwd: root, session_id: "s1" };
    const quiet = { log: () => {} };
    await runHook("SessionStart", { ...input, source: "startup" }, quiet);
    git(root, "checkout", "-q", "other");
    for (let i = 0; i < session; i++) writeFile(root, `${prefix}Component${i}.tsx`, "x\n");
    const { reason } = (await runHook("Stop", input, quiet)).output;
    assert.ok(reason.length <= 9500, `${name}: ${reason.length}`);
    for (const part of [
      /HEAD moved during this session/,
      /tell the user before editing it/,
      new RegExp(`Not counted as this session's changes: ${earlier} uncommitted`),
      /tell the user rather than changing their work/,
      /^Command: node -e/m,
      /THE-END/,
      /Fix the failure.*\(Attempt 1 of 3\.\)$/,
    ]) {
      assert.match(reason, part, name);
    }
    assert.doesNotMatch(reason, /…\[truncated\]/, name);
  }
});

test("session scope: the HEAD note appears only when HEAD moved", async () => {
  const root = repo({ test: FAIL });
  begin(root);
  touch(root);
  assert.doesNotMatch((await stop(root)).verdict.reason, /HEAD moved/);
  commitAll(root);
  const { reason } = (await stop(root)).verdict;
  assert.match(reason, /HEAD moved during this session/);
  assert.match(reason, /That includes your own commits/, "an ordinary commit mustn't read as someone else's code");
});

test("session scope: a snapshot that becomes usable during a run doesn't mark the wider list as passed either", async () => {
  // The snapshot is out of the way when the gate starts, and the check puts it back.
  const root = repo({ test: PASS });
  begin(root);
  const dir = ".harness/state/sessions";
  const [name] = readdirSync(join(root, dir));
  renameSync(join(root, dir, name), join(root, dir, "held"));
  writeFile(root, ".harness/config.json", JSON.stringify({ verify: { test: `mv ${dir}/held ${dir}/${name}` } }));
  touch(root);
  assert.equal((await stop(root)).verdict.kind, "notice");
  assert.ok(existsSync(join(root, dir, name)), "the check ran and restored it");
  assert.equal(savedState(root).fingerprint, null);
});

/** Enough long paths that a `{files}` command is split. */
const longList = (root) => {
  const long = "d".repeat(200);
  for (let i = 0; i < 600; i++) writeFile(root, `${long}/${long.slice(0, 100)}${i}.ts`, "x");
};
const HANG = `node -e "setTimeout(() => {}, 30000)"`;

test("a whole-project command that hangs blocks, though an earlier entry of its stage was split", async () => {
  const root = repo({ test: ["true {files}", HANG] }, { timeoutSec: 3 });
  longList(root);
  const { verdict, metrics } = await stop(root);
  assert.equal(verdict.kind, "block");
  assert.match(verdict.reason, /the test stage failed; it timed out after 3s/);
  assert.equal(metrics.stages.find((s) => s.name === "test").result, "timeout");
});

test("stats: a stage that did not run is not a failure caught, and is shown as not run", async () => {
  // The limit also covers the second stop, where every batch must finish on a slow runner.
  const root = repo({ lint: `node -e "if (!require('fs').existsSync('fixed')) setTimeout(() => {}, 30000)" -- {files}`, test: "test -f fixed" }, { timeoutSec: 5 });
  longList(root);
  const input = { cwd: root, session_id: "s1" };
  const quiet = { log: () => {} };
  assert.equal((await runHook("Stop", input, quiet)).output.decision, "block");
  const blocked = buildReport(readMetrics(root), { scope: "last" });
  assert.equal(blocked.sessions[0].stages.find((s) => s.name === "lint").state, "not-run");
  assert.match(renderReport(blocked), /^stages {18}lint did not run · /m);
  writeFile(root, "fixed", "");
  assert.equal((await runHook("Stop", { ...input, stop_hook_active: true }, quiet)).output.decision, undefined);
  assert.deepEqual(buildReport(readMetrics(root), { scope: "last" }).sessions[0].caught, { total: 1, byStage: { test: 1 } });
});

// ---------------------------------------------------------------- pass records

const passFiles = (root) => readPasses(root).map((r) => ({ session: r.session, stages: r.stages, files: r.files }));
const keys = (root, ...paths) => [...contentKeys(root, paths).values()];

test("pass records: a pass records the files its passing stages covered, with those stages", async () => {
  const root = repo({ lint: { run: "true {files}", files: ["**/*.ts"] }, typecheck: { run: PASS, files: ["**/*.go"] }, test: { run: "true {files}", files: ["**/*.ts"] } });
  touch(root);
  touch(root, "README.md");
  const { metrics } = await stop(root);
  assert.equal(metrics.outcome, "pass");
  // README.md matched no stage's filter, and typecheck was skipped.
  assert.deepEqual(passFiles(root), [{ session: "s1", stages: ["lint", "test"], files: keys(root, "src/a.ts") }]);
  await stop(root);
  assert.equal(passFiles(root).length, 1, "nothing new, nothing recorded");
});

test("pass records: only a pass is recorded", async () => {
  const cases = [
    { name: "a block, even after a stage passed", verify: { lint: PASS, test: FAIL }, outcome: "block" },
    { name: "every stage skipped", verify: { test: { run: PASS, files: ["**/*.go"] } }, outcome: "nothing-ran" },
    { name: "a check that couldn't run", verify: { lint: PASS, test: { run: "true", cwd: "src/missing" } }, outcome: "not-run", change: "src/missing/x.ts" },
  ];
  for (const { name, verify, outcome, change } of cases) {
    const root = repo(verify);
    touch(root);
    if (change) {
      // A directory that can't be a working directory: the command can't start.
      writeFile(root, change, "x\n");
      chmodSync(join(root, "src/missing"), 0o600);
    }
    const { metrics } = await stop(root);
    if (change) chmodSync(join(root, "src/missing"), 0o700);
    assert.equal(metrics.outcome, outcome, name);
    assert.deepEqual(passFiles(root), [], name);
  }
});

test("pass records: a file a check rewrote isn't claimed", async () => {
  const root = repo({ lint: `printf 'fixed\\n' > src/a.ts`, test: PASS });
  touch(root);
  touch(root, "src/b.ts");
  assert.equal((await stop(root)).metrics.outcome, "pass");
  assert.deepEqual(passFiles(root)[0].files, keys(root, "src/b.ts"));
});

test("pass records: an unwritable record leaves the verdict as it was", async () => {
  const root = repo({ test: PASS });
  touch(root);
  mkdirSync(join(root, ".harness/state/passes.jsonl"), { recursive: true });
  const { verdict, logs } = await stop(root);
  assert.deepEqual(verdict, { kind: "notice", text: "harness: test ✓" });
  assert.ok(logs.some((l) => /^passes: could not record/.test(l)), logs.join("\n"));
});

test("hashing for the pass record never takes the checks' time", async () => {
  const cases = [
    { name: "a failing stage still blocks", command: FAIL, kind: "block" },
    { name: "a passing stage still passes, with nothing recorded", command: PASS, kind: "notice" },
  ];
  for (const { name, command, kind } of cases) {
    const root = repo({ test: command });
    writeFile(root, ".gitattributes", "*.gen filter=hang\n");
    git(root, "add", ".gitattributes");
    git(root, "commit", "-q", "-m", "attributes");
    // Untracked files: git status lists them without running the filter, hashing runs it.
    git(root, "config", "filter.hang.clean", "sleep 30");
    for (let i = 0; i < 60; i++) writeFile(root, `gen/f${i}.gen`, `${i}\n`);
    const started = Date.now();
    // A 30 s gate budget: hashing may use a tenth of it.
    const { verdict, logs } = await stop(root, { deadlineMs: 30_000 });
    assert.equal(verdict.kind, kind, `${name}: ${JSON.stringify(verdict)}`);
    assert.ok(Date.now() - started < 15_000, `${name}: ${Date.now() - started} ms`);
    assert.ok(logs.some((l) => /^passes: 60 changed file\(s\) not hashed/.test(l)), logs.join("\n"));
    assert.deepEqual(passFiles(root), [], name);
    if (kind === "block") assert.match(verdict.reason, /the test stage failed/);
    else assert.equal(verdict.text, "harness: test ✓");
  }
});
