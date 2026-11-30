import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../lib/config.mjs";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_COMMAND_BYTES, buildCommand, pathArg, planBatches, planStage, runStage, shellQuote, stageFiles } from "../lib/verify.mjs";
import { makeProject, writeFile } from "./helpers.mjs";

const cmd = (run) => (run === undefined ? undefined : { run });

// Prints its arguments as JSON, so tests see exactly what the shell passed.
const ARGV_SCRIPT = "console.log(JSON.stringify(process.argv.slice(2)))";
const project = (verify) => {
  const root = makeProject({ verify });
  writeFile(root, "argv.cjs", ARGV_SCRIPT);
  return loadConfig(root);
};

test("buildCommand: placeholder, appending and skipping", () => {
  const cases = [
    // [name, command, files, expected]
    ["test", "vitest related --run {files}", ["a.ts", "b/c.ts"], "vitest related --run a.ts b/c.ts"],
    ["lint", "eslint {files} --max-warnings 0", ["a.ts"], "eslint a.ts --max-warnings 0"],
    ["lint", "x {files} && y {files}", ["a"], "x a && y a"],
    ["test", "go test ./...", ["a.go"], "go test ./..."],
    ["typecheck", "tsc --noEmit", [], "tsc --noEmit"],
    ["test", "vitest related --run {files}", [], null],
    ["format", "prettier -w", ["src/a.ts"], "prettier -w src/a.ts"],
    ["format", "prettier -w {files} --log-level warn", ["a.ts"], "prettier -w a.ts --log-level warn"],
    ["format", "prettier -w", [], null],
    ["test", "", ["a"], null],
    ["test", undefined, ["a"], null],
  ];
  for (const [name, command, files, expected] of cases) {
    assert.equal(buildCommand(name, cmd(command), files), expected, `${name}: ${command} ${JSON.stringify(files)}`);
  }
});

test("buildCommand: file filters and {dirs}", () => {
  const TS = ["**/*.ts", "**/*.tsx"];
  const cases = [
    // [name, entry, files, expected]
    ["lint", { run: "eslint {files}", files: TS }, ["README.md", "src/a.ts", "b.tsx", "x.json"], "eslint src/a.ts b.tsx"],
    ["lint", { run: "eslint {files}", files: TS }, ["README.md", "package.json"], null],
    ["test", { run: "pytest {files}", files: ["**/test_*.py", "**/*_test.py"] }, ["app/x.py", "tests/test_x.py", "y_test.py"], "pytest tests/test_x.py y_test.py"],
    ["test", { run: "go test {dirs}", files: ["**/*.go"] }, ["main.go", "pkg/a/a.go", "pkg/a/b.go", "pkg/b/c.go", "go.mod"], "go test . ./pkg/a ./pkg/b"],
    ["test", { run: "go test {dirs}" }, ["-x/a.go"], "go test ./-x"],
    ["test", { run: "go test {dirs}" }, ["my dir/a.go"], "go test './my dir'"],
    ["test", { run: "go vet {dirs} && echo {files}", files: ["**/*.go"] }, ["a/x.go"], "go vet ./a && echo a/x.go"],
    ["test", { run: "go test {dirs}", files: ["**/*.go"] }, ["README.md"], null],
    ["test", { run: "go test {dirs}" }, [], null],
    // A file name holding a placeholder is not substituted a second time.
    ["lint", { run: "x {files} {dirs}" }, ["a{dirs}.ts"], "x 'a{dirs}.ts' ."],
    ["format", { run: "gofmt -w", files: ["**/*.go"] }, ["a.go", "b.md"], "gofmt -w a.go"],
    ["format", { run: "gofmt -w", files: ["**/*.go"] }, ["b.md"], null],
    // A whole-project command with a filter runs only when a matching file changed.
    ["typecheck", { run: "tsc --noEmit", files: TS }, ["a.ts"], "tsc --noEmit"],
    ["typecheck", { run: "tsc --noEmit", files: TS }, ["README.md"], null],
    ["typecheck", { run: "tsc --noEmit" }, [], "tsc --noEmit"],
  ];
  for (const [name, entry, files, expected] of cases) {
    assert.equal(buildCommand(name, entry, files), expected, `${name}: ${JSON.stringify(entry)} ${JSON.stringify(files)}`);
  }
});

