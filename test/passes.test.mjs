import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_BYTES, contentKey, contentKeys, readPasses, recordPass } from "../lib/passes.mjs";
import { git, makeProject, makeRepo, writeFile } from "./helpers.mjs";

const FILE = (root) => join(root, ".harness", "state", "passes.jsonl");
const quiet = { log: () => {} };
const repo = () => makeRepo(undefined, { "src/a.ts": "a\n", "src/b.ts": "b\n" });
const record = (root, paths, extra = {}, options = quiet) =>
  recordPass(root, { session: "s1", before: contentKeys(root, paths, quiet), checked: paths, stages: ["lint", "test"], ...extra }, options);
const committed = (root, path) => git(root, "rev-parse", `HEAD:${path}`).trim();

test("a record holds hashes, stage names, the time and the session, and no path", () => {
  const root = repo();
  const now = new Date("2026-11-25T10:00:00Z");
  assert.equal(record(root, ["src/a.ts", "src/b.ts"], {}, { ...quiet, now }), true);
  assert.deepEqual(readPasses(root), [
    {
      v: 1,
      ts: "2026-11-25T10:00:00.000Z",
      session: "s1",
      stages: ["lint", "test"],
      files: [contentKey("src/a.ts", committed(root, "src/a.ts")), contentKey("src/b.ts", committed(root, "src/b.ts"))],
    },
  ]);
  const raw = readFileSync(FILE(root), "utf8");
  for (const leak of ["src", "a.ts", root, committed(root, "src/a.ts")]) assert.ok(!raw.includes(leak), leak);
  assert.equal(readFileSync(join(root, ".harness/state/.gitignore"), "utf8"), "*\n");
});

test("the key depends on the path and the content, and matches the blob git commits (attributes applied)", () => {
  const root = makeRepo(undefined, { ".gitattributes": "*.txt text eol=lf\n", "app/x.txt": "one\n" });
  writeFile(root, "app/x.txt", "two\r\n");
  writeFile(root, "app/copy.txt", "two\r\n");
  const keys = contentKeys(join(root, "app"), ["x.txt", "copy.txt"], quiet);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "two");
  const blob = committed(root, "app/x.txt");
  assert.equal(keys.get("x.txt"), contentKey("x.txt", blob), "relative to the project root, as stored in the commit");
  assert.notEqual(keys.get("copy.txt"), keys.get("x.txt"), "same content, other path");
});

test("what is not recorded", () => {
  const cases = [
    { name: "a file rewritten after the checks started", change: (root) => writeFile(root, "src/b.ts", "rewritten\n"), kept: ["src/a.ts"] },
    { name: "a file deleted during the run", change: (root) => rmSync(join(root, "src/b.ts")), kept: ["src/a.ts"] },
    { name: "a covered path that wasn't hashed before the run", change: () => {}, before: ["src/a.ts"], kept: ["src/a.ts"] },
  ];
  for (const { name, change, before = ["src/a.ts", "src/b.ts"], kept } of cases) {
    const root = repo();
    const keys = contentKeys(root, before, quiet);
    change(root);
    recordPass(root, { session: "s1", before: keys, checked: ["src/a.ts", "src/b.ts"], stages: ["test"] }, quiet);
    assert.deepEqual(readPasses(root)[0].files, kept.map((p) => keys.get(p)), name);
  }
});

test("symlinks, directories and missing files have no key; an odd name does", () => {
  const root = repo();
  symlinkSync("a.ts", join(root, "src/link.ts"));
  writeFile(root, "src/-x y'.ts", "odd\n");
  const keys = contentKeys(root, ["src", "src/link.ts", "src/gone.ts", "src/-x y'.ts", "src/a.ts"], quiet);
  assert.deepEqual([...keys.keys()].sort(), ["src/-x y'.ts", "src/a.ts"]);
});

test("a long file list is hashed in batches", () => {
  const root = repo();
  const paths = Array.from({ length: 400 }, (_, i) => `gen/${"n".repeat(200)}-${i}.ts`);
  for (const p of paths) writeFile(root, p, `${p}\n`);
  assert.equal(contentKeys(root, paths, quiet).size, 400);
});

test("nothing is written when no file qualifies", () => {
  const root = repo();
  assert.equal(record(root, []), false);
  assert.equal(recordPass(root, { session: "s", before: new Map(), checked: ["src/a.ts"], stages: ["test"] }, quiet), false);
  assert.deepEqual(readPasses(root), []);
});

