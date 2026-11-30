// What harness-init needs to know about a tsconfig.json: whether it is
// solution-style (it only lists other projects), which projects can be
// type-checked without building them, and which options make `tsc --noEmit`
// write a .tsbuildinfo file. All file access goes through the caller's `read`.
import { posix } from "node:path";

const MAX_BYTES = 1024 * 1024;
const MAX_CONFIGS = 50;
const MAX_EXTENDS = 20;

/**
 * @typedef {object} TsConfig
 * @property {boolean} readable  The file itself was read and parsed.
 * @property {boolean} complete  So was everything it `extends`.
 * @property {boolean} composite
 * @property {boolean} incremental
 * @property {boolean} solution  It compiles nothing itself and references other projects.
 * @property {boolean} empty  It compiles nothing and references nothing.
 * @property {string[]} references  Root-relative paths of the referenced config files.
 * @property {number} badReferences  Entries that are outside the project or not a path.
 */

/**
 * @param {(path: string) => { text: string, id: string } | null} read  A file's
 *   text and identity (its real path), by root-relative POSIX path; null when it
 *   is missing or outside the project.
 */
export function tsconfigReader(read) {
  const parsed = new Map();
  const json = (path) => {
    if (!parsed.has(path)) {
      const file = read(path);
      const value = file && file.text.length <= MAX_BYTES ? parseJsonc(file.text) : undefined;
      parsed.set(path, isObject(value) ? { value, id: file.id } : null);
    }
    return parsed.get(path);
  };

  const merged = new Map();

  /**
   * The settings of `path` that matter here, merged along its `extends` chain.
   * Each file is worked out once, so a chain that repeats itself stays cheap.
   */
  function effective(path, open) {
    if (merged.has(path)) return merged.get(path);
    const file = json(path);
    if (!file || open.has(path) || open.size >= MAX_EXTENDS) return { complete: false };
    open.add(path);
    const bases = [file.value.extends ?? []].flat();
    const result = { complete: bases.length <= MAX_EXTENDS };
    const take = (from) => {
      for (const key of ["composite", "incremental", "files", "include"]) result[key] = from[key] ?? result[key];
    };
    for (const base of bases.slice(0, MAX_EXTENDS)) {
      // Only relative paths: a package name resolves through node_modules.
      const target = typeof base === "string" && /^\.\.?(?:[/\\]|$)/.test(base) ? resolveFrom(path, base) : null;
      const found = target === null ? null : [target, `${target}.json`].find((p) => json(p));
      const inherited = found ? effective(found, open) : { complete: false };
      result.complete &&= inherited.complete;
      take(inherited);
    }
    take({ ...(isObject(file.value.compilerOptions) ? file.value.compilerOptions : {}), files: file.value.files, include: file.value.include });
    open.delete(path);
    merged.set(path, result);
    return result;
  }

  /** @returns {TsConfig & { id?: string }} */
  function load(path) {
    const file = json(path);
    if (!file) return { readable: false, complete: false, composite: false, incremental: false, solution: false, empty: false, references: [], badReferences: 0 };
    const { composite, incremental, files, include, complete } = effective(path, new Set());
    const listed = Array.isArray(file.value.references) ? file.value.references : [];
    const references = [];
    let badReferences = 0;
    for (const entry of listed) {
      const target = typeof entry?.path === "string" ? resolveFrom(path, entry.path) : null;
      if (target === null) badReferences++;
      // A reference names a config file, or the directory that holds a tsconfig.json.
      else references.push(target.endsWith(".json") ? target : posix.join(target, "tsconfig.json"));
    }
    // `files: []` (or `include: []`) with nothing else to compile. An empty list
    // inherited from a base doesn't make a config a solution.
    const none = (list) => list === undefined || (Array.isArray(list) && list.length === 0);
    const emptied = [file.value.files, file.value.include].some((list) => Array.isArray(list) && list.length === 0);
    const compilesNothing = emptied && none(files) && none(include);
    return {
      readable: true,
      id: file.id,
      complete,
      composite: composite === true,
      incremental: incremental === true,
      solution: compilesNothing && listed.length > 0,
      empty: compilesNothing && listed.length === 0,
      references,
      badReferences,
    };
  }

  /**
   * The projects a solution-style config leads to, through nested solutions.
   * `check` can be type-checked on their own. A project that references others
   * can't: without their built output tsc fails (TS6305) on imports from them.
   * @param {string} path  A solution-style config.
   */
  function solutionProjects(path) {
    const check = []; // { path, id, composite, complete }
    const seen = new Set([path]);
    const skipped = { references: [], unreadable: [], outside: 0, tooMany: false };
    const queue = [path];
    for (let i = 0; i < queue.length; i++) {
      const config = load(queue[i]);
      if (i > 0) {
        if (!config.readable) skipped.unreadable.push(queue[i]);
        else if (!config.solution && config.references.length + config.badReferences > 0) skipped.references.push(queue[i]);
        else if (!config.solution && !config.empty) check.push({ path: queue[i], id: config.id, composite: config.composite, complete: config.complete });
      }
      if (!config.solution) continue;
      skipped.outside += config.badReferences;
      for (const next of config.references) {
        if (seen.has(next)) continue;
        if (seen.size > MAX_CONFIGS) {
          skipped.tooMany = true;
          break;
        }
        seen.add(next);
        queue.push(next);
      }
    }
    return { check, skipped, limit: MAX_CONFIGS };
  }

  return { load, solutionProjects };
}

/** `target`, relative to the directory of `from`, as a root-relative path; null when it leaves the root. */
function resolveFrom(from, target) {
  const clean = target.replaceAll("\\", "/");
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.includes("\0")) return null;
  const joined = posix.join(posix.dirname(from), clean).replace(/(?<=[^/])\/$/, "");
  return joined === ".." || joined.startsWith("../") ? null : joined;
}

/** A tsconfig's JSON: comments and trailing commas are allowed. Undefined when it doesn't parse. */
export function parseJsonc(text) {
  try {
    return JSON.parse(dropTrailingCommas(dropComments(text.replace(/^\uFEFF/, ""))));
  } catch {
    return undefined;
  }
}

/** The index just past the string that opens at `from`. */
function afterString(text, from) {
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

/** `text` with each comment replaced by a space; an unclosed block comment runs to the end. */
function dropComments(text) {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] === '"') {
      i = afterString(text, i);
      continue;
    }
    const line = text[i] === "/" && text[i + 1] === "/";
    if (!line && !(text[i] === "/" && text[i + 1] === "*")) {
      i++;
      continue;
    }
    const close = text.indexOf(line ? "\n" : "*/", i + 2);
    out += `${text.slice(from, i)} `;
    i = from = close === -1 ? text.length : close + (line ? 0 : 2);
  }
  return out + text.slice(from);
}

function dropTrailingCommas(text) {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] === '"') {
      i = afterString(text, i);
      continue;
    }
    if (text[i] === ",") {
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] === "}" || text[next] === "]") {
        out += text.slice(from, i);
        from = i + 1;
      }
    }
    i++;
  }
  return out + text.slice(from);
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