test("stageFiles drops deleted and .harness/ files", () => {
  const changed = [
    { path: ".harness/config.json", deleted: false },
    { path: "a.ts", deleted: false },
    { path: "gone.ts", deleted: true },
    { path: "src/b.ts", deleted: false },
  ];
  assert.deepEqual(stageFiles(changed), ["a.ts", "src/b.ts"]);
});

test("shellQuote leaves plain paths alone and quotes the rest", () => {
  const cases = [
    ["src/a.ts", "src/a.ts"],
    ["my file.ts", "'my file.ts'"],
    ["it's.ts", "'it'\\''s.ts'"],
    ["$HOME.ts", "'$HOME.ts'"],
    ['a"b.ts', `'a"b.ts'`],
    ["a;rm -rf x", "'a;rm -rf x'"],
    ["`id`.ts", "'`id`.ts'"],
  ];
  for (const [input, expected] of cases) assert.equal(shellQuote(input), expected, input);
});

test("pathArg keeps a leading '-' from reading as an option, combined with quoting", () => {
  const cases = [
    ["-rf", "./-rf"],
    ["--x=1", "./--x=1"],
    ["--config=evil.js", "./--config=evil.js"],
    ["-", "./-"],
    ["-my file.ts", "'./-my file.ts'"],
    ["-it's.ts", "'./-it'\\''s.ts'"],
    ["--$(id).ts", "'./--$(id).ts'"],
    ["src/-rf", "src/-rf"],
    ["a-b.ts", "a-b.ts"],
    ["my file.ts", "'my file.ts'"],
  ];
  for (const [input, expected] of cases) assert.equal(pathArg(input), expected, input);
  assert.equal(buildCommand("lint", cmd("eslint {files}"), ["-rf", "--config=evil.js"]), "eslint ./-rf ./--config=evil.js");
  assert.equal(buildCommand("format", cmd("prettier -w"), ["--write=x"]), "prettier -w ./--write=x");
});

test("runStage passes awkward file names to the command intact", async () => {
  const config = project({ test: "node argv.cjs {files}", format: "node argv.cjs" });
  const files = ["plain.ts", "with space.ts", "it's.ts", 'dq"uote.ts', "$HOME.ts", "`id`.ts", "a;b.ts", "-rf", "--x=1", "-a b's"];
  const expected = files.map((f) => (f.startsWith("-") ? `./${f}` : f));
  for (const stage of ["test", "format"]) {
    const r = await runStage(stage, config, files);
    assert.equal(r.ok, true, r.output);
    assert.equal(r.skipped, false);
    assert.deepEqual(JSON.parse(r.output), expected, stage);
  }
});

test("runStage skips unconfigured stages and {files} with no files", async () => {
  const config = project({ test: "node argv.cjs {files}", typecheck: "node argv.cjs" });
  assert.deepEqual(await runStage("lint", config, ["a"]), { ok: true, skipped: true, output: "" });
  assert.deepEqual(await runStage("test", config, []), { ok: true, skipped: true, output: "" });
  const r = await runStage("typecheck", config, []);
  assert.equal(r.skipped, false, "no {files}: runs as written");
  assert.deepEqual(JSON.parse(r.output), []);
});

test("runStage reports how many files the command was given, and none for whole-project commands", async () => {
  const config = project({
    lint: { run: "node argv.cjs {files}", files: ["**/*.ts"] },
    test: { run: "node argv.cjs {dirs}", files: ["**/*.ts"] },
    typecheck: { run: "node argv.cjs", files: ["**/*.ts"] },
    format: "node argv.cjs",
  });
  const files = ["a.ts", "src/b.ts", "README.md", "docs/x.md"];
  const counts = {};
  for (const stage of ["lint", "test", "typecheck", "format"]) {
    const r = await runStage(stage, config, files);
    counts[stage] = "fileCount" in r ? r.fileCount : "absent";
  }
  assert.deepEqual(counts, { lint: 2, test: 2, typecheck: "absent", format: 4 });
  const skipped = await runStage("lint", config, ["README.md"]);
  assert.equal("fileCount" in skipped, false, "a skipped stage has no count");
  assert.deepEqual(planStage("lint", config.verify.lint, files), {
    command: "node argv.cjs a.ts src/b.ts",
    fileCount: 2,
    checked: ["a.ts", "src/b.ts"],
  });
  // No placeholder: no fileCount (nothing is passed), but the filter still says what it covers.
  assert.deepEqual(planStage("typecheck", config.verify.typecheck, files), { command: "node argv.cjs", checked: ["a.ts", "src/b.ts"] });
  assert.equal(planStage("typecheck", config.verify.typecheck, ["README.md"]), null);
});

