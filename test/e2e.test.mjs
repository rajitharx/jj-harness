// End-to-end: one simulated Claude Code session against a fixture git project.
// Every hook is spawned the way hooks/hooks.json declares it (the same shell
// command, with ${CLAUDE_PLUGIN_ROOT} set), fed realistic hook input JSON, and
// its stdout is compared with the exact JSON shape Claude Code reads. The
// verify commands are small node stubs that log their arguments to a file
// outside the repo, so the test can see what each stage was given. One session
// also runs through runHook in-process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "../lib/harness.mjs";
import { git, makeRepo, writeFile } from "./helpers.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOKS = JSON.parse(readFileSync(join(PLUGIN_ROOT, "hooks", "hooks.json"), "utf8")).hooks;

// Each stub appends `<stage> <args as JSON>` to $STUB_LOG. The test stub fails
// when any file it is given contains the word FAIL.
const STUB = (stage, failOn) => `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, ${JSON.stringify(stage)} + " " + JSON.stringify(args) + "\\n");
${failOn ? `const bad = args.filter((f) => readFileSync(f, "utf8").includes("FAIL"));
if (bad.length) { console.log("not ok - " + bad.join(", ") + " is broken"); process.exit(1); }
console.log("ok - " + args.length + " file(s)");` : ""}
`;

const CONFIG = {
  verify: {
    format: "node stubs/format.mjs",
    lint: { run: "node stubs/lint.mjs {files}", files: ["src/**/*.js"] },
    test: { run: "node stubs/test.mjs {files}", files: ["src/**/*.js"] },
  },
  stopGate: { enabled: true, maxAttempts: 2, timeoutSec: 30 },
};

function fixture() {
  const root = makeRepo(CONFIG, {
    "README.md": "# fixture\n",
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 2;\n",
    "src/c.js": "export const c = 3;\n",
    "stubs/format.mjs": STUB("format", false),
    "stubs/lint.mjs": STUB("lint", false),
    "stubs/test.mjs": STUB("test", true),
  });
  const log = join(mkdtempSync(join(tmpdir(), "harness-e2e-log-")), "stub.log");
  writeFileSync(log, "");
  return { root, log };
}

/** Stub invocations so far, as [stage, args] pairs. */
function calls(log) {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(" ");
      return [line.slice(0, i), JSON.parse(line.slice(i + 1))];
    });
}

/**
 * Fire one hook event the way Claude Code does: pick the hooks.json entry
 * whose matcher accepts the tool, run its command through the shell in the
 * project dir, and parse stdout.
 */
function fire(event, input, { root, log }) {
  const entry = HOOKS[event].find((e) => !e.matcher || new RegExp(`^(?:${e.matcher})$`).test(input.tool_name ?? ""));
  assert.ok(entry, `hooks.json routes ${event}${input.tool_name ? ` for ${input.tool_name}` : ""}`);
  const [hook] = entry.hooks;
  assert.equal(hook.type, "command");
  const payload = {
    session_id: "e2e-session",
    transcript_path: join(root, "..", "transcript.jsonl"),
    cwd: root,
    permission_mode: "default",
    hook_event_name: event,
    ...input,
  };
  const r = spawnSync(hook.command, {
    cwd: root,
    shell: true,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: (hook.timeout ?? 60) * 1000,
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
      CLAUDE_PROJECT_DIR: root,
      STUB_LOG: log,
      // `node` in the hook command must be the node running this test.
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
    },
  });
  assert.equal(r.status, 0, `${event} exited ${r.status}: ${r.stderr}`);
  return { out: JSON.parse(r.stdout), stderr: r.stderr };
}

const tool = (tool_name, tool_input, extra = {}) => ({ tool_name, tool_input, tool_use_id: "toolu_e2e", ...extra });
const stop = (ctx, stop_hook_active = false) => fire("Stop", { stop_hook_active }, ctx);

