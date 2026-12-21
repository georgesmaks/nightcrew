import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/exec.ts";
import { analyze, qualityGate } from "../src/sonar.ts";

vi.mock("../src/exec.ts", () => ({ run: vi.fn() }));

const cfg = { token: "test-token", organization: "acme", host: "https://sonar.invalid", timeoutMs: 10_000 };
const input = { repo: "acme/calc", dir: "/fixture", branch: "nightcrew/issue-1", changedFiles: ["src/math.ts"] };
const scannerResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
const fetchStub = vi.fn<typeof fetch>();
const condition = { status: "ERROR", metricKey: "new_coverage", actualValue: "50.5", comparator: "LT", errorThreshold: "80" };

beforeEach(() => {
  fetchStub.mockReset();
  vi.stubGlobal("fetch", fetchStub);
  vi.mocked(run).mockReset().mockResolvedValue(scannerResult);
});
afterEach(() => vi.unstubAllGlobals());

describe("Sonar quality gate", () => {
  it("reports only failed conditions and preserves unfamiliar comparisons and missing values", async () => {
    fetchStub.mockResolvedValue(Response.json({ projectStatus: { status: "ERROR", conditions: [
      condition,
      { status: "OK", metricKey: "new_duplicated_lines_density", actualValue: "0", comparator: "GT", errorThreshold: "3" },
      { status: "ERROR", metricKey: "new_issues", comparator: "CUSTOM", errorThreshold: "1" },
      { status: "ERROR", metricKey: "new_reliability_rating", actualValue: "2" }
    ] } }));
    expect(await qualityGate(cfg, "acme_calc", input.branch)).toEqual({ status: "ERROR", failed: [
      "new_coverage is 50.5 (fails when < 80)", "new_issues is ? (fails when CUSTOM 1)",
      expect.stringContaining("new_reliability_rating is 2")
    ] });
    expect(fetchStub).toHaveBeenCalledWith(
      "https://sonar.invalid/api/qualitygates/project_status?projectKey=acme_calc&branch=nightcrew%2Fissue-1",
      expect.objectContaining({ headers: { Authorization: "Bearer test-token" } })
    );
  });

  it("accepts a main-branch gate response without condition details", async () => {
    fetchStub.mockResolvedValue(Response.json({ projectStatus: { status: "OK" } }));
    expect(await qualityGate(cfg, "acme_calc", null)).toEqual({ status: "OK", failed: [] });
    expect(String(fetchStub.mock.calls[0]?.[0])).toBe("https://sonar.invalid/api/qualitygates/project_status?projectKey=acme_calc");
  });
});

describe("Sonar analysis", () => {
  it("distinguishes a scanner's failed gate from a failed scan and returns actionable details", async () => {
    vi.mocked(run).mockResolvedValueOnce({ ...scannerResult, code: 1, stdout: "QUALITY GATE STATUS: FAILED" });
    fetchStub.mockImplementation(async (url) => {
      if (String(url).includes("/qualitygates/")) return Response.json({ projectStatus: { status: "ERROR", conditions: [condition] } });
      return Response.json({ issues: [
        { key: "in", rule: "typescript:S1", severity: "MAJOR", component: "acme_calc:src/math.ts", message: "Improve this code" },
        { key: "out", rule: "typescript:S2", component: "acme_calc:src/other.ts", message: "Not part of this change" },
        { key: "project", rule: "typescript:S3", component: "acme_calc", message: "Not attached to a file" }
      ] });
    });
    const report = await analyze({ ...cfg, userHome: "/fixture/cache" }, input);
    expect(report).toMatchObject({ status: "analyzed", branch: input.branch, qualityGate: "ERROR", failedConditions: ["new_coverage is 50.5 (fails when < 80)"],
      findingsInChangedFiles: [{ key: "in", file: "src/math.ts", severity: "MAJOR", line: null }], note: null });
    const [command, args, options] = vi.mocked(run).mock.calls[0]!;
    expect(command).toBe("npx");
    expect(args).toContain("-Dsonar.branch.name=nightcrew/issue-1");
    expect(args.join(" ")).not.toContain(cfg.token);
    expect(options.env).toMatchObject({ SONAR_USER_HOME: "/fixture/cache", SONAR_TOKEN: cfg.token });
  });

  it("reports a successful main scan without sending a branch flag", async () => {
    fetchStub.mockImplementation(async (url) => String(url).includes("/qualitygates/")
      ? Response.json({ projectStatus: { status: "OK" } })
      : Response.json({ issues: [] }));
    expect(await analyze(cfg, { ...input, branch: null })).toMatchObject({
      status: "analyzed", qualityGate: "OK", failedConditions: [], findingsInChangedFiles: [],
      dashboardUrl: "https://sonar.invalid/project/overview?id=acme_calc"
    });
    expect(vi.mocked(run).mock.calls[0]?.[1].some((arg) => arg.startsWith("-Dsonar.branch.name="))).toBe(false);
  });

  it.each([
    { mode: "branch not supported", stdout: "", stderr: "You are not allowed to access data from non main branches", timedOut: false,
      note: "SonarQube Cloud: this organization's plan does not allow analysis of non-main branches; scanner exited 1" },
    { mode: "timeout before stderr", stdout: "no response", stderr: "", timedOut: true, note: "scanner exited 1 (timeout): no response" }
  ])("preserves the scanner diagnostic when analysis fails: $mode", async ({ stdout, stderr, timedOut, note }) => {
    vi.mocked(run).mockResolvedValueOnce({ ...scannerResult, code: 1, stdout, stderr, timedOut });
    const report = await analyze(cfg, input);
    expect(report).toMatchObject({ status: "failed", qualityGate: null, findingsInChangedFiles: [] });
    expect(report.note).toContain(note);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("reports inability to read the gate after the scanner completes", async () => {
    fetchStub.mockImplementation(async (url) => String(url).includes("/qualitygates/")
      ? new Response("temporarily unavailable", { status: 503 })
      : Response.json({ issues: [] }));
    expect(await analyze(cfg, { ...input, branch: null })).toMatchObject({ status: "failed", qualityGate: null,
      note: "SonarQube GET /api/qualitygates/project_status failed: 503 temporarily unavailable" });
  });
});
