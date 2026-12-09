import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildUsageCountPayload,
  createUsageCount,
  installId,
  usageCountDay,
  usageCountUrl,
  type UsageCountPayload,
} from "../src/daemon/usage-count.js";
import { openStorage } from "../src/storage/index.js";
import { DatabaseSync } from "../src/storage/sqlite.js";
import { makeTempRoot, runCleanups } from "./support/cleanup.js";
import { seedSession } from "./support/seed.js";

// The anonymous usage count: exactly the listed
// fields, at most once a day, silent when the collector fails
// or is slow, and an install ID that survives restarts but is
// new when the data folder is deleted.

afterEach(async () => {
  await runCleanups();
});

const DAY_ONE = Date.UTC(2026, 10, 29, 12, 0, 0);
const DAY_TWO = Date.UTC(2026, 10, 30, 12, 0, 0);

function stubStorage(version: string | null) {
  return { latestClaudeCodeVersion: () => version };
}

describe("usageCountDay", () => {
  it("is the UTC day, rolling over at UTC midnight", () => {
    expect(usageCountDay(Date.UTC(2026, 10, 29, 23, 59, 59))).toBe(
      "2026-11-29",
    );
    expect(usageCountDay(Date.UTC(2026, 10, 30, 0, 0, 1))).toBe("2026-11-30");
  });
});

describe("buildUsageCountPayload", () => {
  it("holds exactly the listed fields, and no others", () => {
    const payload = buildUsageCountPayload({
      installId: "install-1",
      day: "2026-11-29",
      flightpathVersion: "1.1.0",
      claudeCodeVersion: "2.1.332",
      os: "darwin",
      chip: "arm64",
    });
    expect(Object.keys(payload).sort()).toEqual([
      "chip",
      "claude_code_version",
      "day",
      "flightpath_version",
      "install_id",
      "os",
    ]);
    expect(payload).toEqual({
      install_id: "install-1",
      day: "2026-11-29",
      flightpath_version: "1.1.0",
      claude_code_version: "2.1.332",
      os: "darwin",
      chip: "arm64",
    });
  });
});

describe("installId", () => {
  it("is made once, kept in the data folder, and survives restarts", () => {
    const dataDir = makeTempRoot("flightpath-usage-id-");
    const first = installId(dataDir);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(readFileSync(join(dataDir, "install-id"), "utf8").trim()).toBe(
      first,
    );
    expect(installId(dataDir)).toBe(first);
  });

  it("is new for a new data folder", () => {
    const one = makeTempRoot("flightpath-usage-one-");
    const two = makeTempRoot("flightpath-usage-two-");
    expect(installId(one)).not.toBe(installId(two));
  });
});