test("e2e: one session through SessionStart, guards, format-on-edit and the Stop gate", () => {
  const ctx = fixture();
  const { root, log } = ctx;
  writeFile(root, "docs/notes.md", "draft\n"); // dirty before the session starts

  // 1. SessionStart: branch, dirty files and verify commands as additionalContext.
  {
    const { out } = fire("SessionStart", { source: "startup" }, ctx);
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    const ctxText = out.hookSpecificOutput.additionalContext;
    const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD").trim();
    assert.ok(ctxText.split("\n").includes(`Branch: ${branch}`), ctxText);
    assert.match(ctxText, /^Dirty files \(1\): docs\/notes\.md$/m);
    assert.match(ctxText, /Left out until they change: 1 uncommitted file from before this session\.$/m);
    assert.match(ctxText, /^- format: node stubs\/format\.mjs$/m);
    assert.match(ctxText, /^- test: node stubs\/test\.mjs \{files\} \(only for src\/\*\*\/\*\.js\)$/m);
    assert.doesNotMatch(ctxText, /harness-init/, "a configured project is not told to run init");
  }

  // 2. PreToolUse: destructive Bash and a secret write are denied; a normal edit passes.
  {
    const { out } = fire("PreToolUse", tool("Bash", { command: "rm -rf /", description: "clean up" }), ctx);
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Blocked `rm -rf \/`/);
    assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ["hookEventName", "permissionDecision", "permissionDecisionReason"]);
  }
  {
    const { out } = fire("PreToolUse", tool("Write", { file_path: join(root, ".env"), content: "SECRET=1\n" }), ctx);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /protected path pattern "\.env"/);
  }
  const editA = { file_path: join(root, "src/a.js"), old_string: "export const a = 1;", new_string: "export const a = 'FAIL';" };
  assert.deepEqual(fire("PreToolUse", tool("Edit", editA), ctx).out, {}, "allow is an empty object");
  assert.deepEqual(calls(log), [], "PreToolUse runs no verify command");

  // 3. PostToolUse: Claude Code has applied the edit; the formatter runs on exactly that file.
  writeFile(root, "src/a.js", "export const a = 'FAIL';\n");
  {
    const { out } = fire("PostToolUse", tool("Edit", editA, { tool_response: { filePath: editA.file_path, success: true } }), ctx);
    assert.deepEqual(out, {}, "a passing formatter is silent");
    assert.deepEqual(calls(log), [["format", ["src/a.js"]]]);
  }

  // 4. Stop with a failing related test: block, naming the stage and command;
  //    lint and test got only the changed source file (not docs/notes.md, not b.js/c.js).
  {
    const { out } = stop(ctx);
    assert.deepEqual(Object.keys(out).sort(), ["decision", "reason"]);
    assert.equal(out.decision, "block");
    assert.match(out.reason, /^Verify gate: the test stage failed; it exited with code 1\.$/m);
    assert.match(out.reason, /^Command: node stubs\/test\.mjs src\/a\.js$/m);
    assert.match(out.reason, /not ok - src\/a\.js is broken/);
    assert.match(out.reason, /Attempt 1 of 2/);
    assert.deepEqual(calls(log).slice(1), [
      ["lint", ["src/a.js"]],
      ["test", ["src/a.js"]],
    ]);
  }

  // 5. The agent fixes the file; the continuation Stop passes and tells the
  //    user so (typecheck isn't configured, so it isn't listed). A second Stop
  //    with nothing new changed allows silently without running anything.
  writeFile(root, "src/a.js", "export const a = 10;\n");
  assert.deepEqual(stop(ctx, true).out, {
    systemMessage: "harness: lint ✓ (1 file) test ✓ (1 file) · left out 1 uncommitted file from before this session",
  });
  const ran = calls(log).length;
  assert.deepEqual(calls(log).slice(-2), [["lint", ["src/a.js"]], ["test", ["src/a.js"]]]);
  assert.deepEqual(stop(ctx).out, {});
  assert.equal(calls(log).length, ran, "unchanged tree since the last pass: no stub ran again");

  // 6. The session left a metrics log, and `stats` reports it. One file changed in
  //    the session (src/a.js), and lint and test got it, so coverage is 1/1;
  //    docs/notes.md was there before and is counted as left out. The first stop
  //    was blocked by the test stage, the second passed, so one failure was caught.
  const metrics = readFileSync(join(root, ".harness/state/metrics.jsonl"), "utf8");
  assert.ok(metrics.split("\n").filter(Boolean).every((l) => JSON.parse(l).v === 1), "every line is v1 JSON");
  for (const secret of ["rm -rf", "SECRET", "FAIL", "notes.md", "a.js", root]) assert.ok(!metrics.includes(secret), `no "${secret}" in the log`);
  const cli = (...args) => spawnSync(process.execPath, [join(PLUGIN_ROOT, "bin", "harness.mjs"), "stats", ...args], { cwd: root, encoding: "utf8" });
  const json = cli("--json");
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.scope, "last");
  assert.equal(report.sessions.length, 1);
  const [session] = report.sessions;
  assert.equal(session.session, "e2e-session");
  assert.deepEqual(session.coverage, { percent: 100, checked: 1, changed: 1, noChecksRan: false, excluded: 1 });
  assert.deepEqual(session.stages, [
    { name: "lint", state: "pass", filesChecked: 1 },
    { name: "typecheck", state: "not-configured", filesChecked: 0 },
    { name: "test", state: "pass", filesChecked: 1 },
  ]);
  assert.deepEqual(session.gate, { stops: 2, blocks: 1, final: "pass" });
  assert.deepEqual(session.caught, { total: 1, byStage: { test: 1 } });
  assert.deepEqual(session.formatOnEdit, { total: 1, ok: 1, failed: 0, skipped: 0, timeout: 0 });
  assert.deepEqual(session.guards, { bashDenies: 1, pathDenies: 1, bashRules: { "rm-rf-dangerous": 1 } });

  const text = cli();
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^verification coverage {3}100% {2}\(1\/1 changed files checked by ≥1 stage\)$/m);
  assert.match(text.stdout, /^left out {16}1 uncommitted file from before the session$/m);
  assert.match(text.stdout, /^stages {18}lint ✓ 1\/1 · typecheck not configured · test ✓ 1\/1$/m);
  assert.match(text.stdout, /^gate {20}2 stops · 1 block · final: pass after 1 block$/m);
  assert.match(text.stdout, /^caught {18}1 blocked stop followed by a pass \(test 1\)$/m);
  assert.match(text.stdout, /^guards {18}1 deny \(bash: rm-rf-dangerous\) · 1 path deny$/m);
});