test("runStage reports checkedCount: the distinct changed files a stage covered, with or without paths", async () => {
  const files = ["a.ts", "src/b.ts", "README.md", "docs/x.md"];
  const cases = [
    ["{files} with a filter", { run: "node argv.cjs {files}", files: ["**/*.ts"] }, 2],
    ["a whole-project command with a filter covers only the matching files", { run: "node argv.cjs", files: ["**/*.ts"] }, 2],
    ["a whole-project command with no filter covers every changed file", "node argv.cjs", 4],
    ["entries that overlap count each file once", [{ run: "node argv.cjs", files: ["**/*.ts"] }, { run: "node argv.cjs {files}", files: ["src/**"] }], 2],
    ["entries that don't overlap add up", [{ run: "node argv.cjs {files}", files: ["**/*.ts"] }, { run: "node argv.cjs {files}", files: ["**/*.md"] }], 4],
  ];
  for (const [name, lint, expected] of cases) {
    const r = await runStage("lint", project({ lint }), files);
    assert.equal(r.checkedCount, expected, name);
    assert.equal(new Set(r.checkedPaths).size, expected, `${name}: the same files as paths`);
  }
  const failing = await runStage("lint", project({ lint: [{ run: "node argv.cjs {files}", files: ["**/*.ts"] }, { run: "node -e \"process.exit(1)\"", files: ["**/*.md"] }] }), files);
  assert.equal(failing.ok, false);
  assert.equal(failing.checkedCount, 4, "a failing entry covered its files too");
  assert.equal("checkedCount" in (await runStage("lint", project({ lint: "node argv.cjs {files}" }), [])), false, "a skipped stage has none");
});

test("runStage reports non-zero exits with combined output", async () => {
  const config = project({ lint: `node -e "console.log('out'); console.error('err'); process.exit(3)"` });
  const r = await runStage("lint", config, []);
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 3);
  assert.equal(r.timedOut, undefined);
  assert.match(r.output, /out/);
  assert.match(r.output, /err/);
  assert.equal(r.command, config.verify.lint.run);
});

test("runStage runs in the project root with CI=1", async () => {
  const config = project({ test: `node -e "console.log(process.cwd() + '|' + process.env.CI)"` });
  const r = await runStage("test", config, []);
  const [cwd, ci] = r.output.trim().split("|");
  assert.equal(ci, "1");
  assert.ok(cwd.endsWith(config.root.split("/").pop()), cwd);
});

test("runStage kills a command that runs past the timeout", async () => {
  const config = project({ test: `node -e "setTimeout(() => {}, 20000)"` });
  const started = Date.now();
  const r = await runStage("test", config, [], { timeoutMs: 200 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 5000, "returned promptly");
});

test("runStage keeps only the tail of very long output", async () => {
  const config = project({ test: `node -e "process.stdout.write('x'.repeat(200000) + 'END'); process.exitCode = 1"` });
  const r = await runStage("test", config, []);
  assert.ok(r.output.length <= 64 * 1024);
  assert.ok(r.output.endsWith("END"));
});

test("runStage defaults to formatTimeoutSec for format and stopGate.timeoutSec otherwise", async () => {
  const root = makeProject({
    verify: { format: `node -e "setTimeout(() => {}, 20000)"`, test: `node -e "setTimeout(() => {}, 20000)"` },
    formatTimeoutSec: 1,
    stopGate: { timeoutSec: 1 },
  });
  const config = loadConfig(root);
  const [format, testStage] = await Promise.all([runStage("format", config, ["a.ts"]), runStage("test", config, [])]);
  assert.equal(format.timedOut, true);
  assert.equal(testStage.timedOut, true);
});

test("killing the hook process with SIGTERM also kills the running stage's process group", async () => {
  const root = makeProject();
  // The stage records its shell's pid and a background grandchild's pid, then waits.
  const stage = "sleep 30 & echo $! > grandchild.pid; echo $$ > stage.pid; wait";
  const config = { root, verify: { test: { run: stage } }, stopGate: { timeoutSec: 60 }, formatTimeoutSec: 30 };
  const verifyUrl = new URL("../lib/verify.mjs", import.meta.url).href;
  const script = `const { runStage } = await import(${JSON.stringify(verifyUrl)}); await runStage("test", ${JSON.stringify(config)}, []);`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
  const exited = new Promise((resolve) => parent.on("exit", (code, signal) => resolve(signal)));

  const pidFiles = ["stage.pid", "grandchild.pid"].map((f) => join(root, f));
  await waitFor(() => pidFiles.every((f) => existsSync(f) && readFileSync(f, "utf8").trim()), 20_000);
  const pids = pidFiles.map((f) => Number(readFileSync(f, "utf8").trim()));
  assert.ok(pids.every(alive), "stage running before the kill");

  parent.kill("SIGTERM");
  assert.equal(await exited, "SIGTERM", "the parent still dies of the signal");
  const survivors = () => pids.filter(alive).map((pid) => `${pid} (state ${processState(pid) ?? "unknown"})`);
  await waitFor(() => !pids.some(alive), 20_000, () => `no stage process is left behind: ${survivors().join(", ")}`);
});

/** A killed process nobody has reaped yet (a zombie) still takes signal 0, so Linux's state is read too. */
function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !["Z", "X"].includes(processState(pid));
}

