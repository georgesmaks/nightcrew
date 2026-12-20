import { z } from "zod";
import { redact, untrusted } from "../security.ts";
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
      const leaks = redact(diff.patch) !== diff.patch;
      checks.push({ name: "no secrets in diff", passed: !leaks, detail: leaks ? "token-like strings found in the patch" : "clean" });
      const ciTouched = diff.files.filter((f) => f.startsWith(".github/"));
      checks.push({ name: "CI configuration untouched", passed: ciTouched.length === 0, detail: ciTouched.join(", ") || "clean" });

      const s = quality.finalSonar;
      if (s.status === "analyzed") {
        const blocking = s.findingsInChangedFiles.filter((f) => BLOCKING_SONAR.test(f.severity));
        checks.push({ name: "SonarQube: no blocker/critical issues in changed files", passed: blocking.length === 0, detail: `${s.findingsInChangedFiles.length} open, ${blocking.length} blocking; gate ${s.qualityGate}` });
        for (const f of s.findingsInChangedFiles) findings.push({ severity: BLOCKING_SONAR.test(f.severity) ? "blocker" : "minor", file: f.file, detail: `SonarQube ${f.rule}: ${f.message}` });
      } else {
        checks.push({ name: "SonarQube analysis", passed: s.status !== "failed", detail: s.note ?? s.status });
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