test("e2e through runHook: the gate follows one session's changes into its commits", async () => {
  const { root, log } = fixture();
  const quiet = { log: () => {} };
  const hook = async (event, input = {}) => (await runHook(event, { cwd: root, session_id: "scoped", ...input }, quiet)).output;
  const previous = process.env.STUB_LOG;
  process.env.STUB_LOG = log;
  try {
    // Someone's unfinished, failing work is already there.
    writeFile(root, "src/b.js", "export const b = 'FAIL';\n");
    await hook("SessionStart", { source: "startup" });
    assert.deepEqual(await hook("Stop"), {
      systemMessage:
        "harness: no checks ran: nothing changed in this session. Left out 1 uncommitted file from before this session (/harness:verify checks them).",
    });
    assert.deepEqual(await hook("Stop"), {});
    assert.deepEqual(calls(log), []);

    // Broken work committed mid-turn: the tree shows only the old file, and the gate still blocks.
    writeFile(root, "src/a.js", "export const a = 'FAIL';\n");
    git(root, "add", "src/a.js");
    git(root, "commit", "-q", "-m", "wip");
    const blocked = await hook("Stop");
    assert.equal(blocked.decision, "block");
    assert.match(blocked.reason, /^Command: node stubs\/test\.mjs src\/a\.js$/m);
    assert.match(blocked.reason, /1 uncommitted file from before this session \(src\/b\.js\)/);

    // Compaction fires SessionStart again; the first snapshot stays.
    await hook("SessionStart", { source: "compact" });
    writeFile(root, "src/a.js", "export const a = 3;\n");
    git(root, "commit", "-q", "-m", "fix", "src/a.js");
    assert.deepEqual(await hook("Stop", { stop_hook_active: true }), {
      systemMessage: "harness: lint ✓ (1 file) test ✓ (1 file) · left out 1 uncommitted file from before this session",
    });
    assert.deepEqual(calls(log).at(-1), ["test", ["src/a.js"]]);
    assert.deepEqual(await hook("Stop"), {});
  } finally {
    if (previous === undefined) delete process.env.STUB_LOG;
    else process.env.STUB_LOG = previous;
  }
});

