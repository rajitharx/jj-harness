// Stack detection for harness-init: read a project's manifests and propose
// related-only verify commands. Pure apart from reading files: no network,
// no commands run. Whether the tools are installed is checked later, by the
// harness-init skill trying each command once.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { tsconfigReader } from "./tsconfig.mjs";
import { workspaceDirs } from "./workspaces.mjs";

/**
 * A proposed `verify` entry in the config file's form: a string, or
 * `{ run, files, cwd }` when the command should only see matching files, or
 * run in a package directory. A stage holds one entry, or an array of them in
 * a repo with several packages.
 * @typedef {string | { run: string, files?: string[], cwd?: string }} ProposedCommand
 * @typedef {{ format?: ProposedCommand | ProposedCommand[], lint?: ProposedCommand | ProposedCommand[], typecheck?: ProposedCommand | ProposedCommand[], test?: ProposedCommand | ProposedCommand[] }} ProposedVerify
 * @typedef {{ path: string, stacks: string[] }} DetectedPackage  `path` is root-relative, `.` for the root.
 * @typedef {{ stacks: string[], packages: DetectedPackage[], verify: ProposedVerify, notes: string[] }} Detection
 */

const JS_EXT = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];
const JS_FILES = JS_EXT.map((e) => `**/*.${e}`);
const TS_PROJECT_FILES = [...JS_FILES, "**/tsconfig*.json"];
const BIOME_FILES = [...JS_FILES, "**/*.json", "**/*.jsonc", "**/*.css"];
// node --test's own default patterns, for .js/.mjs/.cjs.
const NODE_TEST_FILES = ["js", "mjs", "cjs"].flatMap((e) => [
  `**/*.test.${e}`,
  `**/*-test.${e}`,
  `**/*_test.${e}`,
  `**/test-*.${e}`,
  `**/test.${e}`,
  `**/test/**/*.${e}`,
]);
const PY_FILES = ["**/*.py", "**/*.pyi"];
const PY_TEST_FILES = ["**/test_*.py", "**/*_test.py"];
const GO_FILES = ["**/*.go"];
const RUST_FILES = ["**/*.rs"];
const DOTNET_FILES = ["**/*.cs", "**/*.razor", "**/*.cshtml", "**/*.csproj", "**/*.props", "**/*.targets"];
const CARGO_FILES = [...RUST_FILES, "**/Cargo.toml", "Cargo.lock"];

const STAGES = ["format", "lint", "typecheck", "test"];

// Directories never worth looking into for a package.
const SKIP_DIRS = new Set(["node_modules", "bin", "obj", "dist", "build", "out", "target", "vendor", "coverage", "venv", "__pycache__"]);
// Directories whose children are packages too (one level deeper).
const CONTAINER_DIRS = ["apps", "packages", "services"];
const MAX_PACKAGES = 40;
// Package paths named in one note.
const MAX_LISTED = 20;
const MAX_WORKSPACE_BYTES = 1024 * 1024;
const LOCKFILE = /^(pnpm-lock\.yaml|yarn\.lock|package-lock\.json|bun\.lockb?)$/;
// The files that make a directory a package of some stack; the detectors below look for the same.
const PYTHON_MANIFESTS = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "uv.lock", "poetry.lock"];
const REQUIREMENTS = /^requirements.*\.txt$/;
const MANIFEST = new RegExp(
  `^(?:package\\.json|go\\.mod|Cargo\\.toml|${PYTHON_MANIFESTS.map((n) => n.replace(".", "\\.")).join("|")})$|${REQUIREMENTS.source}|\\.(?:[sS][lL][nN][xX]?|[cC][sS][pP][rR][oO][jJ])$`,
);

/**
 * Detect the project's stacks and propose verify commands.
 *
 * The root and every package directory are looked at the same way. A package
 * is an immediate subdirectory of the root, an immediate subdirectory of
 * `apps/`, `packages/` or `services/`, or a directory a workspace file at the
 * root lists (see `lib/workspaces.mjs`), that holds a manifest. Within one
 * directory, stacks are not merged: one verify entry has one command and one
 * file filter, so it can't express "eslint for .ts and ruff for .py". The
 * directory's primary stack is the first, in the order node, python, go, rust,
 * dotnet, that yields a command of its own; the others are reported in `notes`
 * with their commands.
 *
 * Across directories, commands are merged per stage: the root's stay as they
 * are, and each package's get `cwd` set to the package, so they run there and
 * see only its files. A repo with a single stack at the root gets one plain
 * command per stage.
 * @param {string} root  Project root.
 * @param {{ only?: string[] }} [options]  `only`: keep just these packages (root-relative paths, `.` for the root).
 * @returns {Detection}
 */