describe("usageCountUrl", () => {
  it("is the collector's address by default", () => {
    expect(usageCountUrl({})).toBe(
      "https://usage-count.dklabsdev.workers.dev/v1/count",
    );
  });

  it("follows FLIGHTPATH_USAGE_URL when it is set", () => {
    expect(
      usageCountUrl({ FLIGHTPATH_USAGE_URL: "https://example.test/x" }),
    ).toBe("https://example.test/x");
    expect(usageCountUrl({ FLIGHTPATH_USAGE_URL: "" })).toBe(
      "https://usage-count.dklabsdev.workers.dev/v1/count",
    );
  });

  it("sends to the override address when no url is injected", async () => {
    const dataDir = makeTempRoot("flightpath-usage-env-");
    const sent: string[] = [];
    const saved = process.env.FLIGHTPATH_USAGE_URL;
    process.env.FLIGHTPATH_USAGE_URL = "https://override.test/v1/count";
    try {
      const count = createUsageCount({
        dataDir,
        storage: stubStorage("2.1.332"),
        version: "1.1.0",
        now: () => DAY_ONE,
        os: "darwin",
        chip: "arm64",
        post: async (url) => {
          sent.push(url);
        },
      });
      expect(await count.runOnce()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.FLIGHTPATH_USAGE_URL;
      else process.env.FLIGHTPATH_USAGE_URL = saved;
    }
    expect(sent).toEqual(["https://override.test/v1/count"]);
  });
});

describe("createUsageCount", () => {
  function harness(now: () => number) {
    const dataDir = makeTempRoot("flightpath-usage-count-");
    const sent: { url: string; payload: UsageCountPayload }[] = [];
    const count = createUsageCount({
      dataDir,
      storage: stubStorage("2.1.332"),
      version: "1.1.0",
      now,
      os: "darwin",
      chip: "arm64",
      url: "https://collector.test/v1/count",
      post: async (url, payload) => {
        sent.push({ url, payload });
      },
    });
    return { dataDir, sent, count };
  }

  it("sends the day's count once, with the exact payload", async () => {
    const { dataDir, sent, count } = harness(() => DAY_ONE);
    expect(await count.runOnce()).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://collector.test/v1/count");
    expect(sent[0]?.payload).toEqual({
      install_id: installId(dataDir),
      day: "2026-11-29",
      flightpath_version: "1.1.0",
      claude_code_version: "2.1.332",
      os: "darwin",
      chip: "arm64",
    });
  });

  it("sends at most once a day, across restarts too", async () => {
    let now = DAY_ONE;
    const { dataDir, sent, count } = harness(() => now);
    expect(await count.runOnce()).toBe(true);
    expect(await count.runOnce()).toBe(false);
    // A new instance over the same folder (a daemon restart)
    // reads the marker and does not send again.
    const restarted = createUsageCount({
      dataDir,
      storage: stubStorage("2.1.332"),
      version: "1.1.0",
      now: () => now,
      os: "darwin",
      chip: "arm64",
      url: "https://collector.test/v1/count",
      post: async (url, payload) => {
        sent.push({ url, payload });
      },
    });
    expect(await restarted.runOnce()).toBe(false);
    expect(sent).toHaveLength(1);
    now = DAY_TWO;
    expect(await restarted.runOnce()).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload.day).toBe("2026-11-30");
  });

  it("sends nothing while no Claude Code version has been recorded, then sends once one is", async () => {
    const dataDir = makeTempRoot("flightpath-usage-noversion-");
    let version: string | null = null;
    const sent: UsageCountPayload[] = [];
    const count = createUsageCount({
      dataDir,
      storage: { latestClaudeCodeVersion: () => version },
      version: "1.1.0",
      now: () => DAY_ONE,
      os: "linux",
      chip: "x64",
      url: "https://collector.test/v1/count",
      post: async (_url, payload) => {
        sent.push(payload);
      },
    });
    expect(await count.runOnce()).toBe(false);
    expect(sent).toHaveLength(0);
    // The skipped day is not marked: once a session records a
    // version, the same day's count still goes out.
    version = "2.1.332";
    expect(await count.runOnce()).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.claude_code_version).toBe("2.1.332");
  });

  it("swallows a failing collector and does not retry that day", async () => {
    const dataDir = makeTempRoot("flightpath-usage-fail-");
    let attempts = 0;
    const count = createUsageCount({
      dataDir,
      storage: stubStorage("2.1.332"),
      version: "1.1.0",
      now: () => DAY_ONE,
      os: "linux",
      chip: "x64",
      url: "https://collector.test/v1/count",
      post: async () => {
        attempts += 1;
        throw new Error("connection refused");
      },
    });
    expect(await count.runOnce()).toBe(true);
    expect(await count.runOnce()).toBe(false);
    expect(attempts).toBe(1);
  });

  it("gives up on a slow collector within the timeout and carries on", async () => {
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(204);
        response.end();
      }, 5000);
    });
    await new Promise<void>((resolvePromise) =>
      server.listen(0, "127.0.0.1", resolvePromise),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("no test server address");
    }
    try {
      const dataDir = makeTempRoot("flightpath-usage-slow-");
      const count = createUsageCount({
        dataDir,
        storage: stubStorage("2.1.332"),
        version: "1.1.0",
        now: () => DAY_ONE,
        os: "linux",
        chip: "x64",
        url: `http://127.0.0.1:${address.port}/v1/count`,
      });
      const started = Date.now();
      expect(await count.runOnce()).toBe(true);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(await count.runOnce()).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolvePromise) =>
        server.close(() => resolvePromise()),
      );
    }
  }, 15_000);
});

describe("latestClaudeCodeVersion", () => {
  it("is null until a session records one, then the most recent", () => {
    const dataDir = makeTempRoot("flightpath-usage-version-");
    const storage = openStorage({ dataDir });
    expect(storage.latestClaudeCodeVersion()).toBeNull();
    const db = new DatabaseSync(storage.dbPath);
    seedSession(db, { id: "sess-old", firstSeenAt: 1, lastSeenAt: 2 });
    seedSession(db, { id: "sess-new", firstSeenAt: 3, lastSeenAt: 4 });
    db.prepare(
      "INSERT INTO session_conditions (session_id, claude_code_version, updated_at) VALUES (?, ?, ?)",
    ).run("sess-old", "2.0.0", 100);
    db.prepare(
      "INSERT INTO session_conditions (session_id, claude_code_version, updated_at) VALUES (?, ?, ?)",
    ).run("sess-new", "2.1.332", 200);
    db.close();
    expect(storage.latestClaudeCodeVersion()).toBe("2.1.332");
    storage.close();
  });
});