test("e2e: a pass is matched to the squash-merged commit's later revert", async () => {
  const { root, log } = fixture();
  const hook = async (event, input = {}) => (await runHook(event, { cwd: root, session_id: "escaping", ...input }, { log: () => {} })).output;
  const previous = process.env.STUB_LOG;
  process.env.STUB_LOG = log;
  try {
    git(root, "branch", "-M", "main");
    git(root, "checkout", "-q", "-b", "feat");
    await hook("SessionStart", { source: "startup" });
    writeFile(root, "src/a.js", "export const a = 'subtly wrong';\n");
    writeFile(root, "docs/notes.md", "no stage reads this\n");
    // The gate passes before the commit exists.
    assert.match((await hook("Stop")).systemMessage, /^harness: lint ✓ \(1 file\) test ✓ \(1 file\)/);
  } finally {
    if (previous === undefined) delete process.env.STUB_LOG;
    else process.env.STUB_LOG = previous;
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "feat: a");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--squash", "feat");
  git(root, "commit", "-q", "-m", "feat: a (#1)");
  git(root, "revert", "--no-edit", "HEAD");

  const stored = readFileSync(join(root, ".harness/state/passes.jsonl"), "utf8");
  for (const leak of ["a.js", "notes.md", "subtly", root]) assert.ok(!stored.includes(leak), `no "${leak}" in the pass records`);
  const cli = spawnSync(process.execPath, [join(PLUGIN_ROOT, "bin", "harness.mjs"), "stats", "--escapes", "--offline"], { cwd: root, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^escapes {17}1 linked \(revert 1\) · CI failures not checked · review findings not checked$/m);
  // Only the file a passing stage covered counts: docs/notes.md was never checked.
  assert.match(cli.stdout, /^ {2}partly {6}revert [0-9a-f]{7} of [0-9a-f]{7} · .* · 1\/2 files · session escaping \(.*, lint, test\)$/m);
});

test("e2e: with an unwritable metrics log every hook behaves exactly as before", () => {
  const run = (broken) => {
    const ctx = fixture();
    // A directory where the log file goes: every append fails.
    if (broken) mkdirSync(join(ctx.root, ".harness/state/metrics.jsonl"), { recursive: true });
    const secret = tool("Write", { file_path: join(ctx.root, ".env"), content: "SECRET=1\n" });
    const results = [
      fire("SessionStart", { source: "startup" }, ctx).out.hookSpecificOutput.additionalContext,
      fire("PreToolUse", tool("Bash", { command: "rm -rf /" }), ctx).out,
      fire("PreToolUse", secret, ctx).out,
    ];
    writeFile(ctx.root, "src/a.js", "export const a = 'FAIL';\n");
    const edit = tool("Edit", { file_path: join(ctx.root, "src/a.js"), old_string: "x", new_string: "y" });
    results.push(fire("PostToolUse", edit, ctx).out, stop(ctx).out.decision);
    // Each fixture has its own temp directory: mask it.
    return JSON.parse(JSON.stringify(results).replaceAll(ctx.root, "<root>"));
  };
  assert.deepEqual(run(true), run(false));
});

test("e2e: the Stop gate gives up after maxAttempts, then a new turn gets a fresh budget", () => {
  const ctx = fixture();
  writeFile(ctx.root, "src/b.js", "export const b = 'FAIL';\n");

  const first = stop(ctx);
  assert.equal(first.out.decision, "block");
  assert.match(first.out.reason, /Attempt 1 of 2/);
  const second = stop(ctx, true);
  assert.equal(second.out.decision, "block");
  assert.match(second.out.reason, /Attempt 2 of 2/);

  const third = stop(ctx, true);
  assert.deepEqual(
    third.out,
    { systemMessage: "harness: gave up after 2 blocked stops (stopGate.maxAttempts); allowed this stop with checks still failing." },
    "gives up: allow, and the user is told",
  );
  assert.match(third.stderr, /gave up after 2 attempts/);
  assert.equal(calls(ctx.log).filter(([s]) => s === "test").length, 2, "giving up runs nothing");

  const nextTurn = stop(ctx);
  assert.equal(nextTurn.out.decision, "block");
  assert.match(nextTurn.out.reason, /Attempt 1 of 2/);
  assert.deepEqual(calls(ctx.log).at(-1), ["test", ["src/b.js"]]);
});

test("e2e: stop_hook_active with an unreadable attempt counter allows instead of looping", () => {
  const ctx = fixture();
  writeFile(ctx.root, "src/c.js", "export const c = 'FAIL';\n");
  writeFile(ctx.root, ".harness/state/verify-gate.json", "{ not json");

  const continuation = stop(ctx, true);
  assert.deepEqual(Object.keys(continuation.out), ["systemMessage"], "allows, telling only the user");
  assert.match(continuation.out.systemMessage, /^harness: checks not run: the attempt counter .* is unreadable/);
  assert.match(continuation.stderr, /attempt counter is unreadable and this is a continuation/);
  assert.deepEqual(calls(ctx.log), [], "nothing ran");

  // A fresh (non-continuation) Stop still checks, and rewrites the state.
  const fresh = stop(ctx);
  assert.equal(fresh.out.decision, "block");
  assert.deepEqual(calls(ctx.log), [["lint", ["src/c.js"]], ["test", ["src/c.js"]]]);
  assert.equal(JSON.parse(readFileSync(join(ctx.root, ".harness/state/verify-gate.json"), "utf8")).attempts["e2e-session"], 1);
});

test("e2e: a project without .harness/config.json gets guards and an init hint, and the gate stays out of the way", () => {
  const root = makeRepo(undefined, { "src/a.js": "x\n" });
  const ctx = { root, log: join(mkdtempSync(join(tmpdir(), "harness-e2e-log-")), "unused.log") };
  const start = fire("SessionStart", { source: "startup" }, ctx).out.hookSpecificOutput.additionalContext;
  assert.match(start, /No \.harness\/config\.json yet: run \/harness:harness-init/);
  assert.equal(
    fire("PreToolUse", tool("Edit", { file_path: join(root, ".git/config"), old_string: "a", new_string: "b" }), ctx).out
      .hookSpecificOutput.permissionDecision,
    "deny",
  );
  writeFile(root, "src/a.js", "y\n");
  assert.deepEqual(fire("PostToolUse", tool("Write", { file_path: join(root, "src/a.js"), content: "y\n" }), ctx).out, {});
  assert.deepEqual(stop(ctx).out, {});
});