export function detectProject(root, { only } = {}) {
  const read = projectReader(root);
  const tsconfigs = tsconfigReader(read);
  const top = scan(root, { dir: ".", read });
  const rootResult = analyze({ ...top, tsconfigs });
  const rootNode = rootResult.found.find((s) => s.stack === "node");

  const workspace = workspaceDirs({
    read: (name) => {
      const text = read(name)?.text;
      return text === undefined || text.length > MAX_WORKSPACE_BYTES ? null : text;
    },
    list: (dir) => subdirectories(root, dir),
    skip: SKIP_DIRS,
    isPackage: (dir) => fileNames(join(root, dir)).some((name) => MANIFEST.test(name)),
  });
  for (const name of ["pnpm-workspace.yaml", "package.json", "Cargo.toml", "go.work"]) {
    if (top.has(name) && !((read(name)?.text.length ?? Infinity) <= MAX_WORKSPACE_BYTES)) {
      workspace.notes.push(`${name} wasn't read (it is over 1 MiB, unreadable or links outside the project), so its packages aren't followed.`);
    }
  }
  const layout = new Set(packageDirs(root));
  const packages = [...new Set([...layout, ...workspace.dirs])]
    .sort()
    .map((path) => {
      const project = scan(join(root, path), { dir: path, read, parent: top });
      // A package with its own lockfile installs its own tools.
      const inherit = project.has(LOCKFILE) ? undefined : rootNode?.deps;
      // A TypeScript typecheck that is new here, or sits under a solution-style root, must
      // write nothing. Other stacks' commands aren't held to that.
      const workspaceOnly = !layout.has(path);
      const strict = workspaceOnly || (rootNode?.tsc?.solution ?? false);
      // A package's files are looked up no further than the project root.
      return { path, workspaceOnly, ...analyze({ ...project, tsconfigs, inherit, strict, boundary: root }) };
    })
    .filter((p) => p.found.length > 0);

  if (packages.length === 0 && !only) {
    const notes = [...rootResult.notes, ...workspace.notes];
    if (!rootResult.primary) return { stacks: [], packages: [], verify: {}, notes: [NO_STACK_NOTE, ...notes] };
    return {
      stacks: rootResult.found.map((s) => s.stack),
      packages: [{ path: ".", stacks: rootResult.found.map((s) => s.stack) }],
      verify: rootResult.primary.verify,
      notes,
    };
  }

  const units = [...(rootResult.found.length ? [{ path: ".", ...rootResult }] : []), ...packages];
  const notes = [...workspace.notes];
  const rootVerify = rootResult.primary?.verify ?? {};
  // Whether the root's command for a stage checks what the package's would. A
  // solution-style root typecheck only covers the projects it names.
  const rootSolution = rootResult.primary?.tsc?.solution ? rootResult.primary.tsc : null;
  const rootRuns = (p, stage) => {
    if (!rootVerify[stage]) return false;
    if (stage !== "typecheck" || !rootSolution) return true;
    const own = p.primary.tsc?.covers;
    return own?.size > 0 && [...own].every((id) => rootSolution.covers.has(id));
  };
  let chosen;
  if (only) {
    // An explicit choice is taken as it is, even a package the root already covers.
    chosen = units.filter((u) => only.includes(u.path));
    const unknown = only.filter((p) => !units.some((u) => u.path === p));
    if (unknown.length) notes.push(`No package found at ${unknown.join(", ")}; found: ${listed(units.map((u) => u.path)) || "none"}.`);
  } else {
    // A package of the root's own stack (a nested docs/ or fuzz/ project, the projects of a
    // solution) is covered by the root's commands, which have no cwd and see every file.
    const rootStack = rootResult.primary?.stack;
    // Only when the root really proposes those stages: a bare workspace root with no tools of its own covers nothing.
    const covered = packages.filter(
      (p) => p.primary && p.primary.stack === rootStack && STAGES.every((st) => !p.primary.verify[st] || rootRuns(p, st)),
    );
    chosen = units.filter((u) => !covered.includes(u));
    if (covered.length) {
      const many = covered.length > 1;
      notes.push(
        `Left out ${listed(covered.map((p) => p.path))}: ${many ? "" : "a "}${rootStack} project${many ? "s" : ""} like the root, whose commands already see ${many ? "their" : "its"} files, so ${many ? "they" : "it"} would run the same checks twice. ` +
          `To check ${many ? "them" : "it"} separately, pass \`--packages\` with the root (\`.\`) and ${many ? "their paths" : "its path"}.`,
      );
      // A typecheck that was refused would otherwise go unsaid with its package.
      for (const p of covered.filter((p) => p.primary.tsc && !p.primary.tsc.run)) {
        notes.push(...p.primary.tsc.notes.map((n) => `[${p.path}] ${n}`));
      }
    }
    if (chosen.length > MAX_PACKAGES) {
      notes.push(`Found ${chosen.length} packages; only the first ${MAX_PACKAGES} are proposed. Pass \`--packages\` to choose others.`);
      // The root and the packages found by layout come before the ones only a workspace file lists.
      const first = new Set([...chosen].sort((a, b) => Number(Boolean(a.workspaceOnly)) - Number(Boolean(b.workspaceOnly))).slice(0, MAX_PACKAGES));
      chosen = chosen.filter((u) => first.has(u));
    }
  }
  if (chosen.length === 0) return { stacks: [], packages: [], verify: {}, notes: [...notes, NO_STACK_NOTE] };

  if (chosen.some((u) => u.path !== ".")) {
    notes.unshift(
      `Monorepo: found ${chosen.length} package${chosen.length === 1 ? "" : "s"}: ${chosen.map((u) => `${u.path} (${u.found.map((s) => s.stack).join(", ")})`).join(", ")}. ` +
        "Each package's commands run in its own directory (`cwd`), get only its changed files (`{files}`, `{dirs}` and `files` globs are relative to it), and are skipped when nothing under it changed. " +
        (only ? "" : "Ask the user which packages the Stop gate should check, then re-run `init --packages <paths>` with those."),
    );
  }
  // A root project's commands have no `cwd`, so they also see every package's files.
  const rootUnit = chosen.find((u) => u.path === "." && u.primary && Object.keys(u.primary.verify).length > 0);
  /** @type {Record<string, ProposedCommand[]>} */
  const stages = {};
  const overlaps = [];
  for (const u of chosen) {
    const inRoot = u.path === ".";
    const sameAsRoot = !inRoot && u.primary !== undefined && u.primary.stack === rootUnit?.primary.stack;
    const kept = [];
    const dropped = [];
    for (const stage of STAGES) {
      const entry = u.primary?.verify[stage];
      if (!entry) continue;
      // Never add a second run: of a tool inherited from the root, or of projects a root solution checks.
      const repeats = u.primary.inherited?.has(stage) || (stage === "typecheck" && rootSolution);
      if (sameAsRoot && repeats && rootRuns(u, stage)) dropped.push(stage);
      else {
        kept.push(stage);
        (stages[stage] ??= []).push(inRoot ? entry : inDir(entry, u.path));
      }
    }
    const own = u.notes.filter((n) => !(dropped.includes("typecheck") && u.primary.tsc?.notes.includes(n)));
    const inherited = kept.filter((stage) => u.primary.inherited?.has(stage));
    if (inherited.length) {
      own.push(
        `${inherited.map((stage) => `${stage} uses ${u.primary.inherited.get(stage)}`).join(", ")} from the root's package.json dependencies (this package lists none). Try ${inherited.length === 1 ? "the command" : "each command"} once in this directory: the package manager must find the root's copy from there.`,
      );
    }
    if (dropped.length) {
      own.push(`Not proposed here, because the root's commands already check these files: ${dropped.join(", ")}.`);
    }
    notes.push(...own.map((n) => (inRoot ? n : `[${u.path}] ${n}`)));
    // Only with an explicit --packages, or a package the root covers in part. Once a
    // stage was dropped, or the root only checks named projects, what is left must
    // really run twice.
    if (sameAsRoot && ((dropped.length === 0 && !rootSolution) || kept.some((stage) => rootRuns(u, stage)))) overlaps.push(u);
  }
  for (const u of overlaps) {
    notes.push(
      `The root and ${u.path} are both ${u.primary.stack} projects: the root's commands also see ${u.path}'s files, so they may run twice. Drop one of the two if that is not wanted.`,
    );
  }
  const verify = Object.fromEntries(Object.entries(stages).map(([k, list]) => [k, list.length === 1 ? list[0] : list]));
  return {
    stacks: [...new Set(chosen.flatMap((u) => u.found.map((s) => s.stack)))],
    packages: chosen.map((u) => ({ path: u.path, stacks: u.found.map((s) => s.stack) })),
    verify,
    notes,
  };
}

