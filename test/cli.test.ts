import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Orchestrator } from "../src/workflow.ts";
import type { SonarReport, TestReport } from "../src/agents/schemas.ts";

const { recheck, getTask } = vi.hoisted(() => ({
  recheck: vi.fn<Orchestrator["recheck"]>(),
  getTask: vi.fn()
}));
vi.mock("../src/workflow.ts", () => ({ Orchestrator: class { recheck = recheck; } }));
vi.mock("../src/wiring.ts", () => ({ createDeps: () => ({ store: { get: getTask } }) }));
vi.mock("../src/log.ts", () => ({ logToFile: vi.fn(), logger: { error: vi.fn() } }));

const task = "acme/calc#1";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-cli-"));
  vi.stubEnv("NIGHTCREW_STATE_DIR", join(root, "state"));
  vi.stubEnv("NIGHTCREW_RUNS_DIR", join(root, "runs"));
  vi.resetModules();
  recheck.mockReset();
  getTask.mockReset().mockReturnValue({ id: task });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function runRecheck(expectedCode: number) {
  // The CLI sets process.exitCode asynchronously. Keep its result separate from Vitest's exit status.
  const cliProcess: NodeJS.Process = Object.create(process, {
    argv: { value: [process.execPath, "nightcrew", "recheck", task] },
    exitCode: { value: undefined, writable: true }
  });
  vi.stubGlobal("process", cliProcess);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await import("../src/cli.ts");
  await vi.waitFor(() => expect(cliProcess.exitCode).toBe(expectedCode));
  expect(getTask).toHaveBeenCalledWith(task);
  expect(recheck).toHaveBeenCalledExactlyOnceWith(task);
  return output.mock.calls.map(([line]) => line);
}

describe("recheck CLI", () => {
  const tests: TestReport = { command: "npm run coverage", ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1, outputTail: "", note: null };

  it("reports iteration findings and a developer fix, then the final gate and approval", async () => {
    const finalSonar: SonarReport = { status: "analyzed", projectKey: "acme_calc", branch: "nightcrew/issue-1", qualityGate: "OK",
      findingsInChangedFiles: [], dashboardUrl: "https://sonar.invalid/project", note: null };
    recheck.mockResolvedValue({ status: "awaiting_publish_approval", review: { approved: true, summary: "Coverage regression addressed", findings: [], checks: [] },
      quality: { converged: true, finalTests: tests, finalSonar, iterations: [
        { iteration: 1, tests: { ...tests, passed: false, exitCode: 1 },
          sonar: { ...finalSonar, qualityGate: "ERROR", findingsInChangedFiles: [
            { key: "i1", rule: "typescript:S1", severity: "MAJOR", type: "CODE_SMELL", file: "src/math.ts", line: 6, message: "Fix this" }
          ] },
          fix: { iteration: 2, summary: "Add test", claimedTestsAdded: ["test/math.test.ts"], filesChanged: ["test/math.test.ts"], diffStat: "1 file changed",
            commit: "abcdef123456", tirion: { ok: true, toolCalls: 1, modelSteps: 1, durationMs: 1, error: null } } },
        { iteration: 2, tests, sonar: finalSonar, fix: null }
      ] } });

    expect(await runRecheck(0)).toEqual([
      `${task}: awaiting_publish_approval`,
      "  iteration 1: tests FAIL, sonar analyzed gate=ERROR findings=typescript:S1@src/math.ts:6 → developer fix abcdef1",
      "  iteration 2: tests PASS, sonar analyzed gate=OK findings=none",
      "  final sonar: analyzed gate=OK https://sonar.invalid/project",
      "  review: approved: Coverage regression addressed"
    ]);
  });

  it("reports that Sonar was not configured without printing a null dashboard URL", async () => {
    const sonar: SonarReport = { status: "not_configured", projectKey: "acme_calc", branch: "nightcrew/issue-1", qualityGate: null,
      findingsInChangedFiles: [], dashboardUrl: null, note: "Sonar was not configured" };
    recheck.mockResolvedValue({ status: "awaiting_publish_approval", review: { approved: true, summary: "Tests pass without static analysis", findings: [], checks: [] },
      quality: { converged: true, finalTests: tests, finalSonar: sonar, iterations: [{ iteration: 1, tests, sonar, fix: null }] } });

    const output = await runRecheck(0);
    expect(output).toContain("  iteration 1: tests PASS, sonar not_configured gate=null findings=none");
    expect(output[2]?.trimEnd()).toBe("  final sonar: not_configured gate=null");
  });

  it("returns failure when the task is still awaiting publish approval but unverified", async () => {
    recheck.mockResolvedValue({ status: "awaiting_publish_approval", reason: "SonarQube analysis unavailable" });
    expect(await runRecheck(1)).toEqual([`${task}: awaiting_publish_approval (SonarQube analysis unavailable)`]);
  });
});