test("fail open: an unwritable state dir returns false and logs one line", () => {
  const root = repo();
  mkdirSync(join(root, ".harness"));
  writeFileSync(join(root, ".harness/state"), "not a directory");
  const logs = [];
  assert.equal(record(root, ["src/a.ts"], {}, { log: (m) => logs.push(m) }), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^passes: could not record/);
  assert.deepEqual([...contentKeys(makeProject(), ["x"], quiet)], [], "no files, no error");
});

test("readPasses skips damaged lines and rebuilds a hand-edited record", () => {
  const root = repo();
  record(root, ["src/a.ts"]);
  const bad = [
    "{ not json",
    "null",
    JSON.stringify({ v: 2, ts: "2026-11-25T00:00:00Z", files: [], stages: [] }),
    JSON.stringify({ v: 1, ts: "never", files: [], stages: [] }),
    JSON.stringify({ v: 1, ts: "2026-11-25T00:00:00Z", files: "x", stages: [] }),
    JSON.stringify({ v: 1, ts: "2026-11-25T00:00:00Z", session: "\u001b[2J", stages: ["lint", "\u001b]0;x\u0007"], files: ["../../etc/passwd", "a".repeat(32), 7] }),
  ];
  appendFileSync(FILE(root), `${bad.join("\n")}\n`);
  const [good, edited, ...rest] = readPasses(root);
  assert.deepEqual(rest, []);
  assert.equal(good.session, "s1");
  assert.deepEqual([edited.session, edited.stages, edited.files], [null, ["lint"], ["a".repeat(32)]]);
});

test("readPasses: no file is no records, another error throws", () => {
  const root = repo();
  assert.deepEqual(readPasses(root), []);
  mkdirSync(FILE(root), { recursive: true });
  assert.throws(() => readPasses(root), { code: "EISDIR" });
});

test("over the size limit the newest half is kept", () => {
  const root = repo();
  mkdirSync(join(root, ".harness/state"), { recursive: true });
  const line = (n) => `${JSON.stringify({ v: 1, ts: "2026-11-20T00:00:00.000Z", session: `old-${n}`, stages: ["test"], files: ["b".repeat(32)] })}\n`;
  let text = "";
  let total = 0;
  while (text.length <= MAX_BYTES) text += line(total++);
  writeFileSync(FILE(root), text);
  record(root, ["src/a.ts"]);
  const records = readPasses(root);
  assert.equal(records.at(-1).session, "s1");
  assert.equal(records[0].session, `old-${Math.floor(total / 2)}`);
  assert.ok(statSync(FILE(root)).size < MAX_BYTES);
});

test("a file git can't read costs only itself, and is logged", { skip: process.getuid?.() === 0 && "root reads anything" }, () => {
  const root = repo();
  const paths = Array.from({ length: 50 }, (_, i) => `s/f${i}.ts`);
  for (const p of paths) writeFile(root, p, `${p}\n`);
  chmodSync(join(root, "s/f7.ts"), 0);
  const logs = [];
  const keys = contentKeys(root, paths, { log: (m) => logs.push(m) });
  assert.deepEqual(paths.filter((p) => !keys.has(p)), ["s/f7.ts"]);
  assert.deepEqual(logs, ["passes: 1 changed file(s) couldn't be hashed, so they can't be matched later"]);
});

test("nothing is hashed past the deadline", () => {
  const root = repo();
  const before = contentKeys(root, ["src/a.ts"], quiet);
  const logs = [];
  const log = (m) => logs.push(m);
  const past = Date.now() - 1;
  assert.equal(contentKeys(root, ["src/a.ts", "src/b.ts"], { log, deadline: past }).size, 0);
  assert.equal(recordPass(root, { session: "s1", before, checked: ["src/a.ts"], stages: ["test"] }, { log, deadline: past }), false);
  assert.deepEqual(readPasses(root), []);
  assert.match(logs[0], /^passes: 2 changed file\(s\) couldn't be hashed/);
  assert.equal(contentKeys(root, ["src/a.ts"], { log, deadline: Date.now() + 60_000 }).size, 1);
});

test("readPasses reports each line it skips", () => {
  const root = repo();
  record(root, ["src/a.ts"]);
  appendFileSync(FILE(root), `{ half\n\n${JSON.stringify({ v: 2 })}\n`);
  let skipped = 0;
  assert.equal(readPasses(root, { onSkip: () => skipped++ }).length, 1);
  assert.equal(skipped, 2);
});