/** Paths for a note: the first few, and how many more. */
function listed(paths) {
  const more = paths.length - MAX_LISTED;
  return `${paths.slice(0, MAX_LISTED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const NO_STACK_NOTE =
  "No supported stack found (looked in the root, its subdirectories, apps/*, packages/*, services/* and the directories its workspace files list, for package.json, pyproject.toml/setup.py/requirements*.txt, go.mod, Cargo.toml, *.sln/*.slnx/*.csproj). Ask the user for the format, lint, typecheck and test commands, preferring ones that take {files} or {dirs}.";

/** The stacks found in one directory, its primary stack, and the notes about them. */
function analyze(project) {
  const found = DETECTORS.map((d) => d(project)).filter(Boolean);
  // A command that only exists because the root has the tool doesn't outrank another stack's own.
  const ownStages = (s) => STAGES.filter((stage) => s.verify[stage] && !s.inherited?.has(stage));
  const primary = found.find((s) => ownStages(s).length > 0) ?? found.find((s) => Object.keys(s.verify).length > 0) ?? found[0];
  if (!primary) return { found, primary, notes: [] };
  const notes = [...primary.notes, ...(primary.tsc?.notes ?? [])];
  for (const other of found) {
    if (other === primary) continue;
    const cmds = describe(Object.fromEntries(ownStages(other).map((stage) => [stage, other.verify[stage]])));
    notes.push(
      `Also found a ${other.stack} project (${other.manifest}). Its commands are not in the proposal, because one verify entry can't hold two stacks' commands and filters` +
        (cmds ? `; it would use: ${cmds}` : "") +
        `. Ask the user which stack the gate should check.`,
      ...[...other.notes, ...(other.tsc?.notes ?? [])].map((n) => `(${other.stack}) ${n}`),
    );
  }
  return { found, primary, notes };
}

/** A proposed entry, run in (and scoped to) the package at `path`. */
function inDir(entry, path) {
  return typeof entry === "string" ? { run: entry, cwd: path } : { ...entry, cwd: path };
}

/** The real (not symlinked) subdirectories of a root-relative directory (`""`: the root), sorted. */
function subdirectories(root, dir) {
  try {
    return readdirSync(join(root, dir), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** Root-relative paths of the directories the layout makes packages: sorted, POSIX, symlinks and tool directories left out. */
function packageDirs(root) {
  const children = (rel) =>
    subdirectories(root, rel)
      .filter((name) => !name.startsWith(".") && !SKIP_DIRS.has(name))
      .map((name) => (rel ? `${rel}/${name}` : name));
  const top = children("");
  const deeper = top.filter((d) => CONTAINER_DIRS.includes(d)).flatMap(children);
  return [...new Set([...top, ...deeper])].sort();
}

/**
 * A reader for the project at `root`: the text and real path of the file at a
 * root-relative path, or null when there is none there or it leads outside.
 */
function projectReader(root) {
  return (path) => {
    if (!isFileInside(root, path)) return null;
    try {
      return { text: readFileSync(join(root, path), "utf8"), id: realpathSync(join(root, path)) };
    } catch {
      return null;
    }
  };
}

/** The names in a directory; none when it can't be read, so it detects nothing. */
function fileNames(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Read a directory's file names once; helpers read file contents lazily, and
 * only from files inside the project. `hasUp` also looks in `parent`, for what
 * a package inherits from the repo root: lockfiles and tool configs.
 * @param {string} root  The directory.
 * @param {{ dir: string, read: ReturnType<typeof projectReader>, parent?: object }} project
 *   `dir`: the directory relative to the project root.
 */
function scan(root, { dir, read: readProject, parent }) {
  const names = fileNames(root);
  const has = (re) => names.some((n) => (typeof re === "string" ? n === re : re.test(n)));
  const file = (name) => readProject(posix.join(dir, name));
  const read = (name) => file(name)?.text ?? "";
  const refused = (name) => has(name) && file(name) === null;
  return { root, dir, names, has, hasUp: (re) => has(re) || (parent?.has(re) ?? false), read, refused };
}

/** @param {ProposedVerify} verify */
function describe(verify) {
  return STAGES.filter((s) => verify[s])
    .map((s) => `${s} \`${typeof verify[s] === "string" ? verify[s] : verify[s].run}\``)
    .join(", ");
}

/** An entry with a filter, or a plain string without one. */
const cmd = (run, files) => (files ? { run, files } : run);

const DETECTORS = [detectNode, detectPython, detectGo, detectRust, detectDotnet];

