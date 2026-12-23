import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startDaemon, type RunningDaemon } from "../src/daemon/server.js";
import {
  usageCountDay,
  type UsageCountPayload,
} from "../src/daemon/usage-count.js";
import { openStorage } from "../src/storage/index.js";
import { DatabaseSync } from "../src/storage/sqlite.js";
import {
  makeTempRoot,
  registerCleanup,
  runCleanups,
} from "./support/cleanup.js";
import {
  callDaemon,
  DAEMON_SUITE,
  listenOnFreePort,
  waitFor,
} from "./support/daemon.js";
import {
  sequencedHookEnvelope,
  sessionStartEvent,
  transcriptUserLine,
} from "./support/events.js";
import { seedSession } from "./support/seed.js";

// The daily usage count, end to end through a real daemon:
// a first session on a new install is counted when its
// Claude Code version is recorded — the follower notes the
// version from the session's transcript — without waiting
// for the hourly try the daemon's idle stop would beat.
// A slow or refusing collector changes nothing about the
// recording or the shutdown, and the day still gets one
// report at most.

afterEach(async () => {
  vi.unstubAllEnvs();
  await runCleanups();
});

interface ReceivedCount {
  at: number;
  payload: UsageCountPayload;
}

/** A stand-in collector on a local port, recording what lands. */
async function startCollector(
  behaviour: "answer" | "slow",
): Promise<{ url: string; received: ReceivedCount[] }> {
  const received: ReceivedCount[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      received.push({
        at: Date.now(),
        payload: JSON.parse(body) as UsageCountPayload,
      });
      if (behaviour === "answer") {
        response.writeHead(204);
        response.end();
      }
      // Slow: the answer never comes. The send's own timeout
      // ends it, the way a stalled collector would in the wild.
    });
  });
  const port = await listenOnFreePort(server);
  registerCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolvePromise) =>
      server.close(() => resolvePromise()),
    );
  });
  return { url: `http://127.0.0.1:${port}/v1/count`, received };
}

/** Start a daemon whose count goes to the stand-in collector,
 * with no Claude Code transcripts to import but the test's own. */