/** The state letter in /proc/<pid>/stat, which follows the name in brackets; undefined where there is no /proc. */
function processState(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2];
  } catch {
    return undefined;
  }
}

async function waitFor(check, ms = 5000, why = () => "") {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting ${why()}`.trim());
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("planBatches: a long file list is split into commands that fit, with every file in exactly one", () => {
  const files = ["a/1.ts", "a/2.ts", "b/3.ts", "b/it's 4.ts", "c/-5.ts", "é/6.ts", "7.ts"];
  const cases = [
    ["{files}", { run: "x {files}" }, 20],
    ["{files} twice", { run: "x {files} && y {files}" }, 40],
    ["{files} and {dirs}", { run: "x {dirs} -- {files}" }, 30],
    ["{dirs} alone", { run: "x {dirs}" }, 8],
    ["a filter", { run: "x {files}", files: ["a/**", "b/**"] }, 20],
    ["a cwd", { run: "x {files}", cwd: "a" }, 8],
  ];
  for (const [name, entry, max] of cases) {
    const whole = planStage("test", entry, files);
    const plans = planBatches("test", entry, files, max);
    assert.ok(plans.length > 1, name);
    assert.deepEqual(plans.flatMap((p) => p.checked).sort(), [...whole.checked].sort(), name);
    assert.equal(plans.reduce((n, p) => n + p.fileCount, 0), whole.fileCount, name);
    for (const p of plans) {
      assert.ok(Buffer.byteLength(p.command) <= max || p.fileCount === 1 || name === "{dirs} alone", `${name}: ${p.command}`);
      assert.equal(p.cwd, entry.cwd, name);
    }
  }
  const dirs = planBatches("test", { run: "x {dirs}" }, files, 8).flatMap((p) => p.command.split(" ").slice(1));
  assert.equal(new Set(dirs).size, dirs.length, "no directory is passed twice");
  assert.deepEqual(planBatches("format", { run: "fmt" }, ["aa.ts", "bb.ts"], 10).map((p) => p.command), ["fmt aa.ts", "fmt bb.ts"]);
  assert.deepEqual(planBatches("test", { run: "x {files}" }, ["a-name-longer-than-the-limit.ts"], 5).length, 1);
  assert.deepEqual(planBatches("test", { run: "x {files}" }, [], 5), []);
  assert.equal(planBatches("typecheck", { run: "tsc" }, files, 1).length, 1, "a whole-project command is never split");
});

/** `n` paths of about 60 bytes: 5,000 of them are far over one argument's limit on Linux, 30,000 on macOS. */
const many = (n) => Array.from({ length: n }, (_, i) => `packages/web-application/src/components/Component${i}.test.tsx`);

/** A stage command that appends its arguments to `seen.log`, and fails on one named `fail`. */
function logging(extra = {}) {
  const config = project({ test: "node log.cjs {files}", ...extra });
  writeFile(
    config.root,
    "log.cjs",
    `const args = process.argv.slice(2); require("fs").appendFileSync("seen.log", args.join("\\n") + "\\n--\\n");
     if (args.includes("fail")) process.exit(1);`,
  );
  const runs = () => readFileSync(join(config.root, "seen.log"), "utf8").split("--\n").slice(0, -1).map((r) => r.split("\n").slice(0, -1));
  return { config, runs };
}

test("runStage checks every file of a list too long for one command", async () => {
  for (const n of [5_000, 30_000]) {
    const { config, runs } = logging();
    const files = many(n);
    const r = await runStage("test", config, files);
    assert.deepEqual([r.ok, r.fileCount, r.checkedCount, r.notRun], [true, n, n, undefined], r.output);
    assert.ok(runs().length > 1);
    assert.deepEqual(runs().flat(), files);
    for (const command of r.commands) assert.ok(Buffer.byteLength(command) <= MAX_COMMAND_BYTES);
    assert.equal(r.commands.length, runs().length);
  }
});

test("runStage stops at the first failing batch and reports it", async () => {
  const { config, runs } = logging();
  const r = await runStage("test", config, ["a", "fail", "b"], { maxCommandBytes: 1 });
  assert.deepEqual([r.ok, r.exitCode, r.notRun, r.command], [false, 1, undefined, "node log.cjs fail"]);
  assert.deepEqual(runs(), [["a"], ["fail"]]);
});

// Longer than any system passes to a process.
const UNSTARTABLE = `true # ${"x".repeat(2_000_000)}`;

test("runStage marks a command that can't be started as not run, still running the others", async () => {
  const cases = [
    { name: "too long", test: UNSTARTABLE, why: /could not start: .*E2BIG/, runs: 0 },
    { name: "a cwd that isn't there", test: { run: "true", cwd: "gone" }, why: /could not start: .*ENOENT/, runs: 0 },
    { name: "a later entry still runs", test: [UNSTARTABLE, "node log.cjs {files}"], why: /E2BIG/, runs: 1 },
  ];
  for (const { name, test: stage, why, runs: expected } of cases) {
    const { config, runs } = logging({ test: stage });
    const r = await runStage("test", config, ["gone/a.ts"]);
    assert.deepEqual([r.ok, r.skipped, r.exitCode], [false, false, null], name);
    assert.match(r.notRun, why, name);
    if (expected) assert.equal(runs().length, expected, name);
  }
  const { config } = logging({ test: [UNSTARTABLE, "exit 3"] });
  const failed = await runStage("test", config, ["a"]);
  assert.deepEqual([failed.exitCode, failed.notRun], [3, undefined], "a real failure is the result");
});

test("runStage: running out of time is 'not run' only for a list split over several runs", async () => {
  const slow = `node -e "setTimeout(() => {}, 20000)" -- {files}`;
  const split = await runStage("test", project({ test: slow }), ["a", "b"], { timeoutMs: 200, maxCommandBytes: 1 });
  assert.deepEqual([split.ok, split.timedOut], [false, true]);
  assert.match(split.notRun, /ran out of time \(0\.2s\) on a file list split over several runs/);
  const single = await runStage("test", project({ test: slow }), ["a", "b"], { timeoutMs: 200 });
  assert.deepEqual([single.timedOut, single.notRun], [true, undefined]);
});

test("runStage: with several entries, the one that timed out decides between a failure and 'not run'", async () => {
  const hang = `node -e "setTimeout(() => {}, 20000)"`;
  const slow = `node -e "setTimeout(() => {}, 400)" -- {files}`;
  const cases = [
    { name: "a hang after a split entry that was quick", entries: ["true {files}", hang], limit: 4000, notRun: false },
    { name: "a hang before the split entry", entries: [hang, "true {files}"], limit: 1000, notRun: false },
    { name: "a split entry that hangs after a whole-project one", entries: ["true", `${hang} -- {files}`], limit: 1000, notRun: true },
    { name: "split entries that used most of the limit", entries: [slow, hang], limit: 1400, notRun: true },
  ];
  for (const { name, entries, limit, notRun } of cases) {
    // One byte per command: every list of two files is split.
    const r = await runStage("test", project({ test: entries }), ["a", "b"], { timeoutMs: limit, maxCommandBytes: 1 });
    assert.deepEqual([r.ok, r.timedOut, r.notRun !== undefined], [false, true, notRun], name);
  }
});

test("runStage: the batches share the stage's one time limit", async () => {
  const config = project({ test: `node -e "setTimeout(() => {}, 150)" -- {files}` });
  const started = Date.now();
  const r = await runStage("test", config, many(50), { timeoutMs: 600, maxCommandBytes: 1 });
  assert.match(r.notRun, /ran out of time/);
  assert.ok(r.checkedCount < 50);
  assert.ok(Date.now() - started < 5000);
});