function detectNode(project) {
  const { has, hasUp, read, refused, inherit } = project;
  if (!has("package.json")) return null;
  const notes = [];
  let pkg = {};
  let valid = false;
  if (refused("package.json")) {
    notes.push("package.json can't be read or links outside the project, so it wasn't read; tools were detected from config files only.");
  } else {
    try {
      pkg = JSON.parse(read("package.json")) ?? {};
      valid = true;
    } catch (err) {
      notes.push(`package.json is not valid JSON (${err.message}); tools were detected from config files only.`);
    }
  }
  if (typeof pkg !== "object" || Array.isArray(pkg)) pkg = {};
  const deps = { ...objectOr(pkg.dependencies), ...objectOr(pkg.devDependencies) };
  const scripts = Object.values(objectOr(pkg.scripts))
    .filter((s) => typeof s === "string")
    .join("\n");
  const uses = (dep, fileRe, scriptRe, pkgKey) =>
    dep in deps || (fileRe && hasUp(fileRe)) || (scriptRe && scriptRe.test(scripts)) || (pkgKey && pkgKey in pkg);

  const pm = hasUp("pnpm-lock.yaml") ? "pnpm" : hasUp("yarn.lock") ? "yarn" : hasUp(/^bun\.lockb?$/) ? "bun" : "npm";
  // `npx --no` never downloads a missing tool (the gate must not hit the network).
  // npm reads `--no` as taking a value, so `--` is required: without it the
  // tool's own flags (`--noEmit`, `--write`) are parsed by npm and dropped.
  const x = { pnpm: "pnpm exec", yarn: "yarn", bun: "bunx --no-install", npm: "npx --no --" }[pm];
  notes.push(`Package manager: ${pm}${pm === "npm" ? "" : " (from its lockfile)"}; tools run through \`${x}\`.`);
  if (has("pnpm-workspace.yaml") || pkg.workspaces) {
    notes.push("This is a workspace (monorepo). A command without a `cwd` runs from the root, so the root must be able to run its tool.");
  }

  // The root's dependencies serve a package that lists no tool of its own, unless
  // it has a script of that name, which then runs something else.
  const inherited = new Map(); // stage → the root's tool it uses
  const shared = valid ? (inherit ?? {}) : {};
  const scriptNames = Object.keys(objectOr(pkg.scripts));
  const fromRoot = (stage, tools) => {
    if (scriptNames.some((name) => name.split(":").includes(stage))) return undefined;
    const tool = tools.find((t) => t in shared);
    if (tool) inherited.set(stage, tool === "@biomejs/biome" ? "biome" : tool);
    return tool;
  };

  const verify = {};
  let vitest = uses("vitest", /^vitest\.config\./, /\bvitest\b/);
  let jest = uses("jest", /^jest\.config\./, /\bjest\b/, "jest");
  // `node` and, later on its line, `--test`. Not one regex: that backtracks quadratically.
  const nodeTest = scripts.split("\n").some((line) => {
    const node = /\bnode\b/.exec(line);
    return node !== null && /--test\b/.test(line.slice(node.index + 4));
  });
  if (!vitest && !jest && !nodeTest) {
    const tool = fromRoot("test", ["vitest", "jest"]);
    vitest = tool === "vitest";
    jest = tool === "jest";
  }
  if (vitest) verify.test = cmd(`${x} vitest related --run --passWithNoTests {files}`, JS_FILES);
  else if (jest) verify.test = cmd(`${x} jest --findRelatedTests --passWithNoTests {files}`, JS_FILES);
  else if (nodeTest) {
    verify.test = cmd("node --test {files}", NODE_TEST_FILES);
    notes.push(
      "node:test has no related-test mode: `node --test {files}` runs only the changed test files, not the tests of changed source files.",
    );
  } else {
    notes.push(
      "No related-test command: no vitest, jest or `node --test` found. Ask the user for a test command that takes {files}; never fall back to the full suite.",
    );
  }

  const proposed = vitest ? "vitest" : jest ? "jest" : nodeTest ? "node --test" : null;
  if (proposed) notes.push(...secondRunnerNotes(proposed, objectOr(pkg.scripts), pm));

  const eslintFlat = hasUp(/^eslint\.config\.(js|mjs|cjs|ts|mts|cts)$/);
  const eslintLegacy = hasUp(/^\.eslintrc/) || "eslintConfig" in pkg;
  let eslint = eslintFlat || eslintLegacy || uses("eslint", null, /\beslint\b/);
  const biome = uses("@biomejs/biome", /^biome\.jsonc?$/, /\bbiome\b/);
  const rootLint = !eslint && !biome ? fromRoot("lint", ["eslint", "@biomejs/biome"]) : undefined;
  eslint ||= rootLint === "eslint";
  if (eslint) {
    if (eslintLegacy && !eslintFlat) {
      verify.lint = cmd(`${x} eslint {files}`, JS_FILES);
      notes.push("ESLint uses a legacy .eslintrc config, so `--no-warn-ignored` (flat config only) is left out.");
    } else {
      verify.lint = cmd(`${x} eslint --no-warn-ignored {files}`, JS_FILES);
    }
    if (biome) notes.push("Both ESLint and Biome found; ESLint is used for lint.");
  } else if (biome || rootLint) {
    verify.lint = cmd(`${x} biome lint --no-errors-on-unmatched {files}`, BIOME_FILES);
  }

  const prettier = uses("prettier", /^(\.prettierrc|prettier\.config\.)/, /\bprettier\b/, "prettier");
  const formatter = prettier ? "prettier" : biome ? "@biomejs/biome" : fromRoot("format", ["prettier", "@biomejs/biome"]);
  if (formatter === "prettier") {
    // --ignore-unknown: any edited file can be passed, prettier skips what it can't parse.
    verify.format = `${x} prettier --write --ignore-unknown`;
  } else if (formatter) {
    verify.format = cmd(`${x} biome format --write --no-errors-on-unmatched`, BIOME_FILES);
  }

  const tsc = has("tsconfig.json") ? typecheckPlan(project, x) : undefined;
  if (tsc?.run) verify.typecheck = cmd(tsc.run, TS_PROJECT_FILES);

  return { stack: "node", manifest: "package.json", verify, notes, inherited, deps, tsc };
}

// Verified with TypeScript 5.6 and 5.9: with these, `tsc` writes no file, even
// for a `composite` or `incremental` project (which `--noEmit` alone doesn't stop).
const TSC_NO_WRITE = "--noEmit --composite false --incremental false";

/**
 * The typecheck for a directory with a tsconfig.json.
 *
 * A solution-style config compiles nothing, so `tsc --noEmit` on it passes
 * whatever the code says, and `tsc -b` writes build output (a .tsbuildinfo
 * even with `--noEmit`). Instead each referenced project that stands alone is
 * checked with `-p`. Otherwise the command is `tsc --noEmit`; under `strict`
 * (a package only a workspace file lists, or under a solution-style root) it
 * also writes nothing, or isn't proposed.
 * @returns {{ run?: string, notes: string[], solution: boolean, covers: Set<string> }}
 *   `covers`: the real paths of the configs the command checks.
 */
