import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Read JSON, or undefined if the file does not exist. A damaged file throws: never treat it as empty. */
export function readJson(path: string): unknown {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined;
}

/** For files whose loss does no harm: a missing or damaged one counts as empty. */
export function readLoose<T extends object>(path: string, empty: T): T {
  try {
    const value = readJson(path);
    return value !== null && typeof value === "object" && Array.isArray(value) === Array.isArray(empty) ? (value as T) : empty;
  } catch {
    return empty;
  }
}

/** Replace a file in one step, readable only by this user. */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600); // the mode above is ignored if a stale .tmp exists
  renameSync(tmp, path);
}
