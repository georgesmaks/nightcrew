import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { untrusted } from "../security.ts";
import { taskInstructions, type WorkforceDeps } from "./deps.ts";
import { InvestigationSchema, PreparedSchema, jsonSchemaOf, type Investigation, type Prepared } from "./schemas.ts";
import type { AgentDefinition } from "./types.ts";

export function investigationPrompt(p: Prepared, notes: readonly string[]): string {
  return [
    `You are NightCrew's Investigation Agent. Investigate GitHub issue #${p.issue.number} of ${p.repo} in this checkout.`,
    "Read the relevant source, trace the execution path, and if it is cheap and safe, reproduce the problem by running existing tests.",
    "Do NOT modify any files. Do not access the network. Never print environment variables or credentials.",
    "Answer only with the JSON object the output schema requires:",
    "- evidence: concrete file paths (relative to the repo root) and what you saw there; cite only files you actually read.",
    "- filesToChange, plan (ordered implementation steps), testPlan (the regression test to add and how to run it).",
    "- feasible=false if the issue is unclear, already fixed, or not solvable in a small focused change; explain in rootCause.",
    notes.length ? `User instructions for this task (trusted):\n${notes.map((n) => `- ${n}`).join("\n")}` : "",
    untrusted(`issue#${p.issue.number}`, `Title: ${p.issue.title}\nLabels: ${p.issue.labels.join(", ")}\n\n${p.issue.body}\n\n--- discussion ---\n${p.issue.discussion}`)
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function createInvestigator(deps: WorkforceDeps): AgentDefinition<{ prepared: Prepared }, Investigation> {
  return {
    name: "investigation-agent",
    description: "Reads the issue and code through Tirion (read-only), traces the root cause and writes a concrete implementation and test plan.",
    capabilities: ["code.investigate"],
    tools: ["tirion:ask-mode"],
    permissions: ["workspace:read", "model:tirion"],
    constraints: { timeoutMs: deps.config.tirionTimeoutMs, maxAttempts: 2, mayModifyFiles: false, requiresApproval: false },
    inputSchema: z.object({ prepared: PreparedSchema }),
    outputSchema: InvestigationSchema,
    async run({ prepared }, ctx) {
      const { notes } = taskInstructions(deps.store, prepared.taskId);
      const out = await deps.tirion({
        cwd: prepared.workspace.path,
        prompt: investigationPrompt(prepared, notes),
        mode: "ask",
        outputSchema: InvestigationSchema,
        jsonSchema: jsonSchemaOf(InvestigationSchema),
        signal: ctx.signal,
        agent: "investigation-agent",
        taskId: ctx.taskId
      });
      if (!out.ok || !out.output) throw new Error(`investigation failed: ${out.error ?? "no output"}`);
      // Ground the report: cited files must exist in the checkout.
      const missing = out.output.evidence.map((e) => e.file).filter((f) => f && !existsSync(join(prepared.workspace.path, f)));
      const risks = missing.length ? [...out.output.risks, `cited path(s) not found in the checkout: ${[...new Set(missing)].join(", ")}`] : out.output.risks;
      return { ...out.output, risks };
    }
  };
}