function typecheckPlan({ dir, strict, tsconfigs }, x) {
  const path = posix.join(dir, "tsconfig.json");
  const config = tsconfigs.load(path);
  const notes = [];
  // `composite` implies `declaration`; options such as `declarationMap` fail without one of them.
  const noWrite = (composite, target) =>
    `${x} tsc ${TSC_NO_WRITE}${composite ? " --declaration true" : ""}${target ? ` -p ${quotePath(target)}` : ""}`;
  const partlyRead = (what) =>
    notes.push(
      `Not all of what ${what} \`extends\` could be read (a package name, say), so it may be \`composite\` unseen. If \`tsc\` reports TS5069, add \`--declaration true\` to its command.`,
    );

  if (!config.solution) {
    const covers = new Set([config.id]);
    if (!strict) {
      if (config.composite || config.incremental) {
        notes.push(
          `tsconfig.json sets \`${config.composite ? "composite" : "incremental"}\`, so \`tsc --noEmit\` writes a .tsbuildinfo file. To write nothing, offer \`${noWrite(config.composite)}\`.`,
        );
      }
      return { run: `${x} tsc --noEmit`, notes, solution: false, covers };
    }
    if (config.references.length + config.badReferences > 0) {
      notes.push(
        "No typecheck is proposed: tsconfig.json references other projects, so `tsc` can only check it after they are built, which writes files. Ask the user for a command.",
      );
      return { notes, solution: false, covers: new Set() };
    }
    if (config.complete && !config.composite && !config.incremental) return { run: `${x} tsc --noEmit`, notes, solution: false, covers };
    if (!config.complete && !config.composite) partlyRead("tsconfig.json");
    return { run: noWrite(config.composite), notes, solution: false, covers };
  }

  const { check, skipped, limit } = tsconfigs.solutionProjects(path);
  const projects = check.map((c) => ({ ...c, target: posix.relative(dir, c.path) })).filter((c) => SAFE_PATH.test(c.target));
  const named = (paths) => {
    const safe = paths.map((p) => posix.relative(dir, p)).filter((p) => SAFE_PATH.test(p));
    return safe.length === paths.length ? listed(safe) : `${paths.length} referenced project${paths.length === 1 ? "" : "s"}`;
  };
  const why = "tsconfig.json is solution-style (`files: []` plus `references`), so `tsc --noEmit` on it checks nothing, and `tsc -b` writes build output";
  if (projects.length) {
    notes.push(
      `${why}. The typecheck instead checks ${projects.length} referenced project${projects.length === 1 ? "" : "s"} one at a time (${named(projects.map((c) => c.path))}), with flags that write nothing.`,
    );
  } else {
    notes.push(`No typecheck is proposed: ${why}, and none of its referenced projects can be checked on its own. Ask the user for a command.`);
  }
  if (skipped.references.length) {
    notes.push(
      `Not type-checked: ${named(skipped.references)}, which reference${skipped.references.length === 1 ? "s" : ""} other projects, so \`tsc\` can only check ${skipped.references.length === 1 ? "it" : "them"} after those are built. Ask the user how to check ${skipped.references.length === 1 ? "it" : "them"}.`,
    );
  }
  if (skipped.unreadable.length) notes.push(`Not type-checked: ${named(skipped.unreadable)}, referenced but missing, unreadable, not valid JSON or outside the project.`);
  if (skipped.outside) notes.push("Some references point outside the project or name no path, so they aren't followed.");
  if (skipped.tooMany) notes.push(`More than ${limit} projects are referenced; only the first ${limit} are looked at.`);
  if (projects.length < check.length) notes.push("Some referenced projects have a path that isn't safe to put in a command, so they aren't type-checked.");
  const unsure = projects.filter((c) => !c.complete && !c.composite);
  if (unsure.length) partlyRead(named(unsure.map((c) => c.path)));
  if (dir !== "." && projects.some((c) => c.target.startsWith("../"))) {
    notes.push("Some of these projects are outside this directory: a change there alone doesn't run this typecheck.");
  }
  return {
    run: projects.length ? projects.map((c) => noWrite(c.composite, c.target)).join(" && ") : undefined,
    notes,
    solution: true,
    covers: new Set(projects.map((c) => c.id)),
  };
}

const TEST_SCRIPT_NAME = /(?:^|:)test(?::|$)/;
const TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava", "tap", "jasmine", "uvu"]);
// Words that only run the command after them.
const RUNNER_PREFIXES = new Set(["npx", "bunx", "pnpm", "yarn", "npm", "exec", "cross-env", "c8", "nyc", "--", "--no", "--no-install", "--yes", "-y"]);

// node and tsx options whose value is the next word.
const NODE_VALUE_OPTIONS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--tsconfig",
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-concurrency", "--test-timeout",
  "--env-file-if-exists", "--test-shard", "--test-skip-pattern", "--test-coverage-lines", "--test-coverage-branches",
  "--test-coverage-functions", "--test-coverage-include", "--test-coverage-exclude", "--max-old-space-size",
]);

/** Node's own options in `args`, and the script that follows them. */
function nodeArguments(args) {
  const options = [];
  let i = 0;
  for (; i < args.length && args[i].startsWith("-") && args[i] !== "--"; i++) {
    if (args[i] === "-e" || args[i] === "--eval" || args[i] === "-p" || args[i] === "--print") return { options };
    options.push(args[i]);
    if (NODE_VALUE_OPTIONS.has(args[i])) i++;
  }
  return { options, script: args[i] === "--" ? args[i + 1] : args[i] };
}

/** Whether a shell command keeps running, which would hang the gate until it times out. */
function watches(command) {
  const words = command.trim().split(/\s+/);
  const runner = testRunner(command);
  // Only these two open a server with `--ui`; in mocha it names the test interface.
  const hasUi = runner === "vitest" || runner === "playwright test";
  return words.some((word, i) => {
    if (/^--(?:watch|watchAll)(?:=true)?$/.test(word) || /^--watch-path(?:=|$)/.test(word)) return words[i + 1] !== "false";
    if (hasUi && /^--ui(?:=true)?$/.test(word)) return words[i + 1] !== "false";
    const name = word.slice(word.lastIndexOf("/") + 1);
    const next = words[i + 1] ?? "";
    return (name === "vitest" && (next === "watch" || next === "dev")) || (name === "tsx" && next === "watch");
  });
}

