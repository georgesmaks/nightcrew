import { z } from "zod";
import { scanSecrets, untrusted } from "../security.ts";
import { detectCommands, runTests } from "../testRunner.ts";
import { diffAgainstBase } from "../workspace.ts";
import { taskInstructions, touchesProtected, type WorkforceDeps } from "./deps.ts";
import { InvestigationSchema, PreparedSchema, QualityReportSchema, ReviewSchema, jsonSchemaOf, type Review } from "./schemas.ts";
import type { AgentDefinition } from "./types.ts";

const TirionReview = z.object({
  approved: z.boolean(),
  summary: z.string(),
  findings: z.array(z.object({ severity: z.enum(["blocker", "major", "minor", "info"]), file: z.string().nullable(), detail: z.string() }))
});

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/;
const BLOCKING_SONAR = /^(BLOCKER|CRITICAL)$/;

/**
 * Scans only the lines a patch adds, per file. A real credential this process holds or a private key
 * blocks anywhere; token-shaped strings block in source files but are surfaced as findings in test
 * files, where fake keys are legitimate fixtures (e.g. tests for the redactor itself).
 */
export function secretCheck(patch: string): { blocking: string[]; fixtures: Array<{ file: string; count: number }> } {
  const added = new Map<string, string[]>();
  let file = "";
  for (const line of patch.split("\n")) {
    const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (header) file = header[1]!;
    else if (line.startsWith("+") && file) added.set(file, [...(added.get(file) ?? []), line.slice(1)]);
  }
  const blocking: string[] = [];
  const fixtures: Array<{ file: string; count: number }> = [];
  for (const [f, lines] of added) {
    const s = scanSecrets(lines.join("\n"));
    if (s.known) blocking.push(`${f}: contains a real credential held by NightCrew`);
    else if (s.privateKey) blocking.push(`${f}: contains a private key`);
    else if (s.tokenShaped && !TEST_PATH.test(f)) blocking.push(`${f}: ${s.tokenShaped} token-shaped string(s) in a non-test file`);
    else if (s.tokenShaped) fixtures.push({ file: f, count: s.tokenShaped });
  }
  return { blocking, fixtures };
}

/** The check that fails when SonarQube could not analyse at all (infrastructure, not a code finding). */
export const SONAR_ANALYSIS_CHECK = "SonarQube analysis";

type ReviewInput = { prepared: z.infer<typeof PreparedSchema>; investigation: z.infer<typeof InvestigationSchema>; quality: z.infer<typeof QualityReportSchema> };

