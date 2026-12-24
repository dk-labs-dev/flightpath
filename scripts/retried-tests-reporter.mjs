// Vitest reporter for CI: writes the full name of every test that
// passed only after a retry to the file named by the
// FLIGHTPATH_RETRIED_TESTS_FILE environment variable, one Markdown
// list item per test. The workflow appends that file to the job
// summary, so a flaky test is named in the open instead of hidden
// by its retry. With the variable unset the reporter writes nothing.

import { appendFileSync } from "node:fs";
import process from "node:process";

export default class RetriedTestsReporter {
  #retried = [];

  onTestCaseResult(testCase) {
    if (testCase.result()?.state !== "passed") {
      return;
    }
    if ((testCase.diagnostic()?.retryCount ?? 0) === 0) {
      return;
    }
    this.#retried.push(
      `- ${testCase.module.relativeModuleId} > ${testCase.fullName}`,
    );
  }

  onTestRunEnd() {
    const out = process.env.FLIGHTPATH_RETRIED_TESTS_FILE;
    if (!out || this.#retried.length === 0) {
      return;
    }
    appendFileSync(out, `${this.#retried.join("\n")}\n`);
  }
}
