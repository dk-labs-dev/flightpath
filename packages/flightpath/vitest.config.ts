import process from "node:process";

import { defineConfig } from "vitest/config";

// On CI a failed test is retried once, and the workflow's job
// summary names every test that passed only on that retry, so a
// flaky test stays visible instead of being absorbed silently.
// Local runs never retry — a red test stays red in front of the
// person who can fix it. A test that fails twice still fails. The
// budgets project never retries, on CI either: a wall-clock budget
// that passes only on a second try is drift the numbers are meant
// to show.
const retry = process.env.CI === "true" ? 1 : 0;

// The files whose tests hold wall-clock product budgets —
// acknowledgment times, turn-end medians, the health-notice
// p90, the submit entry's overhead, the steps-lens open and
// scroll times, the tokens lens's open and scroll times, the
// end-of-turn line's run time, the settings port move's
// restart-and-reload time, the stream's acknowledgment p90 and
// capture-pass times. They run in their own project,
// serially, and `pnpm test` runs that project last: a budget
// measured while other suites run measures those suites, so
// budgets are only ever measured with the machine to
// themselves.
const budgetFiles = [
  "test/long-sessions.test.ts",
  "test/recorder-health.test.ts",
  "test/retention.test.ts",
  "test/settings-screen-budget.test.ts",
  "test/steps-lens-browser.test.ts",
  "test/submit-command-budget.test.ts",
  "test/stream-budget.test.ts",
  "test/terminal-line-budget.test.ts",
  "test/tokens-lens-budget.test.ts",
];

// The files that exercise node:sqlite directly, or the warning
// filter that keeps its ExperimentalWarning from the user. The
// storage module's behavior follows the Node release line, so
// these also run on the oldest supported line and on the newest.
// retention.test.ts opens node:sqlite too but holds wall-clock
// budgets, so it stays in `budgets` and runs on the pinned line.
const nodeLineFiles = [
  "test/schema.test.ts",
  "test/storage-warning.test.ts",
  "test/storage.test.ts",
];

export default defineConfig({
  test: {
    // Tests start the real daemon, and the daemon sends its daily
    // usage count to the address this names. Point it at an address
    // that answers nothing, so a test run never counts as usage.
    env: { FLIGHTPATH_USAGE_URL: "http://127.0.0.1:9/v1/count" },
    projects: [
      {
        test: {
          name: "main",
          include: ["test/**/*.test.ts"],
          exclude: budgetFiles,
          retry,
        },
      },
      {
        test: {
          name: "budgets",
          include: budgetFiles,
          fileParallelism: false,
          // One fork as well: fileParallelism: false on its own
          // does not hold these files to one at a time in
          // Vitest 3.2 — run from the command line, the project
          // still starts its files side by side (measured: the
          // files' test times added up to well over the run's
          // wall time). A single fork is what makes the files
          // take turns, so no neighbouring file's daemon shares
          // the processor with a measured run.
          poolOptions: { forks: { singleFork: true } },
          retry: 0,
        },
      },
      {
        test: {
          name: "node-lines",
          include: nodeLineFiles,
          retry,
        },
      },
    ],
  },
});
