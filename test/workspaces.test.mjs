// harness-init detection of packages listed by workspace files, and of the root's
// tool dependencies in those packages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../lib/config.mjs";
import { detectProject } from "../lib/detect.mjs";
import { writeFile } from "./helpers.mjs";

/** A fixture project in a temp dir: `files` maps paths to contents (objects become JSON). */
function fixture(files, root = mkdtempSync(join(tmpdir(), "harness-ws-"))) {
  for (const [path, content] of Object.entries(files)) {
    writeFile(root, path, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const entries = (stage) => (stage === undefined ? [] : Array.isArray(stage) ? stage : [stage]);
/** `{ stage: [[cwd, run], …] }`. */
const shape = (verify) =>
  Object.fromEntries(Object.entries(verify).map(([k, v]) => [k, entries(v).map((e) => [e.cwd ?? ".", typeof e === "string" ? e : e.run])]));
const paths = (d) => d.packages.map((p) => p.path);
const hasNote = (d, re) => assert.ok(d.notes.some((n) => re.test(n)), `a note matches ${re}: ${JSON.stringify(d.notes)}`);
const noNote = (d, re) => assert.ok(!d.notes.some((n) => re.test(n)), `no note matches ${re}: ${JSON.stringify(d.notes)}`);

const VITEST = { devDependencies: { vitest: "1" } };
const GOMOD = "module x\n";
const CRATE = '[package]\nname = "x"\n';

/** Package manifests at each path. */
const at = (manifest, content, ...dirs) => Object.fromEntries(dirs.map((d) => [`${d}/${manifest}`, content]));
const node = (...dirs) => at("package.json", VITEST, ...dirs);
const pnpm = (text) => ({ "pnpm-workspace.yaml": text });
// Deeper than the layout reaches, so only a workspace file can find them.
const DEEP = ["libs/a/one", "libs/a/two", "libs/b/three"];

// ---------------------------------------------------------------- discovery

// [name, files, expected packages, notes that must appear, notes that must not]
const CASES = [
  ["without a workspace file, deep directories are not packages", node(...DEEP), [], [/No supported stack found.*workspace files list/]],
  ["pnpm: a block list of globs", { ...pnpm("packages:\n  - 'libs/*/*'\n"), ...node(...DEEP) }, DEEP],
  ["pnpm: quoted and plain items, comments, no indentation", { ...pnpm('# top\npackages: # list\n- "libs/a/*" # a\n\n# between\n- libs/b/three\n'), ...node(...DEEP) }, DEEP],
  ["pnpm: a one-line flow list", { ...pnpm(`packages: ['libs/a/*', "libs/b/*"] # both\n`), ...node(...DEEP) }, DEEP],
  ["pnpm: a quoted key, CRLF and a BOM", { ...pnpm("\uFEFF'packages':\r\n  - ./libs/a/*/\r\n"), ...node(...DEEP) }, DEEP.slice(0, 2)],
  ["pnpm: ** reaches any depth", { ...pnpm("packages:\n  - 'libs/**'\n"), ...node(...DEEP, "libs/c/d/e/f") }, [...DEEP, "libs/c/d/e/f"]],
  [
    "pnpm: negations exclude",
    { ...pnpm("packages:\n  - 'libs/**'\n  - '!**/two/**'\n  - '!libs/b/*'\n"), ...node(...DEEP, "libs/a/two/inner") },
    ["libs/a/one"],
  ],
  ["pnpm: ? and * inside a segment", { ...pnpm("packages:\n  - 'libs/?/t*e'\n"), ...node(...DEEP) }, ["libs/b/three"]],
  [
    "pnpm: the list ends at the next key",
    { ...pnpm("packages:\n  - libs/a/*\ncatalog:\n  - libs/b/*\n"), ...node(...DEEP) },
    DEEP.slice(0, 2),
    [],
    [/couldn't read/],
  ],
  ["pnpm: a settings-only file says nothing", { ...pnpm("onlyBuiltDependencies:\n  - esbuild\n"), ...node("web") }, ["web"], [], [/pnpm-workspace/]],
  ["pnpm: an empty flow list says nothing", { ...pnpm("packages: []\n"), ...node("web") }, ["web"], [], [/pnpm-workspace/]],
  [
    "pnpm: an alias, a tag and a bare * are reported, the rest followed",
    { ...pnpm("packages:\n  - libs/a/*\n  - *other\n  - !libs/a/two\n  - &x libs/b/*\n"), ...node(...DEEP) },
    DEEP.slice(0, 2),
    [/couldn't read lines 3, 4, 5 of the `packages` list/],
  ],
  [
    "pnpm: a value continued on the next line is dropped, not cut short",
    { ...pnpm("packages:\n  - libs\n    /a/*\n  - libs/b/*\n"), ...node(...DEEP) },
    ["libs/b/three"],
    [/couldn't read line 3/],
  ],
  [
    "pnpm: a flow list over several lines is reported",
    { ...pnpm("packages: [\n  'libs/a/*',\n]\n"), ...node(...DEEP) },
    [],
    [/`packages` value on line 1 isn't a one-line list/],
  ],
  ["pnpm: an anchor on the key is reported", { ...pnpm("packages: &p\n  - libs/a/*\n"), ...node(...DEEP) }, [], [/isn't a one-line list/]],
  ["pnpm: a flow-style document is reported", { ...pnpm("{ packages: ['libs/a/*'] }\n"), ...node(...DEEP) }, [], [/flow style/]],
  [
    "pnpm: braces, classes, `..` and absolute paths are not followed",
    { ...pnpm("packages:\n  - 'libs/{a,b}/*'\n  - 'libs/[ab]/*'\n  - '../x/*'\n  - '/etc/*'\n  - 'libs/b/*'\n"), ...node(...DEEP) },
    ["libs/b/three"],
    [/pnpm-workspace\.yaml: 4 patterns aren't followed/],
  ],
  ["pnpm: a literal path that is missing is reported", { ...pnpm("packages:\n  - libs/gone\n  - libs/b/*\n"), ...node(...DEEP) }, ["libs/b/three"], [/lists `libs\/gone`, which isn't a directory/]],
  ["pnpm: the root entry is not missing", { ...pnpm("packages:\n  - '.'\n"), ...node("web") }, ["web"], [], [/isn't a directory/]],
  ["npm: a workspaces array", { "package.json": { workspaces: ["libs/*/*", "!libs/a/two"] }, ...node(...DEEP) }, [".", "libs/a/one", "libs/b/three"]],
  ["yarn: workspaces.packages", { "package.json": { workspaces: { packages: ["libs/a/*"], nohoist: ["x"] } }, ...node(...DEEP) }, [".", "libs/a/one", "libs/a/two"]],
  ["workspaces with only nohoist says nothing", { "package.json": { workspaces: { nohoist: ["x"] } } }, ["."], [], [/isn't a list/]],
  ["workspaces of another type is reported", { "package.json": { workspaces: "libs/*" } }, ["."], [/`workspaces` isn't a list of strings/]],
  [
    "a literal pattern may name a tool directory; a wildcard never does",
    { "package.json": { workspaces: ["tools/x/build", "tools/*/*"] }, ...node("tools/x/build", "tools/y/dist", "tools/y/lib", "tools/y/node_modules", "tools/y/.hidden") },
    [".", "tools/x/build", "tools/y/lib"],
  ],
  ["node_modules is never entered, even when named", { "package.json": { workspaces: ["node_modules/a", ".yarn/b"] }, ...node("node_modules/a", ".yarn/b") }, ["."], [/aren't directories/]],
  ["a matched directory without a manifest is not a package", { "package.json": { workspaces: ["libs/*/*"] }, "libs/a/docs/readme.md": "" }, ["."]],
  [
    "go.work: use lines and blocks, with comments and quotes",
    { "go.work": 'go 1.22\ntoolchain go1.22.0\nuse ./s/a/one // one\nuse(\n  "./s/a/two"\n  `./s/b/three`\n  // ./s/c/four\n)\nreplace (\n  x => ./s/c/four\n)\n', ...at("go.mod", GOMOD, "s/a/one", "s/a/two", "s/b/three", "s/c/four") },
    ["s/a/one", "s/a/two", "s/b/three"],
    [],
    [/couldn't read|isn't/],
  ],
  [
    "go.work: paths outside, missing modules and odd lines are reported",
    { "go.work": "use ../other\nuse ./gone/x\nuse ./a b\nuse ./s/a/one\n", ...at("go.mod", GOMOD, "s/a/one") },
    ["s/a/one"],
    [/go\.work lists `gone\/x`/, /go\.work: 1 pattern isn't followed \(`\.\.\/other`\)/, /go\.work: couldn't read line 3/],
  ],
  ["go.work: a path is not a pattern", { "go.work": "use ./s/*/one\n", ...at("go.mod", GOMOD, "s/a/one") }, [], [/go\.work lists `s\/\*\/one`/]],
  ["go.work: the root module", { "go.work": "use .\n", "go.mod": GOMOD }, ["."], [], [/isn't a directory/]],
];

for (const [name, files, expected, must = [], mustNot = []] of CASES) {
  test(`workspaces: ${name}`, () => {
    const d = detectProject(fixture(files));
    assert.deepEqual(paths(d), expected);
    for (const re of must) hasNote(d, re);
    for (const re of mustNot) noNote(d, re);
    assert.doesNotThrow(() => validateConfig({ verify: d.verify }));
  });
}

// Cargo: the root is a Rust project, so members are covered by its commands; `--packages` shows they were found.
const members = at("Cargo.toml", CRATE, "c/a/one", "c/a/two", "c/b/three");
const ALL = ["c/a/one", "c/a/two", "c/b/three"];
// [name, root Cargo.toml, members found, note]
for (const [name, manifest, expected, note] of [
  ["an array on one line", '[workspace]\nmembers = ["c/a/*", "c/b/three"]\n', ALL],
  ["an array over lines, with comments and a trailing comma", '[workspace]\nresolver = "2"\nmembers = [ # all\n  "c/a/*", # a\n  \'c/b/three\',\n]\n[profile.release]\nlto = true\n', ALL],
  ["the dotted form", 'workspace.members = ["c/a/*"]\n', ALL.slice(0, 2)],
  ["exclude drops matches", '[workspace]\nmembers = ["c/*/*"]\nexclude = ["c/a"]\n', ["c/b/three"]],
  ["a member listed by name wins over exclude", '[workspace]\nmembers = ["c/*/*", "c/a/two"]\nexclude = ["c/a"]\n', ["c/a/two", "c/b/three"]],
  ["members of another table are ignored", '[workspace.metadata.x]\nmembers = ["c/a/*"]\n', []],
  ["a [workspace] line inside a multi-line string is ignored", '[package]\nname = "x"\ndescription = """\n[workspace]\nmembers = ["c/a/*"]\n"""\n', []],
  ["an inline table is reported", 'workspace = { members = ["c/a/*"] }\n', [], /inline `workspace = \{ … \}` table/],
  ["a non-string member is reported", '[workspace]\nmembers = ["c/a/*", 3]\n', [], /`workspace\.members` isn't in a form that is parsed/],
  ["an array that never closes is reported", '[workspace]\nmembers = [\n  "c/a/*",\n', [], /isn't in a form that is parsed/],
  ["an escape is reported", '[workspace]\nmembers = ["c\\u002Fa"]\n', [], /isn't in a form that is parsed/],
  ["a multi-line string member is reported", '[workspace]\nmembers = ["""c/a/one"""]\n', [], /isn't in a form that is parsed/],
  ["a quoted table header is reported", '["workspace"]\nmembers = ["c/a/*"]\n', [], /quoted .* table/],
  ["a quoted members key is reported", '[workspace]\n"members" = ["c/a/*"]\n', [], /a quoted `workspace`, `members` or `exclude` key/],
  ["a single-quoted members key is reported, over lines too", "[workspace]\n'members' = [\n  'c/a/*',\n]\n", [], /quoted .* key/],
  ["a quoted exclude key is reported, and the members followed", '[workspace]\nmembers = ["c/*/*"]\n"exclude" = ["c/a"]\n', ALL, /quoted .* key/],
  ["a quoted part of the dotted form is reported", 'workspace."members" = ["c/a/*"]\n', [], /quoted .* key/],
  ["a quoted dotted workspace is reported", '"workspace".members = ["c/a/*"]\n', [], /quoted .* key/],
  ["a quoted inline workspace table is reported", '"workspace" = { members = ["c/a/*"] }\n', [], /quoted .* key/],
  ["a character class is reported", '[workspace]\nmembers = ["c/[ab]/*", "c/b/*"]\n', ["c/b/three"], /Cargo\.toml: 1 pattern isn't followed/],
  ["another quoted key says nothing", '[workspace]\n"resolver" = "2"\nmembers = ["c/b/*"]\n[dependencies]\n"members" = "1"\n', ["c/b/three"]],
]) {
  test(`workspaces: Cargo: ${name}`, () => {
    const d = detectProject(fixture({ "Cargo.toml": manifest, ...members }), { only: [".", ...ALL] });
    assert.deepEqual(paths(d), [".", ...expected]);
    if (note) hasNote(d, note);
    else noNote(d, /isn't in a form|aren't followed/);
  });
}

test("workspaces: a Cargo workspace root covers its deep members, as it covers shallow ones", () => {
  const d = detectProject(fixture({ "Cargo.toml": '[workspace]\nmembers = ["c/*/*"]\n', ...members }));
  assert.deepEqual(paths(d), ["."]);
  assert.deepEqual(shape(d.verify).typecheck, [[".", "cargo check"]]);
  hasNote(d, /Left out c\/a\/one, c\/a\/two, c\/b\/three: rust projects like the root/);
});

for (const [name, extra] of [
  ["the parent search stops at the project root", ""],
  ["package.workspace can't point outside the project", 'workspace = "../.."\n'],
]) {
  test(`workspaces: a package's edition: ${name}`, () => {
    // The only workspace manifest is above the project.
    const above = fixture({ "Cargo.toml": '[workspace]\n[workspace.package]\nedition = "2015"\n' });
    const root = fixture({ "a/Cargo.toml": `[package]\nname = "a"\n${extra}edition.workspace = true\n` }, join(above, "p"));
    const d = detectProject(root);
    assert.deepEqual(shape(d.verify).format, [["a", "rustfmt --edition 2021"]]);
    hasNote(d, /the workspace edition was not found/);
  });
}

test("workspaces: go.work with no root module gives each module its own commands", () => {
  const d = detectProject(fixture({ "go.work": "use (\n  ./s/a/one\n  ./s/a/two\n)\n", ...at("go.mod", GOMOD, "s/a/one", "s/a/two") }));
  assert.deepEqual(shape(d.verify).test, [["s/a/one", "go test {dirs}"], ["s/a/two", "go test {dirs}"]]);
});

test("workspaces: a single-stack project whose workspace file matches nothing keeps its plain proposal", () => {
  const d = detectProject(fixture({ "package.json": { ...VITEST, workspaces: ["packages/*"] } }));
  assert.deepEqual(d.verify, detectProject(fixture({ "package.json": VITEST })).verify);
  assert.deepEqual(paths(d), ["."]);
});

test("workspaces: the root's note doesn't claim a package's commands run from the root", () => {
  const d = detectProject(fixture({ "package.json": { workspaces: ["packages/*"] }, ...node("packages/a") }));
  assert.deepEqual(shape(d.verify).test.map(([cwd]) => cwd), ["packages/a"]);
  hasNote(d, /This is a workspace \(monorepo\)\. A command without a `cwd` runs from the root/);
  noNote(d, /Commands run from the root/);
});

test("workspaces: deep packages get cwd entries, and --packages reaches them", () => {
  const root = fixture({ ...pnpm("packages:\n  - 'libs/*/*'\n"), ...node(...DEEP) });
  const d = detectProject(root, { only: ["libs/b/three"] });
  assert.deepEqual(shape(d.verify), { test: [["libs/b/three", "npx --no -- vitest related --run --passWithNoTests {files}"]] });
});

test("workspaces: past the package cap, the layout's packages come first", () => {
  const listed = Array.from({ length: 45 }, (_, i) => `a/b/p${String(i).padStart(2, "0")}`);
  const d = detectProject(fixture({ ...pnpm("packages:\n  - 'a/b/*'\n"), ...node(...listed, "zz") }));
  assert.equal(d.packages.length, 40);
  assert.ok(paths(d).includes("zz"));
  hasNote(d, /Found 46 packages; only the first 40/);
});

test("workspaces: a long list of left-out packages is shortened in the note", () => {
  const listed = Array.from({ length: 30 }, (_, i) => `a/b/p${String(i).padStart(2, "0")}`);
  const d = detectProject(fixture({ "package.json": { ...VITEST, workspaces: ["a/b/*"] }, ...node(...listed) }));
  hasNote(d, /Left out a\/b\/p00, .*a\/b\/p19 and 10 more: node projects/);
});

// ---------------------------------------------------------------- safety and limits

test("workspaces: symlinked directories are never followed, by wildcard or by name", () => {
  const outside = fixture(node("pkg", "deep/pkg"));
  const root = fixture({ "package.json": { workspaces: ["w/*", "w/link", "w/link/*"] }, "w/real/package.json": VITEST, "inside/x/package.json": VITEST });
  symlinkSync(join(outside, "deep"), join(root, "w/link"));
  symlinkSync(join(root, "inside/x"), join(root, "w/local"));
  const d = detectProject(root, { only: [".", "w/real", "w/link", "w/link/pkg", "w/local"] });
  assert.deepEqual(paths(d), [".", "w/real"]);
  hasNote(d, /lists `w\/link`, which isn't a directory/);
});

for (const [file, content] of [
  ["pnpm-workspace.yaml", "packages:\n  - 'libs/*/*'\n"],
  ["go.work", "use ./libs/a/one\n"],
  ["Cargo.toml", '[workspace]\nmembers = ["libs/*/*"]\n'],
  ["package.json", JSON.stringify({ workspaces: ["libs/*/*"], devDependencies: { eslint: "9" } })],
]) {
  test(`workspaces: a ${file} that links outside the project is not read`, () => {
    const outside = fixture({ [file]: content });
    const root = fixture({ ...node(...DEEP), ...at("go.mod", GOMOD, "libs/a/one"), ...at("Cargo.toml", CRATE, "libs/a/two") });
    symlinkSync(join(outside, file), join(root, file));
    const d = detectProject(root, { only: [".", ...DEEP] });
    assert.deepEqual(paths(d).filter((p) => p !== "."), []);
    // Presence still names the stack; nothing in the file was used.
    if (file !== "Cargo.toml") assert.equal(d.verify.lint, undefined);
    hasNote(d, /links outside the project/);
  });
}

test("workspaces: a package manifest that links outside the project is not read", () => {
  const outside = fixture({ "package.json": { devDependencies: { vitest: "1" } } });
  const root = fixture({ "web/x.txt": "" });
  symlinkSync(join(outside, "package.json"), join(root, "web/package.json"));
  const d = detectProject(root);
  assert.deepEqual(d.verify, {});
  hasNote(d, /\[web\] package\.json can't be read or links outside the project/);
});

test("workspaces: a directory whose name can't go in a config is left out", () => {
  const d = detectProject(fixture({ "package.json": { workspaces: ["w/x/*"] }, ...node("w/x/bad`name", "w/x/bad\nline", "w/x/ok") }));
  assert.deepEqual(paths(d), [".", "w/x/ok"]);
  hasNote(d, /2 workspace directories have a name that can't be put in a config/);
  noNote(d, /bad/);
});

test("workspaces: an unusual pattern is counted, not echoed", () => {
  const d = detectProject(fixture({ "package.json": { workspaces: ["../$(touch x)`", `../${"a".repeat(300)}`] } }));
  hasNote(d, /2 patterns aren't followed \(2 with a long or unusual name\)/);
});

test("workspaces: patterns deeper than the limit are reported", () => {
  const d = detectProject(fixture({ "package.json": { workspaces: ["a/b/c/d/e/f/g/h/i"] } }));
  hasNote(d, /1 pattern isn't followed/);
});

test("workspaces: ** stops at the depth limit", () => {
  const d = detectProject(fixture({ "package.json": { workspaces: ["d/**"] }, ...node("d/2/3/4/5/6/7/8", "d/2/3/4/5/6/7/8/9") }));
  assert.deepEqual(paths(d), [".", "d/2/3/4/5/6/7/8"]);
});

test("workspaces: only the first 100 patterns are followed", () => {
  const patterns = [...Array.from({ length: 100 }, (_, i) => `none/${i}/*`), "libs/b/*"];
  const d = detectProject(fixture({ "package.json": { workspaces: patterns }, ...node(...DEEP) }));
  assert.deepEqual(paths(d), ["."]);
  hasNote(d, /more than 100 patterns/);
});

test("workspaces: the walk stops after 5000 directories, and says so", () => {
  const root = fixture({ "package.json": { workspaces: ["w/**"] } });
  for (let i = 0; i < 5100; i++) mkdirSync(join(root, "w", String(i)), { recursive: true });
  const d = detectProject(root);
  hasNote(d, /more than 5000 directories; the search stopped/);
});

test("workspaces: only the first 400 matched packages are looked at", () => {
  const dirs = Array.from({ length: 410 }, (_, i) => `w/${i}`);
  const root = fixture({ "package.json": { workspaces: ["w/*"] }, ...at("package.json", "{}", ...dirs) });
  hasNote(detectProject(root), /match 410 directories that hold a manifest; only the first 400/);
});

// `w/*` reads only `w`, so this reaches the limit on manifest checks, not the one on the walk.
for (const [name, matched, past] of [
  ["exactly 5000 matched directories are all checked", 5000, false],
  ["past 5000 matched directories, the rest aren't checked for a manifest", 5001, true],
]) {
  test(`workspaces: ${name}`, () => {
    // "zz" sorts after every other directory, so it is the first one past the limit.
    const root = fixture({ "package.json": { workspaces: ["w/*"] }, ...node("w/a0000", "w/zz") });
    for (let i = 1; i < matched - 1; i++) mkdirSync(join(root, "w", `a${String(i).padStart(4, "0")}`));
    const d = detectProject(root);
    assert.deepEqual(paths(d), past ? [".", "w/a0000"] : [".", "w/a0000", "w/zz"]);
    if (past) hasNote(d, /match 5001 directories; only the first 5000 are checked for a manifest, so packages may be missing/);
    else noNote(d, /checked for a manifest/);
    noNote(d, /the search stopped there/);
  });
}

// Under `**` most matches are source directories; they must not use up the cap of 400.
for (const [manifest, content] of [
  ["package.json", VITEST],
  ["pyproject.toml", "[project]\n"],
  ["setup.py", ""],
  ["setup.cfg", ""],
  ["Pipfile", ""],
  ["uv.lock", ""],
  ["poetry.lock", ""],
  ["requirements-dev.txt", "pytest\n"],
  ["go.mod", GOMOD],
  ["Cargo.toml", CRATE],
  ["App.sln", ""],
  ["App.SLNX", ""],
  ["App.csproj", ""],
]) {
  test(`workspaces: directories without a manifest don't crowd out a package with ${manifest}`, () => {
    const root = fixture({ "package.json": { workspaces: ["w/**"] }, [`w/zz/deep/${manifest}`]: content });
    for (let i = 0; i < 410; i++) mkdirSync(join(root, "w", "aa", String(i)), { recursive: true });
    const d = detectProject(root);
    assert.ok(paths(d).includes("w/zz/deep"), JSON.stringify(paths(d)));
    noNote(d, /only the first 400/);
  });
}

for (const [name, file, text] of [
  ["many ** segments", "package.json", JSON.stringify({ workspaces: Array(100).fill("**/**/**/**/**/**/**/zz") })],
  ["many stars in a segment", "package.json", JSON.stringify({ workspaces: [`${"a*".repeat(99)}b`] })],
  ["unclosed quoted items", "pnpm-workspace.yaml", "packages:\n" + "  - '\n".repeat(200_000)],
  ["a long flow list", "pnpm-workspace.yaml", `packages: [${"',".repeat(400_000)}]\n`],
  ["long runs of spaces", "pnpm-workspace.yaml", `packages:\n  - a${" ".repeat(800_000)}b\n`],
  ["spaces before a missing colon", "pnpm-workspace.yaml", `packages${" ".repeat(800_000)}x\n`],
  ["an unclosed array", "Cargo.toml", "[workspace]\nmembers = [\n" + "\n".repeat(900_000)],
  ["many member keys", "Cargo.toml", "[workspace]\n" + "members = [\n".repeat(80_000)],
  ["many open brackets", "Cargo.toml", "[".repeat(900_000)],
  ["many blocks", "go.work", "use (\n".repeat(150_000)],
  ["a long use line", "go.work", `use ${'"'.repeat(900_000)}\n`],
]) {
  test(`workspaces: ${name} are read in linear time`, () => {
    const root = fixture({ [file]: text, ...node(`${"a".repeat(200)}/x`, "libs/a/one") });
    const start = Date.now();
    detectProject(root);
    assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
  });
}

// ---------------------------------------------------------------- the root's tool dependencies

const ROOT_TOOLS = { devDependencies: { eslint: "9", prettier: "3", vitest: "1" } };
const ESLINT = "npx --no -- eslint --no-warn-ignored {files}";
const PRETTIER = "npx --no -- prettier --write --ignore-unknown";
const RELATED = "npx --no -- vitest related --run --passWithNoTests {files}";
const JEST = "npx --no -- jest --findRelatedTests --passWithNoTests {files}";
const BIOME_LINT = "npx --no -- biome lint --no-errors-on-unmatched {files}";
const BIOME_FORMAT = "npx --no -- biome format --write --no-errors-on-unmatched";
const web = (pkg, more = {}) => ({ "web/package.json": pkg, ...more });

// [name, root package.json, other files, expected `{ stage: run }` for --packages web]
for (const [name, rootPkg, files, expected] of [
  ["eslint, prettier and vitest only at the root", ROOT_TOOLS, web({}), { format: PRETTIER, lint: ESLINT, test: RELATED }],
  ["jest only at the root", { devDependencies: { jest: "29" } }, web({}), { test: JEST }],
  ["biome only at the root", { devDependencies: { "@biomejs/biome": "1" } }, web({}), { format: BIOME_FORMAT, lint: BIOME_LINT }],
  ["a runtime dependency counts too", { dependencies: { eslint: "9" } }, web({}), { lint: ESLINT }],
  [
    "the package's own tools win",
    ROOT_TOOLS,
    web({ devDependencies: { "@biomejs/biome": "1", jest: "29" } }),
    { format: BIOME_FORMAT, lint: BIOME_LINT, test: JEST },
  ],
  [
    "a script of the same name keeps that stage from being inherited",
    ROOT_TOOLS,
    web({ scripts: { test: "ng test", "lint:css": "stylelint .", format: "dprint fmt" } }),
    {},
  ],
  ["node --test in the package wins", ROOT_TOOLS, web({ scripts: { test: "node --test" } }), { format: PRETTIER, lint: ESLINT, test: "node --test {files}" }],
  ["a package with its own lockfile inherits no dependency", ROOT_TOOLS, web({}, { "web/package-lock.json": "{}" }), {}],
  ["an unreadable package.json inherits nothing", ROOT_TOOLS, web("{ nope"), {}],
  ["no root dependency, nothing inherited", {}, web({}), {}],
]) {
  test(`root dependencies: ${name}`, () => {
    const d = detectProject(fixture({ "package.json": rootPkg, ...files }), { only: ["web"] });
    assert.deepEqual(Object.fromEntries(Object.entries(shape(d.verify)).map(([k, [[cwd, run]]]) => (assert.equal(cwd, "web"), [k, run]))), expected);
    if (Object.values(expected).includes(ESLINT)) hasNote(d, /^\[web\] .*lint uses eslint.* from the root's package\.json dependencies/);
  });
}

test("root dependencies: by default the root's commands cover the package, and nothing runs twice", () => {
  const d = detectProject(fixture({ "package.json": ROOT_TOOLS, ...web({}) }));
  assert.deepEqual(paths(d), ["."]);
  assert.deepEqual(shape(d.verify), { format: [[".", PRETTIER]], lint: [[".", ESLINT]], test: [[".", RELATED]] });
  hasNote(d, /Left out web/);
  noNote(d, /\[web\]|may run twice/);
});

test("root dependencies: a package kept for its own stage doesn't repeat the inherited ones", () => {
  const files = { "package.json": { devDependencies: { eslint: "9" } }, ...web({}, { "web/tsconfig.json": "{}" }) };
  const d = detectProject(fixture(files));
  assert.deepEqual(shape(d.verify), { lint: [[".", ESLINT]], typecheck: [["web", "npx --no -- tsc --noEmit"]] });
  hasNote(d, /^\[web\] Not proposed here, because the root's commands already check these files: lint\./);
  noNote(d, /from the root's package\.json|may run twice/);
  // The same when both are chosen by name.
  assert.deepEqual(shape(detectProject(fixture(files), { only: [".", "web"] }).verify), shape(d.verify));
});

test("root dependencies: the pnpm lockfile and runner carry to a deep package", () => {
  const root = fixture({ "pnpm-lock.yaml": "", ...pnpm("packages:\n  - 'a/b/*'\n"), "package.json": ROOT_TOOLS, "a/b/web/package.json": {} });
  const d = detectProject(root, { only: ["a/b/web"] });
  assert.deepEqual(shape(d.verify).lint, [["a/b/web", "pnpm exec eslint --no-warn-ignored {files}"]]);
});

test("root dependencies: an inherited tool doesn't hide the package's other stack", () => {
  const root = fixture({ "package.json": ROOT_TOOLS, ...web({ name: "docs-tooling" }, { "web/pyproject.toml": '[project]\ndependencies = ["pytest"]\n' }) });
  const d = detectProject(root, { only: ["web"] });
  assert.deepEqual(shape(d.verify), { test: [["web", "pytest {files}"]] });
  noNote(d, /from the root's package\.json|it would use: .*eslint/);
});