async function startCountedDaemon(parts: {
  root: string;
  dataDir: string;
  collectorUrl: string;
  idleMs: number;
}): Promise<RunningDaemon> {
  const configDir = join(parts.root, "claude-config");
  mkdirSync(configDir, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  vi.stubEnv("FLIGHTPATH_USAGE_URL", parts.collectorUrl);
  const daemon = await startDaemon({
    dataDir: parts.dataDir,
    version: "1.2.3",
    idleMs: parts.idleMs,
  });
  if (daemon === null) {
    throw new Error("the daemon did not start");
  }
  return daemon;
}

function daemonToken(dataDir: string): string {
  return readFileSync(join(dataDir, "token"), "utf8").trim();
}

/** One session's start, with the transcript it will be followed on. */
async function postSessionStart(
  daemon: RunningDaemon,
  token: string,
  sessionId: string,
  transcriptPath: string,
): Promise<void> {
  const body = sequencedHookEnvelope(
    "count",
    sessionStartEvent("startup", sessionId, {
      transcript_path: transcriptPath,
    }),
  );
  const reply = await callDaemon(daemon.port, {
    method: "POST",
    path: "/events/hook",
    token,
    body,
  });
  expect(reply.status).toBe(204);
}

/** A transcript whose one entry carries the session's version. */
function writeTranscript(
  root: string,
  sessionId: string,
  version: string,
): string {
  const path = join(root, `${sessionId}.jsonl`);
  writeFileSync(
    path,
    transcriptUserLine(Date.now(), { sessionId, version }) + "\n",
  );
  return path;
}

async function daemonIsDown(daemon: RunningDaemon): Promise<boolean> {
  try {
    await callDaemon(daemon.port, { method: "GET", path: "/health" });
    return false;
  } catch {
    return true;
  }
}

describe("the usage count from a running daemon", DAEMON_SUITE, () => {
  it("counts a first session when its version is recorded, before the idle stop", async () => {
    const root = makeTempRoot("flightpath-count-first-");
    const dataDir = join(root, "data");
    const collector = await startCollector("answer");
    const daemon = await startCountedDaemon({
      root,
      dataDir,
      collectorUrl: collector.url,
      idleMs: 2_000,
    });
    const token = daemonToken(dataDir);
    // The start try has already run: no version is recorded
    // yet on a new install, so nothing has been sent.
    expect(collector.received).toHaveLength(0);

    const transcript = writeTranscript(root, "s-first", "2.1.999");
    await postSessionStart(daemon, token, "s-first", transcript);

    await waitFor(() => collector.received.length === 1, 10_000);
    const report = collector.received[0];
    if (report === undefined) throw new Error("no report arrived");
    expect(report.payload.claude_code_version).toBe("2.1.999");
    expect(report.payload.flightpath_version).toBe("1.2.3");
    expect(report.payload.day).toBe(usageCountDay(Date.now()));
    expect(report.payload.install_id).toBe(
      readFileSync(join(dataDir, "install-id"), "utf8").trim(),
    );
    // The report went out while the daemon was still up.
    expect(await daemonIsDown(daemon)).toBe(false);

    // The idle stop still comes, and no second report follows it.
    await waitFor(() => daemonIsDown(daemon), 15_000);
    expect(collector.received).toHaveLength(1);
  });

  it("records and stops the same when the collector is slow", async () => {
    const root = makeTempRoot("flightpath-count-slow-");
    const dataDir = join(root, "data");
    const collector = await startCollector("slow");
    const daemon = await startCountedDaemon({
      root,
      dataDir,
      collectorUrl: collector.url,
      idleMs: 2_000,
    });
    const token = daemonToken(dataDir);

    const transcript = writeTranscript(root, "s-slow", "2.1.999");
    await postSessionStart(daemon, token, "s-slow", transcript);

    // The send was attempted: the report reached the collector
    // and the day's marker is written, answer or no answer.
    await waitFor(() => collector.received.length === 1, 10_000);
    await waitFor(() => existsSync(join(dataDir, "usage-count-day")), 10_000);

    // The session is recorded as usual.
    const list = await callDaemon(daemon.port, {
      method: "GET",
      path: "/api/sessions",
      token,
    });
    expect(list.status).toBe(200);
    const sessions = (JSON.parse(list.body) as { sessions: { id: string }[] })
      .sessions;
    expect(sessions.map((session) => session.id)).toContain("s-slow");

    // And the daemon still stops at its idle limit, without
    // waiting for the answer that never comes.
    await waitFor(() => daemonIsDown(daemon), 15_000);
    expect(collector.received).toHaveLength(1);
  });

  it("sends nothing more for a second session that day", async () => {
    const root = makeTempRoot("flightpath-count-second-");
    const dataDir = join(root, "data");
    const collector = await startCollector("answer");
    const daemon = await startCountedDaemon({
      root,
      dataDir,
      collectorUrl: collector.url,
      idleMs: 60_000,
    });
    const token = daemonToken(dataDir);
    try {
      const first = writeTranscript(root, "s-one", "2.1.999");
      await postSessionStart(daemon, token, "s-one", first);
      await waitFor(() => collector.received.length === 1, 10_000);

      const second = writeTranscript(root, "s-two", "2.1.999");
      await postSessionStart(daemon, token, "s-two", second);
      // The second session's recording is given its moment to
      // try — the follow, and a re-follow tick — and the day's
      // one report is still the only one.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_500));
      expect(collector.received).toHaveLength(1);
    } finally {
      await daemon.shutdown("signal");
    }
  });

  it("sends at start when a version is already recorded", async () => {
    const root = makeTempRoot("flightpath-count-known-");
    const dataDir = join(root, "data");
    // An install that already ran: a session with its Claude
    // Code version recorded, from before this daemon started.
    const storage = openStorage({ dataDir });
    const db = new DatabaseSync(storage.dbPath);
    const now = Date.now();
    seedSession(db, {
      id: "s-earlier",
      firstSeenAt: now - 60_000,
      lastSeenAt: now - 30_000,
    });
    db.prepare(
      "INSERT INTO session_conditions (session_id, claude_code_version, updated_at) VALUES (?, ?, ?)",
    ).run("s-earlier", "2.1.988", now - 30_000);
    db.close();
    storage.close();

    const collector = await startCollector("answer");
    const daemon = await startCountedDaemon({
      root,
      dataDir,
      collectorUrl: collector.url,
      idleMs: 60_000,
    });
    try {
      // No new session arrives: the start try sends, as it
      // always has when a version is on record.
      await waitFor(() => collector.received.length === 1, 10_000);
      expect(collector.received[0]?.payload.claude_code_version).toBe(
        "2.1.988",
      );
    } finally {
      await daemon.shutdown("signal");
    }
  });
});