export function createReviewer(deps: WorkforceDeps): AgentDefinition<ReviewInput, Review> {
  return {
    name: "reviewer-agent",
    description: "Independently re-runs the tests, applies hard gates (protected paths, secrets, regression test, SonarQube) and asks a read-only Tirion session to review the diff.",
    capabilities: ["code.review"],
    tools: ["tests:run", "git:diff", "tirion:ask-mode"],
    permissions: ["workspace:read", "process:exec", "model:tirion"],
    constraints: { timeoutMs: deps.config.tirionTimeoutMs + deps.config.testTimeoutMs, maxAttempts: 1, mayModifyFiles: false, requiresApproval: false },
    inputSchema: z.object({ prepared: PreparedSchema, investigation: InvestigationSchema, quality: QualityReportSchema }),
    outputSchema: ReviewSchema,
    async run({ prepared, investigation, quality }, ctx) {
      const ws = prepared.workspace;
      const { protectedPaths } = taskInstructions(deps.store, prepared.taskId);
      const diff = await diffAgainstBase(ws);
      const checks: Review["checks"] = [];
      const findings: Review["findings"] = [];

      checks.push({ name: "non-empty diff", passed: diff.files.length > 0, detail: diff.stat || "no changes" });
      const tests = await runTests(ws.path, detectCommands(ws.path), deps.config.testTimeoutMs, ctx.signal);
      checks.push({ name: "tests pass (re-run by reviewer)", passed: tests.passed, detail: tests.ran ? `${tests.command} exited ${tests.exitCode}${tests.timedOut ? " (timeout)" : ""}` : tests.note ?? "not run" });
      const testFiles = diff.files.filter((f) => TEST_PATH.test(f));
      checks.push({ name: "regression test added or changed", passed: testFiles.length > 0, detail: testFiles.join(", ") || "no test files in the diff" });
      const protectedHits = touchesProtected(diff.files, protectedPaths);
      checks.push({ name: "protected paths untouched", passed: protectedHits.length === 0, detail: protectedHits.join(", ") || `protected: ${protectedPaths.join(", ") || "none"}` });
      const secrets = secretCheck(diff.patch);
      checks.push({ name: "no secrets in diff", passed: secrets.blocking.length === 0, detail: secrets.blocking.join("; ") || "clean" });
      for (const note of secrets.fixtures) findings.push({ severity: "minor", file: note.file, detail: `${note.count} token-shaped string(s) added in a test file; confirm they are fake fixtures, not real credentials` });
      const ciTouched = diff.files.filter((f) => f.startsWith(".github/"));
      checks.push({ name: "CI configuration untouched", passed: ciTouched.length === 0, detail: ciTouched.join(", ") || "clean" });

      const s = quality.finalSonar;
      if (s.status === "analyzed") {
        const blocking = s.findingsInChangedFiles.filter((f) => BLOCKING_SONAR.test(f.severity));
        checks.push({ name: "SonarQube: no blocker/critical issues in changed files", passed: blocking.length === 0, detail: `${s.findingsInChangedFiles.length} open, ${blocking.length} blocking; gate ${s.qualityGate}` });
        checks.push({ name: "SonarQube quality gate passes", passed: s.qualityGate === "OK", detail: s.qualityGate === "OK" ? "OK" : `${s.qualityGate}: ${s.failedConditions?.join("; ") || "no condition details"}` });
        for (const f of s.findingsInChangedFiles) findings.push({ severity: BLOCKING_SONAR.test(f.severity) ? "blocker" : "minor", file: f.file, detail: `SonarQube ${f.rule}: ${f.message}` });
      } else {
        checks.push({ name: SONAR_ANALYSIS_CHECK, passed: s.status !== "failed", detail: s.note ?? s.status });
        if (s.status === "not_configured") findings.push({ severity: "info", file: null, detail: "SonarQube was not configured, so no static analysis backs this change" });
      }

      const hardFail = checks.some((c) => !c.passed && c.name !== "regression test added or changed");
      if (!checks.find((c) => c.name.startsWith("regression"))!.passed) findings.push({ severity: "major", file: null, detail: "no regression test in the diff" });

      let tirionApproved = false;
      let summary = "";
      if (!hardFail) {
        const out = await deps.tirion({
          cwd: ws.path,
          mode: "ask",
          prompt: [
            `You are NightCrew's independent Reviewer Agent. Review the change on branch ${ws.branch} for issue #${prepared.issue.number} of ${prepared.repo}.`,
            `Run \`git diff ${ws.baseSha}\` to read it, and read surrounding code as needed. Do NOT modify files.`,
            "Judge correctness (does it fix the root cause?), regressions, maintainability, security, and whether the regression test really exercises the bug.",
            "Approve only if you would merge it as a maintainer. Mark anything that must change as blocker or major.",
            `The planned root cause and plan:\n${JSON.stringify({ rootCause: investigation.rootCause, plan: investigation.plan }, null, 2)}`,
            `Test result observed by NightCrew: ${tests.passed ? "PASS" : "FAIL"} (${tests.command ?? "none"}).`,
            untrusted(`issue#${prepared.issue.number}`, `Title: ${prepared.issue.title}\n\n${prepared.issue.body}`, 4000)
          ].join("\n\n"),
          outputSchema: TirionReview,
          jsonSchema: jsonSchemaOf(TirionReview),
          signal: ctx.signal,
          agent: "reviewer-agent",
          taskId: ctx.taskId
        });
        checks.push({ name: "Tirion code review completed", passed: out.ok, detail: out.ok ? "ok" : out.error ?? "failed" });
        if (out.ok && out.output) {
          tirionApproved = out.output.approved;
          summary = out.output.summary;
          findings.push(...out.output.findings);
        }
      }
      const blockingFinding = findings.some((f) => f.severity === "blocker" || f.severity === "major");
      const approved = !hardFail && tirionApproved && !blockingFinding && checks.every((c) => c.passed);
      return {
        approved,
        summary: summary || (hardFail ? `Rejected by hard checks: ${checks.filter((c) => !c.passed).map((c) => c.name).join("; ")}` : "Review did not complete"),
        findings,
        checks
      };
    }
  };
}