/** The test runner one shell command starts, or null. Wrappers such as `run-s` or `turbo` aren't followed. */
function testRunner(command) {
  const words = command.trim().replace(/^\(+/, "").split(/\s+/);
  let i = 0;
  while (i < words.length && (RUNNER_PREFIXES.has(words[i]) || /^\w+=/.test(words[i]))) i++;
  const [first = "", ...args] = words.slice(i);
  const name = first.slice(first.lastIndexOf("/") + 1);
  if (TEST_RUNNERS.has(name)) return name;
  if (name === "node" || name === "tsx") {
    // `--test` after the script is the script's own argument.
    const { options, script = "" } = nodeArguments(args);
    if (options.includes("--test")) return "node --test";
    // e.g. `node --experimental-vm-modules node_modules/jest/bin/jest.js`
    return /(?:^|\/)bin\/(vitest|jest|mocha|ava)(?:\.[cm]?js)?$/.exec(script)?.[1] ?? null;
  }
  if ((name === "playwright" && args[0] === "test") || (name === "cypress" && args[0] === "run")) return `${name} ${args[0]}`;
  if (name === "bun" && args[0] === "test") return "bun test";
  return null;
}

/**
 * A note when a test script starts a runner other than the proposed one: the
 * proposed command can't run those tests, and may pass having run none.
 * @param {string} proposed  The runner the proposed test command uses.
 * @param {Record<string, unknown>} scripts  package.json `scripts`.
 * @param {string} pm  The package manager.
 * @returns {string[]}
 */
function secondRunnerNotes(proposed, scripts, pm) {
  const others = new Map(); // runner → the scripts that start it
  const watching = new Set(); // scripts that never exit
  for (const [script, text] of Object.entries(scripts)) {
    // The name goes into a suggested command, so only plain ones are used.
    if (typeof text !== "string" || !TEST_SCRIPT_NAME.test(script) || !/^\w[\w:.-]*$/.test(script)) continue;
    if (/(?:^|:)watch(?::|$)/.test(script)) watching.add(script);
    for (const command of text.split(/[;&|\n]+/)) {
      if (watches(command)) watching.add(script);
      const runner = testRunner(command);
      if (!runner || runner === proposed) continue;
      if (!others.has(runner)) others.set(runner, new Set());
      others.get(runner).add(script);
    }
  }
  if (others.size === 0) return [];
  const found = [...others].map(([runner, names]) => `\`${runner}\` (script ${[...names].map((n) => `\`${n}\``).join(", ")})`);
  const runnable = [...new Set([...others.values()].flatMap((names) => [...names]))].filter((n) => !watching.has(n));
  const commands = runnable.map((n) => `${pm} run ${n}`).join(" && ");
  const suggestion = commands
    ? `To check them, the test stage needs another command, e.g. \`${commands}\` (whole scripts, run on every change here).`
    : "Their scripts watch for changes and would hang the gate, so checking them needs each runner's run-once command.";
  return [
    `Tests also run with ${found.join(" and ")}, which the proposed \`${proposed}\` test command doesn't run; it can pass without running any of them. ${suggestion} Ask the user whether the gate should.`,
  ];
}

