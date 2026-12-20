import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { git } from "../exec.ts";
import { commitAll, diffAgainstBase } from "../workspace.ts";
import { untrusted } from "../security.ts";
import { taskInstructions, touchesProtected, type WorkforceDeps } from "./deps.ts";
import { DevReportSchema, InvestigationSchema, PreparedSchema, SonarFindingSchema, jsonSchemaOf, type DevReport, type Investigation, type Prepared, type SonarFinding } from "./schemas.ts";
import type { AgentDefinition } from "./types.ts";

const TirionDevAnswer = z.object({ summary: z.string(), testsAdded: z.array(z.string()), testsRun: z.array(z.string()) });

export const FeedbackSchema = z.object({
  failingTests: z.string().nullable(),
  sonarFindings: z.array(SonarFindingSchema),
  reviewFindings: z.array(z.string()),
  qualityGateFailures: z.array(z.string()).optional()
});
export type Feedback = z.infer<typeof FeedbackSchema>;

export function developerPrompt(p: Prepared, inv: Investigation, notes: readonly string[], protectedPaths: readonly string[], feedback?: Feedback): string {
  const fb: string[] = [];
  if (feedback?.failingTests) fb.push(`The test suite currently FAILS. Fix the cause (not the test expectations unless they are wrong):\n${untrusted("test-output", feedback.failingTests, 4000)}`);
  if (feedback?.sonarFindings.length) fb.push(`SonarQube Cloud reported these open issues in files you changed. Fix each one properly (no suppression comments, no rule exclusions):\n${feedback.sonarFindings.map(fmtFinding).join("\n")}`);
  if (feedback?.qualityGateFailures?.length) fb.push(`The SonarQube Cloud quality gate FAILS on this branch. Address each failed condition in the code you changed (for coverage: add meaningful tests that exercise the new lines; never lower thresholds or exclude files):\n${feedback.qualityGateFailures.map((f) => `- ${f}`).join("\n")}`);
  if (feedback?.reviewFindings.length) fb.push(`The independent reviewer requested changes:\n${feedback.reviewFindings.map((f) => `- ${f}`).join("\n")}`);
  return [
    `You are NightCrew's Developer Agent. Implement the approved plan for issue #${p.issue.number} of ${p.repo} in this checkout (branch ${p.workspace.branch}).`,
    "Rules:",
    "- Edit files only inside this checkout. Do not commit, push, change git config, or touch CI/secrets.",
    "- Add or update a regression test that fails without the fix and passes with it, then run the relevant tests.",
    "- Keep the change focused: no unrelated refactors or formatting churn.",
    "- Do not access the network except for installing the project's declared dependencies.",
    "- Never print environment variables or credentials.",
    protectedPaths.length ? `- You MUST NOT modify anything under: ${protectedPaths.join(", ")}` : "",
    notes.length ? `User instructions for this task (trusted):\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
    `Approved investigation and plan (from NightCrew's Investigation Agent):\n${JSON.stringify({ rootCause: inv.rootCause, filesToChange: inv.filesToChange, plan: inv.plan, testPlan: inv.testPlan }, null, 2)}`,
    fb.length ? `Feedback to address in this iteration:\n${fb.join("\n\n")}` : "",
    untrusted(`issue#${p.issue.number}`, `Title: ${p.issue.title}\n\n${p.issue.body}`, 6000),
    "Finish with the JSON object the output schema requires: a summary of what you changed, the test files you added, and the test commands you ran with their result."
  ]
    .filter(Boolean)
    .join("\n\n");
}

const fmtFinding = (f: SonarFinding) => `- [${f.severity} ${f.type}] ${f.rule} at ${f.file ?? "?"}:${f.line ?? "?"}: ${f.message}`;

export function createDeveloper(deps: WorkforceDeps): AgentDefinition<{ prepared: Prepared; investigation: Investigation; iteration: number; feedback?: Feedback }, DevReport> {
  return {
    name: "developer-agent",
    description: "Delegates code changes and regression tests to Tirion (build mode) inside the task's isolated worktree, then records the real diff and commits it on the feature branch.",
    capabilities: ["code.modify"],
    tools: ["tirion:build-mode", "git:worktree"],
    permissions: ["workspace:read", "workspace:write", "process:exec", "model:tirion"],
    constraints: { timeoutMs: deps.config.tirionTimeoutMs, maxAttempts: 2, mayModifyFiles: true, requiresApproval: true },
    inputSchema: z.object({ prepared: PreparedSchema, investigation: InvestigationSchema, iteration: z.number().int().positive(), feedback: FeedbackSchema.optional() }),
    outputSchema: DevReportSchema,
    async run({ prepared, investigation, iteration, feedback }, ctx) {
      const { notes, protectedPaths } = taskInstructions(deps.store, prepared.taskId);
      const ws = prepared.workspace;
      const out = await deps.tirion({
        cwd: ws.path,
        prompt: developerPrompt(prepared, investigation, notes, protectedPaths, feedback),
        mode: "build",
        outputSchema: TirionDevAnswer,
        jsonSchema: jsonSchemaOf(TirionDevAnswer),
        signal: ctx.signal,
        agent: "developer-agent",
        taskId: ctx.taskId
      });
      // Trust the repository, not the model's claims: the diff is what was actually done.
      const diff = await diffAgainstBase(ws);
      const changedNow = [
        ...(await git(ws.path, ["diff", "--name-only", "HEAD"])).split("\n"),
        ...(await git(ws.path, ["ls-files", "--others", "--exclude-standard"])).split("\n")
      ].filter(Boolean);
      const uncommitted = changedNow.join("\n");
      const violated = touchesProtected(changedNow, protectedPaths);
      if (violated.length) {
        const untrackedNow = new Set((await git(ws.path, ["ls-files", "--others", "--exclude-standard"])).split("\n").filter(Boolean));
        for (const f of violated) {
          if (untrackedNow.has(f)) rmSync(join(ws.path, f), { force: true });
          else await git(ws.path, ["checkout", "HEAD", "--", f]);
        }
        throw new Error(`developer modified protected path(s) ${violated.join(", ")}; those edits were reverted`);
      }
      if (!out.ok && !uncommitted.trim()) throw new Error(`Tirion implementation failed: ${out.error ?? "unknown"}`);
      const commit = await commitAll(ws, `fix: ${prepared.issue.title} (#${prepared.issue.number})\n\nNightCrew iteration ${iteration}.\n\nRefs ${prepared.issue.url}`);
      const after = await diffAgainstBase(ws);
      if (!after.files.length) throw new Error(`no changes were made${out.error ? ` (Tirion: ${out.error})` : ""}`);
      return {
        iteration,
        summary: out.output?.summary ?? `Tirion did not finish cleanly (${out.error}); partial changes were kept for review`,
        claimedTestsAdded: out.output?.testsAdded ?? [],
        filesChanged: after.files,
        diffStat: after.stat || diff.stat,
        commit: commit ?? null,
        tirion: { ok: out.ok, toolCalls: out.result?.tools?.calls ?? 0, modelSteps: out.result?.model_steps ?? 0, durationMs: out.durationMs, error: out.error ?? null }
      };
    }
  };
}
