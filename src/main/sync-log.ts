import { app } from "electron";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Sync client's own log file in `userData`, matching `bot-log.ts`.
 * Every turn is logged (success and failure), rotated above 256 KB.
 * Never log the sync token here.
 */

const LOG_NAME = "argos-sync.log";
const MAX_BYTES = 256 * 1024;
const KEEP_BYTES = 128 * 1024;

const logPath = (): string => join(app.getPath("userData"), LOG_NAME);

function rotate(path: string): void {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return;
  }
  if (size <= MAX_BYTES) return;
  const text = readFileSync(path, "utf8");
  const kept = text.slice(-KEEP_BYTES);
  const firstBreak = kept.indexOf("\n");
  writeFileSync(path, firstBreak === -1 ? kept : kept.slice(firstBreak + 1), "utf8");
}

/** Appends one timestamped line. Never throws: logging must not break sync. */
export function syncLog(line: string): void {
  try {
    const path = logPath();
    rotate(path);
    appendFileSync(path, `${new Date().toISOString()} ${line}\r\n`, "utf8");
  } catch {
    // Disk full, folder missing, file locked: sync carries on regardless.
  }
}