function detectPython({ names, has, read }) {
  const manifests = PYTHON_MANIFESTS.filter((n) => has(n));
  // Every root requirements file, e.g. requirements.txt and requirements-dev.txt.
  const requirements = names.filter((n) => REQUIREMENTS.test(n)).sort();
  if (manifests.length === 0 && requirements.length === 0) return null;
  const text = [...manifests.filter((n) => !n.endsWith(".lock")), ...requirements, "tox.ini"].map(read).join("\n");
  const dep = (name) => new RegExp(`(?<![\\w.-])${name.replace(/[-.]/g, "\\$&")}(?![\\w-])`, "i").test(text);
  const notes = [];

  const runner = has("uv.lock") ? "uv run " : has("poetry.lock") ? "poetry run " : "";
  if (runner) notes.push(`Tools run through \`${runner.trim()}\` (from ${has("uv.lock") ? "uv.lock" : "poetry.lock"}).`);

  const verify = {};
  const pytest =
    dep("pytest") ||
    /\[tool\.pytest|\[tool:pytest\]|^\[pytest\]/m.test(text) ||
    has("pytest.ini") ||
    has("conftest.py");
  if (dep("pytest-testmon")) {
    verify.test = cmd(`${runner}pytest --testmon`, PY_FILES);
    notes.push("pytest-testmon picks the tests affected by changed code; its first run executes everything to build .testmondata.");
  } else if (pytest) {
    verify.test = cmd(`${runner}pytest {files}`, PY_TEST_FILES);
    notes.push(
      "pytest has no related-test mode: `pytest {files}` runs only changed test files. Add pytest-testmon for tests related to changed source.",
    );
  } else {
    notes.push("No pytest found. Ask the user for a test command that takes {files}; never fall back to the full suite.");
  }

  if (dep("ruff") || /\[tool\.ruff/.test(text) || has("ruff.toml") || has(".ruff.toml")) {
    // --force-exclude: keep the project's `exclude` even for files passed by name.
    verify.lint = cmd(`${runner}ruff check --force-exclude {files}`, PY_FILES);
    verify.format = cmd(`${runner}ruff format --force-exclude`, PY_FILES);
  }

  if (dep("mypy") || /\[tool\.mypy|^\[mypy\]/m.test(text) || has("mypy.ini") || has(".mypy.ini")) {
    verify.typecheck = cmd(`${runner}mypy .`, PY_FILES);
  } else if (dep("pyright") || /\[tool\.pyright/.test(text) || has("pyrightconfig.json")) {
    verify.typecheck = cmd(`${runner}pyright`, PY_FILES);
  }

  return { stack: "python", manifest: manifests[0] ?? requirements[0], verify, notes };
}

function detectGo({ has }) {
  if (!has("go.mod")) return null;
  const verify = {
    format: cmd("gofmt -w", GO_FILES),
    typecheck: cmd("go vet {dirs}", GO_FILES),
    test: cmd("go test {dirs}", GO_FILES),
  };
  if (has(/^\.golangci\.(ya?ml|toml|json)$/)) verify.lint = cmd("golangci-lint run {dirs}", GO_FILES);
  const notes = ["`go test {dirs}` tests only the packages with changed files, not packages that import them."];
  return { stack: "go", manifest: "go.mod", verify, notes };
}

function detectRust({ root, has, read, boundary }) {
  if (!has("Cargo.toml")) return null;
  // rustfmt on the edited file, not `cargo fmt -- <file>` (which formats the whole
  // crate). rustfmt can't read Cargo.toml, so pass the crate's edition.
  const { edition, from } = rustEdition(root, read("Cargo.toml"), boundary);
  return {
    stack: "rust",
    manifest: "Cargo.toml",
    verify: {
      format: cmd(`rustfmt --edition ${edition}`, RUST_FILES),
      lint: cmd("cargo clippy", CARGO_FILES),
      typecheck: cmd("cargo check", CARGO_FILES),
    },
    notes: [
      `Format runs \`rustfmt --edition ${edition}\` (${from}) on the edited file; rustfmt also formats the out-of-line modules that file declares. Workspace members with a different edition need their own rustfmt.toml \`edition\`.`,
      "Rust has no related-test mode, so no test command is proposed. Ask the user whether to add one (e.g. `cargo test` for the whole suite, which the gate would then run on every stop); never add it silently.",
    ],
  };
}

function detectDotnet({ root, names, read }) {
  const solutions = names.filter((n) => /\.(sln|slnx)$/i.test(n)).sort();
  const projects = names.filter((n) => /\.csproj$/i.test(n)).sort();
  if (solutions.length === 0 && projects.length === 0) return null;
  // `dotnet test` with no argument needs exactly one project or solution file in the directory.
  const ambiguous = solutions.length + projects.length > 1;
  // Solutions come first. When the command must name a file, only a plain name will do.
  const files = [...solutions, ...projects];
  const target = ambiguous ? files.find((n) => SAFE_PATH.test(n)) : files[0];
  if (target === undefined) {
    return {
      stack: "dotnet",
      manifest: solutions[0] ?? projects[0],
      verify: {},
      notes: [
        "No test command is proposed: several solution or project files are here, so `dotnet test` must name one, and none has a name safe to put in a command. Ask the user for the command.",
      ],
    };
  }
  const notes = [
    "`dotnet test` has no related-test mode: it builds and runs every test whenever a .cs, .csproj, .razor or props/targets file changes, and the Stop gate would run it on every stop. Confirm that with the user before keeping it; narrow it with a `--filter` expression, or drop the stage, if the suite is slow.",
    "Optional, not proposed: `dotnet build` as a typecheck, and `dotnet format --verify-no-changes` as a lint (both are slow, and `dotnet format` needs a project or solution argument).",
  ];
  if (ambiguous) {
    notes.push(
      `${files.filter((n) => SAFE_PATH.test(n)).join(", ")}${files.every((n) => SAFE_PATH.test(n)) ? "" : " and others"} are in this directory, so \`dotnet test\` alone would fail (MSB1011); the command names ${target}.`,
    );
  }
  if (ambiguous && solutions.some((n) => !SAFE_PATH.test(n))) {
    notes.push(
      "A solution file was passed over because its name isn't safe to put in a command, so the proposed command may run fewer tests, or none. Check it with the user.",
    );
  }
  if (/Microsoft\.Testing\.Platform/.test(read("global.json"))) {
    notes.push(
      "global.json selects the Microsoft.Testing.Platform runner. In that mode `dotnet test` takes `--solution` or `--project` instead of a bare path, so check the command with the user.",
    );
  }
  notes.push(...containerTestNotes(root, target, ambiguous, read));
  return {
    stack: "dotnet",
    manifest: target,
    verify: { test: cmd(ambiguous ? `dotnet test ${quotePath(target)}` : "dotnet test", DOTNET_FILES) },
    notes,
  };
}

const MAX_DOTNET_PROJECTS = 200;
// Every pattern here must stay linear: solutions and projects are project content.
const SLN_PROJECT = /^[ \t]*Project\("[^"]*"\)[ \t]*=[ \t]*"[^"]*"[ \t]*,[ \t]*"([^"]+\.csproj)"/i;
const XML_TAG = /<[A-Za-z][^<>]*>/g;
const PATH_ATTRIBUTE = /\sPath\s*=\s*(?:"([^"]*)"|'([^']*)')/;
// What may be put, double-quoted if needed, into a suggested command.
const SAFE_PATH = /^(?![-\/])[\p{L}\p{M}\p{N}_ .,'()+@#&\/-]+$/u;
/** `path`, which must match SAFE_PATH, as one shell word. */
const quotePath = (path) => (/^[\w./-]+$/.test(path) ? path : `"${path}"`);
const TEST_PACKAGE =
  /\sInclude\s*=\s*["'](?:Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|NUnit|MSTest|MSTest\.TestFramework|TUnit)["']|\sSdk\s*=\s*["']MSTest\.Sdk/i;
const TEST_NAME = /(?:Tests?|(?:^|[\/._-])tests?)\.csproj$/;
const CONTAINER_PACKAGE = /<PackageReference\s[^<>]*Include\s*=\s*["']Testcontainers["'.]/i;

/**
 * A note when a test project that `dotnet test` runs needs Docker: without it
 * the gate fails on every matching change. Only direct references to
 * Testcontainers packages are seen. The proposal isn't narrowed, because that
 * drops checks; the user decides.
 * @param {string} root  The directory being detected.
 * @param {string} target  The solution or project the proposed command runs.
 * @param {boolean} ambiguous  Whether commands here must name a file.
 * @param {(name: string) => string} read
 * @returns {string[]}
 */
function containerTestNotes(root, target, ambiguous, read) {
  const solution = () => (isFileInside(root, target) ? solutionProjects(target, read(target)) : []);
  const paths = /\.csproj$/i.test(target) ? [target] : solution();
  const containers = [];
  const others = [];
  for (const path of [...new Set(paths)].filter((p) => SAFE_PATH.test(p)).sort().slice(0, MAX_DOTNET_PROJECTS)) {
    if (!isFileInside(root, path)) continue;
    const xml = stripXmlComments(read(path));
    if (/<IsTestProject>\s*false\s*</i.test(xml)) continue;
    if (!(/<IsTestProject>\s*true\s*</i.test(xml) || TEST_PACKAGE.test(xml) || TEST_NAME.test(path))) continue;
    (CONTAINER_PACKAGE.test(xml) ? containers : others).push(path);
  }
  if (containers.length === 0) return [];
  const narrower = [`dotnet build${ambiguous ? ` ${quotePath(target)}` : ""}`, ...others.map((p) => `dotnet test ${quotePath(p)}`)];
  const alternative = others.length
    ? ` To leave them out, offer \`${narrower.join(" && ")}\`: it tests only the projects without that reference, and the build still compiles the rest.`
    : " Offer a `--filter` expression that skips them, or dropping the stage.";
  const one = containers.length === 1;
  return [
    `${containers.join(", ")} ${one ? "references" : "reference"} Testcontainers, so ${one ? "its" : "their"} tests need Docker: when it isn't running, \`dotnet test\` fails and the Stop gate blocks.${alternative} Ask the user which to use.`,
  ];
}

/** The C# projects a `.sln` or `.slnx` lists, with forward slashes. */
function solutionProjects(name, text) {
  const listed = /\.slnx$/i.test(name)
    ? (stripXmlComments(text).match(XML_TAG) ?? [])
        .filter((tag) => /^<Project\s/.test(tag))
        .map((tag) => PATH_ATTRIBUTE.exec(tag))
        .map((m) => m?.[1] ?? m?.[2] ?? "")
    : text.split("\n").map((line) => SLN_PROJECT.exec(line.replace(/^\uFEFF/, ""))?.[1] ?? "");
  return listed.filter((p) => /\.csproj$/i.test(p)).map((p) => p.replaceAll("\\", "/"));
}

/** Whether `path` is a regular file that, symlinks resolved, lies under `root`. */
function isFileInside(root, path) {
  try {
    const real = realpathSync(join(root, path));
    return real.startsWith(realpathSync(root) + sep) && statSync(real).isFile();
  } catch {
    return false;
  }
}

/** `text` without XML comments; an unclosed one runs to the end. */
function stripXmlComments(text) {
  let out = "";
  let from = 0;
  for (let open = text.indexOf("<!--"); open !== -1; open = text.indexOf("<!--", from)) {
    out += text.slice(from, open);
    const close = text.indexOf("-->", open + 4);
    if (close === -1) return out;
    from = close + 3;
  }
  return out + text.slice(from);
}

/**
 * The edition rustfmt should use for the crate at `root`:
 * - `[package] edition`;
 * - when the package says `edition.workspace = true` (or
 *   `edition = { workspace = true }`), `[workspace.package] edition` from the
 *   workspace root: this manifest, the `package.workspace` path, or else the
 *   nearest parent Cargo.toml with a `[workspace]` table, as Cargo finds it;
 * - for a virtual manifest, its own `[workspace.package] edition`;
 * - 2021 when none is found.
 * @param {string} root
 * @param {string} manifest  The root Cargo.toml's text.
 * @param {string} [boundary]  Don't look outside this directory (set for a package of a project).
 * @returns {{ edition: string, from: string }}
 */
function rustEdition(root, manifest, boundary) {
  const own = cargoTables(manifest);
  const pkg = own.package;
  if (pkg && !inheritsEdition(pkg)) {
    const e = tomlEdition(pkg.edition);
    return e ? { edition: e, from: "from Cargo.toml" } : { edition: "2021", from: "default; Cargo.toml sets no edition" };
  }
  const ws = isWorkspace(own) ? { tables: own, path: "Cargo.toml" } : pkg ? findWorkspaceRoot(root, pkg.workspace, boundary) : null;
  const e = tomlEdition(ws?.tables["workspace.package"]?.edition);
  if (e) return { edition: e, from: `from [workspace.package] in ${ws.path}` };
  return {
    edition: "2021",
    from: pkg ? "default; the workspace edition was not found" : "default; Cargo.toml sets no edition",
  };
}

const tomlString = (v) => /^"([^"]*)"$|^'([^']*)'$/.exec(v ?? "")?.slice(1).find((s) => s !== undefined);
const tomlEdition = (v) => /^\d{4}$/.exec(tomlString(v) ?? "")?.[0];
const inheritsEdition = (pkg) =>
  pkg["edition.workspace"] === "true" || /^\{\s*workspace\s*=\s*true\s*\}$/.test(pkg.edition ?? "");
const isWorkspace = (tables) => Object.keys(tables).some((h) => h === "workspace" || h.startsWith("workspace."));

/**
 * The workspace root manifest for a member at `root`: the `package.workspace`
 * path if set, else the nearest parent directory whose Cargo.toml has a
 * `[workspace]` table. Path is relative to `root`, for the note.
 */
function findWorkspaceRoot(root, explicit, boundary) {
  const at = (dir) => {
    if (boundary && !isFileInside(boundary, relative(boundary, join(dir, "Cargo.toml")))) return null;
    const text = readText(join(dir, "Cargo.toml"));
    if (text === null) return null;
    const tables = cargoTables(text);
    return isWorkspace(tables) ? { tables, path: relative(root, join(dir, "Cargo.toml")) } : null;
  };
  const path = tomlString(explicit);
  if (path) return at(resolve(root, path));
  for (let dir = dirname(resolve(root)); ; dir = dirname(dir)) {
    const found = at(dir);
    if (found || dirname(dir) === dir || (boundary && dir === resolve(boundary))) return found;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Just enough TOML for Cargo.toml's simple keys: `{ "<table>": { "<key>": "<raw value>" } }`,
 * with top-level keys under "". Array tables (`[[bin]]`) and quoted headers
 * (`[target.'cfg(unix)'.dependencies]`) get a throwaway table, so their keys
 * never land in `package`.
 */
function cargoTables(text) {
  const tables = { "": {} };
  let current = tables[""];
  const dotted = /[\w-]+(?:\s*\.\s*[\w-]+)*/.source;
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw).trim();
    if (line.startsWith("[")) {
      const h = new RegExp(`^\\[\\s*(${dotted})\\s*\\]$`).exec(line);
      current = h ? (tables[h[1].replace(/\s+/g, "")] ??= {}) : {};
      continue;
    }
    const kv = new RegExp(`^(${dotted})\\s*=\\s*(.+)$`).exec(line);
    if (kv) current[kv[1].replace(/\s+/g, "")] = kv[2].trim();
  }
  return tables;
}

/**
 * `line` up to its first `#` outside a quoted string. Tracks basic ("…",
 * with `\` escapes) and literal ('…') strings on the line, so
 * `edition = "2018"#old` and `name = "a#b"` both read right.
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

function objectOr(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
