// harness-init's typecheck for tsconfig.json: solution-style configs, and the
// commands that must write nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, validateConfig } from "../lib/config.mjs";
import { detectProject } from "../lib/detect.mjs";
import { parseJsonc } from "../lib/tsconfig.mjs";
import { runStage } from "../lib/verify.mjs";
import { writeFile } from "./helpers.mjs";

/** A fixture project in a temp dir: `files` maps paths to contents (objects become JSON). */
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "harness-tsc-"));
  for (const [path, content] of Object.entries(files)) {
    writeFile(root, path, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const entries = (stage) => (stage === undefined ? [] : Array.isArray(stage) ? stage : [stage]);
/** The typecheck as `[[cwd, run], …]`. */
const typecheck = (d) => entries(d.verify.typecheck).map((e) => [e.cwd ?? ".", typeof e === "string" ? e : e.run]);
const hasNote = (d, re) => assert.ok(d.notes.some((n) => re.test(n)), `a note matches ${re}: ${JSON.stringify(d.notes)}`);
const noNote = (d, re) => assert.ok(!d.notes.some((n) => re.test(n)), `no note matches ${re}: ${JSON.stringify(d.notes)}`);

const TSC = "npx --no -- tsc --noEmit";
const SAFE = "npx --no -- tsc --noEmit --composite false --incremental false";
/** The command checking each project: a bare path, or `+path` for a composite one. */
const chain = (...projects) => projects.map((p) => `${SAFE}${p.startsWith("+") ? " --declaration true" : ""} -p ${p.replace(/^\+/, "")}`).join(" && ");

const solution = (...paths) => ({ files: [], references: paths.map((path) => ({ path })) });
const leaf = (compilerOptions = {}) => ({ compilerOptions, include: ["src"] });
const app = (files) => ({ "package.json": {}, ...files });

// [name, files, the typecheck run (undefined: none), notes that must appear, notes that must not]
const SINGLE = [
  [
    "a Vite-style solution, with comments and trailing commas",
    {
      "tsconfig.json": '{\n  // only references\n  "files": [],\n  "references": [\n    { "path": "./tsconfig.app.json" }, /* node */ { "path": "./tsconfig.node.json" },\n  ],\n}\n',
      "tsconfig.app.json": leaf({ noEmit: true }),
      "tsconfig.node.json": leaf({ composite: true }),
    },
    chain("tsconfig.app.json", "+tsconfig.node.json"),
    [/solution-style.*checks nothing, and `tsc -b` writes build output.*2 referenced projects one at a time \(tsconfig\.app\.json, tsconfig\.node\.json\)/],
    [/Not type-checked/, /TS5069/],
  ],
  [
    "references to directories, with and without ./",
    { "tsconfig.json": solution("./a", "b/", "c/tsconfig.json"), "a/tsconfig.json": leaf(), "b/tsconfig.json": leaf(), "c/tsconfig.json": leaf() },
    chain("a/tsconfig.json", "b/tsconfig.json", "c/tsconfig.json"),
  ],
  ["include: [] is a solution too", { "tsconfig.json": { include: [], references: [{ path: "a" }] }, "a/tsconfig.json": leaf() }, chain("a/tsconfig.json")],
  [
    "nested solutions are followed, each project once",
    {
      "tsconfig.json": solution("a", "b"),
      "a/tsconfig.json": solution("../b", "../c", ".."),
      "b/tsconfig.json": leaf(),
      "c/tsconfig.json": leaf(),
    },
    chain("b/tsconfig.json", "c/tsconfig.json"),
  ],
  [
    "a project that references others is not checked, and is named",
    { "tsconfig.json": solution("core", "ui"), "core/tsconfig.json": leaf({ composite: true }), "ui/tsconfig.json": { ...leaf(), references: [{ path: "../core" }] } },
    chain("+core/tsconfig.json"),
    [/Not type-checked: ui\/tsconfig\.json, which references other projects/],
  ],
  [
    "composite is read through extends, also an array and without .json",
    {
      "tsconfig.json": solution("a", "b"),
      "base/composite.json": { compilerOptions: { composite: true } },
      "base/plain.json": { compilerOptions: { strict: true } },
      "a/tsconfig.json": { extends: "../base/composite", include: ["src"] },
      "b/tsconfig.json": { extends: ["../base/composite.json", "../base/plain.json"], compilerOptions: { composite: false }, include: ["src"] },
    },
    chain("+a/tsconfig.json", "b/tsconfig.json"),
    [],
    [/TS5069/],
  ],
  [
    "extends from a package can't be read, and the note says what to do",
    { "tsconfig.json": solution("a"), "a/tsconfig.json": { extends: "@tsconfig/strictest/tsconfig.json", include: ["src"] } },
    chain("a/tsconfig.json"),
    [/Not all of what a\/tsconfig\.json `extends` could be read.*TS5069.*--declaration true/],
  ],
  [
    "an extends cycle ends",
    { "tsconfig.json": solution("a"), "a/tsconfig.json": { extends: "../b.json", include: ["src"] }, "b.json": { extends: "./a/tsconfig.json" } },
    chain("a/tsconfig.json"),
  ],
  ["a reference cycle ends", { "tsconfig.json": solution("a"), "a/tsconfig.json": solution(".."), }, undefined, [/No typecheck is proposed/]],
  [
    "missing, invalid and empty projects are not checked",
    { "tsconfig.json": solution("gone", "broken", "none", "ok"), "broken/tsconfig.json": "{ nope", "none/tsconfig.json": { files: [] }, "ok/tsconfig.json": leaf() },
    chain("ok/tsconfig.json"),
    [/Not type-checked: gone\/tsconfig\.json, broken\/tsconfig\.json, referenced but missing/],
  ],
  [
    "references outside the project are not followed",
    { "tsconfig.json": { files: [], references: [{ path: "../other" }, { path: "/etc" }, { nope: 1 }, { path: "a" }] }, "a/tsconfig.json": leaf() },
    chain("a/tsconfig.json"),
    [/point outside the project or name no path/],
  ],
  [
    "nothing can be checked: no typecheck, and why",
    { "tsconfig.json": solution("gone") },
    undefined,
    [/No typecheck is proposed: tsconfig\.json is solution-style.*none of its referenced projects can be checked/],
  ],
  [
    "a path with shell syntax never reaches a command or a note",
    { "tsconfig.json": solution("a;touch x", "$(id)", "-p", "my app"), "a;touch x/tsconfig.json": leaf(), "$(id)/tsconfig.json": leaf(), "-p/tsconfig.json": leaf(), "my app/tsconfig.json": leaf() },
    chain('"my app/tsconfig.json"'),
    [/path that isn't safe to put in a command/],
    [/touch|\$\(id\)/],
  ],
  ["files: [] with no references stays as before", { "tsconfig.json": { files: [] } }, TSC, [], [/solution-style/]],
  [
    "references beside files of its own stay as before",
    { "tsconfig.json": { include: ["src"], references: [{ path: "a" }] }, "a/tsconfig.json": leaf() },
    TSC,
    [],
    [/solution-style/],
  ],
  ["references with neither files nor include stay as before", { "tsconfig.json": { references: [{ path: "a" }] } }, TSC],
  [
    "an include inherited from a base makes it no solution",
    { "tsconfig.json": { extends: "./base.json", files: [], references: [{ path: "a" }] }, "base.json": { include: ["src"] } },
    TSC,
  ],
  ["an unparsable tsconfig stays as before", { "tsconfig.json": "{ nope" }, TSC],
  ["a plain tsconfig has no note", { "tsconfig.json": leaf({ strict: true }) }, TSC, [], [/tsbuildinfo/]],
  [
    "an existing composite config keeps its command, with the quiet one offered",
    { "tsconfig.json": leaf({ composite: true }) },
    TSC,
    [/sets `composite`.*writes a \.tsbuildinfo file.*--composite false --incremental false --declaration true`/],
  ],
  [
    "an existing incremental config keeps its command, with the quiet one offered",
    { "tsconfig.json": leaf({ incremental: true }) },
    TSC,
    [/sets `incremental`.*--incremental false`\./],
  ],
];

for (const [name, files, expected, must = [], mustNot = []] of SINGLE) {
  test(`typecheck: ${name}`, () => {
    const d = detectProject(fixture(app(files)));
    assert.deepEqual(typecheck(d), expected === undefined ? [] : [[".", expected]]);
    for (const re of must) hasNote(d, re);
    for (const re of mustNot) noNote(d, re);
    assert.doesNotThrow(() => validateConfig({ verify: d.verify }));
  });
}

test("typecheck: at most 50 referenced projects, with a note", () => {
  const names = Array.from({ length: 60 }, (_, i) => `p${i}`);
  const files = Object.fromEntries(names.map((n) => [`.cfg/${n}/tsconfig.json`, leaf()]));
  const d = detectProject(fixture(app({ "tsconfig.json": solution(...names.map((n) => `.cfg/${n}`)), ...files })));
  assert.equal(typecheck(d)[0][1].split(" && ").length, 50);
  hasNote(d, /More than 50 projects are referenced/);
});

test("typecheck: a symlink can't point a reference outside the project", () => {
  const outside = fixture({ "tsconfig.json": leaf({ composite: true }) });
  const root = fixture(app({ "tsconfig.json": solution("link", "base"), "base/tsconfig.json": { extends: "../link/tsconfig.json", include: ["src"] } }));
  symlinkSync(outside, join(root, "link"));
  const d = detectProject(root);
  // The linked project isn't checked, and nothing is learned from it as a base.
  assert.deepEqual(typecheck(d), [[".", chain("base/tsconfig.json")]]);
  hasNote(d, /Not type-checked: link\/tsconfig\.json/);
  hasNote(d, /Not all of what base\/tsconfig\.json `extends` could be read/);
});

test("typecheck: a tsconfig.json that links outside the project isn't read", () => {
  const outside = fixture({ "tsconfig.json": solution("a") });
  const root = fixture(app({ "a/tsconfig.json": leaf() }));
  symlinkSync(join(outside, "tsconfig.json"), join(root, "tsconfig.json"));
  assert.deepEqual(typecheck(detectProject(root)), [[".", TSC]]);
});

test("typecheck: the package manager's runner is used for each project", () => {
  const d = detectProject(fixture(app({ "pnpm-lock.yaml": "", "tsconfig.json": solution("a"), "a/tsconfig.json": leaf() })));
  assert.deepEqual(typecheck(d), [[".", "pnpm exec tsc --noEmit --composite false --incremental false -p a/tsconfig.json"]]);
});

// ---------------------------------------------------------------- monorepos

const VITEST = { devDependencies: { vitest: "1" } };

// [name, files, expected typecheck entries, notes that must appear, notes that must not]
const MONO = [
  [
    "a package with a solution tsconfig is checked per project, in its directory",
    {
      "apps/web/package.json": {},
      "apps/web/tsconfig.json": solution("./tsconfig.app.json"),
      "apps/web/tsconfig.app.json": leaf(),
    },
    [["apps/web", chain("tsconfig.app.json")]],
    [/\[apps\/web\] tsconfig\.json is solution-style/],
  ],
  [
    "a package's reference outside its directory is checked, with a note on its files",
    {
      "apps/web/package.json": {},
      "apps/web/tsconfig.json": solution("../../shared"),
      "shared/tsconfig.json": leaf(),
    },
    [["apps/web", chain("../../shared/tsconfig.json")]],
    [/outside this directory: a change there alone doesn't run this typecheck/],
  ],
  [
    "a root solution covers the packages it names, which are left out",
    {
      "package.json": {},
      "tsconfig.json": solution("packages/a", "packages/b"),
      "packages/a/package.json": {},
      "packages/a/tsconfig.json": leaf({ composite: true }),
      "packages/b/package.json": {},
      "packages/b/tsconfig.json": leaf({ composite: true }),
    },
    [[".", chain("+packages/a/tsconfig.json", "+packages/b/tsconfig.json")]],
    [/Left out packages\/a, packages\/b/],
  ],
  [
    "a package a root solution doesn't name is still checked",
    {
      "package.json": {},
      "tsconfig.json": solution("packages/a"),
      "packages/a/package.json": {},
      "packages/a/tsconfig.json": leaf(),
      "packages/other/package.json": {},
      "packages/other/tsconfig.json": leaf(),
    },
    [
      [".", chain("packages/a/tsconfig.json")],
      ["packages/other", TSC],
    ],
    [/Left out packages\/a:/],
    [/may run twice/],
  ],
  [
    "a package kept for its tests doesn't check what the root solution does",
    {
      "package.json": {},
      "tsconfig.json": solution("packages/a"),
      "packages/a/package.json": VITEST,
      "packages/a/tsconfig.json": leaf({ composite: true }),
    },
    [[".", chain("+packages/a/tsconfig.json")]],
    [/\[packages\/a\] Not proposed here, because the root's commands already check these files: typecheck\./],
    [/may run twice/],
  ],
  [
    "a project the root solution can't check is not checked in its package either",
    {
      "package.json": {},
      "tsconfig.json": solution("packages/a", "packages/b"),
      "packages/a/package.json": VITEST,
      "packages/a/tsconfig.json": leaf({ composite: true }),
      "packages/b/package.json": VITEST,
      "packages/b/tsconfig.json": { ...leaf({ composite: true }), references: [{ path: "../a" }] },
    },
    [[".", chain("+packages/a/tsconfig.json")]],
    [/Not type-checked: packages\/b\/tsconfig\.json/, /\[packages\/b\] No typecheck is proposed/],
  ],
  [
    "a root solution with nothing to check leaves each package's quiet typecheck",
    {
      "package.json": {},
      "tsconfig.json": solution("packages/a"),
      "packages/a/package.json": {},
      "packages/a/tsconfig.json": { ...leaf(), references: [{ path: "../b" }] },
      "packages/b/package.json": {},
      "packages/b/tsconfig.json": leaf({ composite: true }),
    },
    [["packages/b", `${SAFE} --declaration true`]],
    [/\[packages\/a\] No typecheck is proposed/],
  ],
  [
    "a deep workspace package's composite tsconfig is checked without writing",
    { "package.json": { workspaces: ["libs/*/*"] }, "libs/x/a/package.json": {}, "libs/x/a/tsconfig.json": leaf({ composite: true }) },
    [["libs/x/a", `${SAFE} --declaration true`]],
  ],
  [
    "a deep workspace package's incremental tsconfig is checked without writing",
    { "package.json": { workspaces: ["libs/*/*"] }, "libs/x/a/package.json": {}, "libs/x/a/tsconfig.json": leaf({ incremental: true }) },
    [["libs/x/a", SAFE]],
  ],
  [
    "a deep workspace package whose base is unread gets the quiet flags and a note",
    { "package.json": { workspaces: ["libs/*/*"] }, "libs/x/a/package.json": {}, "libs/x/a/tsconfig.json": { extends: "@repo/base" } },
    [["libs/x/a", SAFE]],
    [/\[libs\/x\/a\] Not all of what tsconfig\.json `extends`/],
  ],
  [
    "a deep workspace package with a plain tsconfig gets the plain command",
    { "package.json": { workspaces: ["libs/*/*"] }, "libs/x/a/package.json": {}, "libs/x/a/tsconfig.json": leaf() },
    [["libs/x/a", TSC]],
  ],
  [
    "a deep workspace package that references others gets none",
    { "package.json": { workspaces: ["libs/*/*"] }, "libs/x/a/package.json": {}, "libs/x/a/tsconfig.json": { ...leaf(), references: [{ path: "../b" }] } },
    [],
    [/\[libs\/x\/a\] No typecheck is proposed.*references other projects/],
  ],
  [
    "a layout package with a composite tsconfig keeps its command",
    { "packages/a/package.json": {}, "packages/a/tsconfig.json": leaf({ composite: true }) },
    [["packages/a", TSC]],
    [/\[packages\/a\] tsconfig\.json sets `composite`/],
  ],
];

for (const [name, files, expected, must = [], mustNot = []] of MONO) {
  test(`typecheck in a monorepo: ${name}`, () => {
    const d = detectProject(fixture(files));
    assert.deepEqual(typecheck(d), expected);
    for (const re of must) hasNote(d, re);
    for (const re of mustNot) noNote(d, re);
    assert.doesNotThrow(() => validateConfig({ verify: d.verify }));
  });
}

test("typecheck in a monorepo: --packages without the root checks a referenced package quietly", () => {
  const root = fixture({
    "package.json": {},
    "tsconfig.json": solution("packages/a"),
    "packages/a/package.json": {},
    "packages/a/tsconfig.json": leaf({ composite: true }),
  });
  assert.deepEqual(typecheck(detectProject(root, { only: ["packages/a"] })), [["packages/a", `${SAFE} --declaration true`]]);
});

// ---------------------------------------------------------------- the command and the parser

test("the solution command reaches tsc project by project, through npx", async () => {
  const root = fixture(app({ "package-lock.json": "{}", "tsconfig.json": solution("my app", "b"), "my app/tsconfig.json": leaf({ composite: true }), "b/tsconfig.json": leaf() }));
  writeFile(root, "node_modules/.bin/tsc", "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n");
  chmodSync(join(root, "node_modules/.bin/tsc"), 0o755);
  writeFile(root, ".harness/config.json", JSON.stringify({ verify: detectProject(root).verify }));
  const r = await runStage("typecheck", loadConfig(root), ["b/tsconfig.json"], { timeoutMs: 60_000 });
  assert.equal(r.ok, true, r.output);
  const printed = r.output.split("\n").filter((l) => l.startsWith("["));
  const quiet = ["--noEmit", "--composite", "false", "--incremental", "false"];
  assert.deepEqual(printed.map((l) => JSON.parse(l)), [
    [...quiet, "--declaration", "true", "-p", "my app/tsconfig.json"],
    [...quiet, "-p", "b/tsconfig.json"],
  ]);
});

for (const [name, text, expected] of [
  ["line and block comments", '// a\n{ /* b */ "x": 1 } // c', { x: 1 }],
  ["comment marks inside strings stay", '{ "a": "//x", "b": "/*y*/", "c": "\\"//" }', { a: "//x", b: "/*y*/", c: '"//' }],
  ["globs aren't comments", '{ "include": ["src/**/*", "a/*/b"] }', { include: ["src/**/*", "a/*/b"] }],
  ["trailing commas", '{ "a": [1, 2, ], "b": { "c": 1, /* d */ }, }', { a: [1, 2], b: { c: 1 } }],
  ["commas inside strings stay", '{ "a": ",}" }', { a: ",}" }],
  ["a BOM", "\uFEFF{}", {}],
  ["an unclosed comment", "{} /* x", {}],
  ["a comment doesn't join tokens", '{ "a": 1/**/2 }', undefined],
  ["not JSON", "{ nope", undefined],
  ["an unclosed string", '{ "a": "x', undefined],
]) {
  test(`parseJsonc: ${name}`, () => assert.deepEqual(parseJsonc(text), expected));
}

for (const [name, text] of [
  ["unclosed comments", "/*".repeat(400_000)],
  ["many comments", "/**/".repeat(200_000)],
  ["commas before comments", ",/**/".repeat(180_000)],
  ["commas before spaces", `{"a":[1${",".repeat(400_000)}${" ".repeat(400_000)}`],
  ["unclosed strings", '"\\'.repeat(400_000)],
  ["deep nesting", "[".repeat(900_000)],
  ["many references", JSON.stringify({ files: [], references: Array.from({ length: 40_000 }, (_, i) => ({ path: `p${i}` })) })],
  ["many extends entries", JSON.stringify({ extends: Array(60_000).fill("./tsconfig.json"), files: [], references: [{ path: "a" }] })],
]) {
  test(`typecheck: ${name} are read in linear time`, () => {
    const root = fixture(app({ "tsconfig.json": text }));
    const start = Date.now();
    detectProject(root);
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
  });
}

test("typecheck: a chain of bases that repeat each other stays cheap", () => {
  const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`c${i}.json`, { extends: Array(20).fill(`./c${i + 1}.json`) }]));
  const root = fixture(app({ "tsconfig.json": { extends: "./c0.json", files: [], references: [{ path: "a" }] }, ...files }));
  const start = Date.now();
  detectProject(root);
  assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
});
