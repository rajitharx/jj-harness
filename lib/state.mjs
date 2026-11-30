// The harness's local, uncommitted state directory: <root>/.harness/state/.
// Owned here so every writer (verify-gate, metrics, passes) creates it the same
// way, and so the two append-only logs rotate the same way.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STATE_DIR = join(".harness", "state");

/**
 * Create the state directory if needed and keep it out of the consumer's
 * commits (a self-ignoring .gitignore), even when the directory already existed.
 * Throws when it can't be created; callers decide how to fail open.
 * @param {string} root
 * @returns {string} Absolute path of the directory.
 */
export function ensureStateDir(root) {
  const dir = join(root, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  return dir;
}

/**
 * Append `line` (without its newline) to a log. When the file is over
 * `maxBytes` before the append, only the newest half of its lines is kept
 * (temp file + rename). Throws; callers decide how to fail open.
 * @param {string} file
 * @param {string} line
 * @param {number} maxBytes
 */
export function appendRotating(file, line, maxBytes) {
  rotate(file, maxBytes);
  appendFileSync(file, `${line}\n`);
}

function rotate(file, maxBytes) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return; // No file yet.
  }
  if (size <= maxBytes) return;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const kept = lines.slice(Math.floor(lines.length / 2));
    writeFileSync(tmp, kept.length ? `${kept.join("\n")}\n` : "");
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
