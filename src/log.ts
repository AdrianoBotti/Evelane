import { appendFileSync, renameSync, statSync, unlinkSync } from "node:fs";

export type Logger = (level: string, msg: string) => void;

// Writes timestamped lines to the console and the log file; without a file it
// is silent (tests).
// The log file is rotated by size: when a line would take it past
// LOG_MAX_BYTES it becomes evelane.log.1 (the previous .1 becomes .2, and so
// on), keeping LOG_KEEP old files.
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 2;

function rotateLog(logFile: string, keep: number) {
  try {
    unlinkSync(`${logFile}.${keep}`);
  } catch {
    // none yet
  }
  for (let i = keep - 1; i >= 1; i--) {
    try {
      renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
    } catch {
      // none yet
    }
  }
  renameSync(logFile, `${logFile}.1`);
}

export function createLogger(
  logFile: string | null,
  opts: { maxBytes?: number; keep?: number } = {},
): (level: string, msg: string) => void {
  const { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = opts;
  return (level, msg) => {
    if (!logFile) return;
    const line = `${new Date().toISOString()} [${level}] ${msg}\n`;
    console.log(line.trimEnd());
    try {
      // Sized on every line: the server and main.ts each have a logger on the file.
      let size = 0;
      try {
        size = statSync(logFile).size;
      } catch {
        // no file yet
      }
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) rotateLog(logFile, keep);
      appendFileSync(logFile, line);
    } catch {
      // ignore logging failures
    }
  };
}
