// The anonymous usage count: once a day, the daemon tells the
// collector that this install exists: a random install ID, the
// day, the two versions, the OS and the chip, and nothing else
// (docs/anonymous-usage.md). On by default, no off switch;
// a failure is silent and not retried until the next day.
// The count is sent only when a Claude Code version has been
// recorded: with no version to report, nothing is sent. It is
// also tried when a session's version is recorded.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { arch, platform } from "node:os";
import { join } from "node:path";

/** Where the daily count goes: the collector's address. */
const USAGE_COUNT_URL = "https://usage-count.dklabsdev.workers.dev/v1/count";

/**
 * The address the count goes to. Test installs can point the
 * count elsewhere with the FLIGHTPATH_USAGE_URL environment
 * variable; nothing else reads it.
 */
export function usageCountUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.FLIGHTPATH_USAGE_URL;
  return override && override.length > 0 ? override : USAGE_COUNT_URL;
}
export const USAGE_COUNT_INTERVAL_MS = 60 * 60 * 1000;
const USAGE_COUNT_TIMEOUT_MS = 2000;

const INSTALL_ID_FILE = "install-id";
const LAST_COUNT_FILE = "usage-count-day";

/** The slice of storage the count reads. */
export interface UsageCountStorage {
  latestClaudeCodeVersion(): string | null;
}

export interface UsageCountPayload {
  install_id: string;
  day: string;
  flightpath_version: string;
  claude_code_version: string;
  os: string;
  chip: string;
}

/** The UTC day a timestamp falls on, as YYYY-MM-DD. */
export function usageCountDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** The install's random ID, kept in the data folder beside the
 * token. Never derived from the machine, the user or the
 * account; deleting the data folder makes a new one. */
export function installId(dataDir: string): string {
  const path = join(dataDir, INSTALL_ID_FILE);
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length > 0) return existing;
  }
  const id = randomUUID();
  try {
    writeFileSync(path, `${id}\n`, { flag: "wx", mode: 0o600 });
    return id;
  } catch {
    // Another process wrote it first, or the folder is not
    // writable: read back what is there, else use the fresh ID.
    try {
      const written = readFileSync(path, "utf8").trim();
      return written.length > 0 ? written : id;
    } catch {
      return id;
    }
  }
}

/** The count's payload: these fields, and no others. The Claude
 * Code version is a real recorded one; the caller does not build
 * a payload at all when none has been recorded. */
export function buildUsageCountPayload(parts: {
  installId: string;
  day: string;
  flightpathVersion: string;
  claudeCodeVersion: string;
  os: string;
  chip: string;
}): UsageCountPayload {
  return {
    install_id: parts.installId,
    day: parts.day,
    flightpath_version: parts.flightpathVersion,
    claude_code_version: parts.claudeCodeVersion,
    os: parts.os,
    chip: parts.chip,
  };
}

type Post = (url: string, payload: UsageCountPayload) => Promise<void>;

/** The real send: one POST, two seconds at most, no retries.
 * A plain request, destroyed at the deadline: an aborted fetch
 * can leave its connection open, and a stalled send must never
 * hold the daemon open when it is time to exit. */
const postUsageCount: Post = (url, payload) =>
  new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const request = url.startsWith("http:") ? httpRequest : httpsRequest;
    function settle(): void {
      clearTimeout(timer);
      resolve();
    }
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        response.resume();
        response.on("end", settle);
        response.on("error", settle);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      settle();
    }, USAGE_COUNT_TIMEOUT_MS);
    timer.unref();
    req.on("error", settle);
    req.end(body);
  });

export interface UsageCount {
  /** Send today's count when not yet attempted; say whether a
   * send was attempted. The attempt is the day's only one. */
  runOnce(): Promise<boolean>;
}

export function createUsageCount(options: {
  dataDir: string;
  storage: UsageCountStorage;
  version: string;
  /** An injected clock, platform and sender, for tests. */
  now?: () => number;
  os?: string;
  chip?: string;
  url?: string;
  post?: Post;
}): UsageCount {
  const now = options.now ?? Date.now;
  const post = options.post ?? postUsageCount;
  const url = options.url ?? usageCountUrl();
  const markerPath = join(options.dataDir, LAST_COUNT_FILE);
  // The day this process last attempted, kept in memory too, so
  // an unwritable folder cannot turn the check into a retry loop.
  let attemptedDay: string | null = null;
  return {
    runOnce: async () => {
      const day = usageCountDay(now());
      // No Claude Code version recorded yet: the count is not
      // sent. The day is not marked, so a later check today can
      // still send once a session records a version.
      const claudeCodeVersion = options.storage.latestClaudeCodeVersion();
      if (claudeCodeVersion === null || claudeCodeVersion.length === 0) {
        return false;
      }
      if (attemptedDay === day) return false;
      if (attemptedDay === null) {
        try {
          if (readFileSync(markerPath, "utf8").trim() === day) {
            attemptedDay = day;
            return false;
          }
        } catch {
          // No marker yet: the count has never been attempted.
        }
      }
      // The day is marked before the send, so a failed or
      // interrupted attempt is not retried until tomorrow.
      attemptedDay = day;
      try {
        writeFileSync(markerPath, `${day}\n`, { mode: 0o600 });
      } catch {
        // The in-memory day above still holds for this process.
      }
      const payload = buildUsageCountPayload({
        installId: installId(options.dataDir),
        day,
        flightpathVersion: options.version,
        claudeCodeVersion,
        os: options.os ?? platform(),
        chip: options.chip ?? arch(),
      });
      try {
        await post(url, payload);
      } catch {
        // Silent by design: the next attempt is tomorrow's.
      }
      return true;
    },
  };
}
