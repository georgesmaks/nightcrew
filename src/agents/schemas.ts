import { z } from "zod";

/** Structured handoff values exchanged between agents through the Omega workflow. */

export const PreparedSchema = z.object({
  taskId: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  issue: z.object({ number: z.number(), title: z.string(), url: z.string(), labels: z.array(z.string()), body: z.string(), discussion: z.string() }),
  workspace: z.object({ path: z.string(), branch: z.string(), baseRef: z.string(), baseSha: z.string() }),
  testCommand: z.array(z.string()).nullable(),
  installCommand: z.array(z.string()).nullable()
});
export type Prepared = z.infer<typeof PreparedSchema>;

export const InvestigationSchema = z.object({
  summary: z.string(),
  rootCause: z.string(),
  evidence: z.array(z.object({ file: z.string(), detail: z.string() })),
  filesToChange: z.array(z.string()),
  plan: z.array(z.string()),
  testPlan: z.array(z.string()),
  risks: z.array(z.string()),
  confidence: z.enum(["low", "medium", "high"]),
  feasible: z.boolean()
});
export type Investigation = z.infer<typeof InvestigationSchema>;

export const DevReportSchema = z.object({
  iteration: z.number(),
  summary: z.string(),
  claimedTestsAdded: z.array(z.string()),
  filesChanged: z.array(z.string()),
  diffStat: z.string(),
  commit: z.string().nullable(),
  tirion: z.object({ ok: z.boolean(), toolCalls: z.number(), modelSteps: z.number(), durationMs: z.number(), error: z.string().nullable() })
});
export type DevReport = z.infer<typeof DevReportSchema>;

export const TestReportSchema = z.object({
  command: z.string().nullable(),
  ran: z.boolean(),
  passed: z.boolean(),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number(),
  outputTail: z.string(),
  note: z.string().nullable()
});
export type TestReport = z.infer<typeof TestReportSchema>;

export const SonarFindingSchema = z.object({
  key: z.string(),
  rule: z.string(),
  severity: z.string(),
  type: z.string(),
  file: z.string().nullable(),
  line: z.number().nullable(),
  message: z.string()
});
export type SonarFinding = z.infer<typeof SonarFindingSchema>;

export const SonarReportSchema = z.object({
  status: z.enum(["analyzed", "not_configured", "failed"]),
  projectKey: z.string().nullable(),
  branch: z.string().nullable(),
  qualityGate: z.string().nullable(),
  findingsInChangedFiles: z.array(SonarFindingSchema),
  /** Quality gate conditions that failed, e.g. "new_coverage 0.0 < 80". */
  failedConditions: z.array(z.string()).optional(),
  dashboardUrl: z.string().nullable(),
  note: z.string().nullable()
});
export type SonarReport = z.infer<typeof SonarReportSchema>;

export const QualityReportSchema = z.object({
  iterations: z.array(z.object({ iteration: z.number(), tests: TestReportSchema, sonar: SonarReportSchema, fix: DevReportSchema.nullable() })),
  finalTests: TestReportSchema,
  finalSonar: SonarReportSchema,
  converged: z.boolean()
});
export type QualityReport = z.infer<typeof QualityReportSchema>;

export const ReviewSchema = z.object({
  approved: z.boolean(),
  summary: z.string(),
  findings: z.array(z.object({ severity: z.enum(["blocker", "major", "minor", "info"]), file: z.string().nullable(), detail: z.string() })),
  checks: z.array(z.object({ name: z.string(), passed: z.boolean(), detail: z.string() }))
});
export type Review = z.infer<typeof ReviewSchema>;

export const PublishSchema = z.object({ branch: z.string(), pushedSha: z.string(), pullRequestUrl: z.string(), pullRequestNumber: z.number(), reused: z.boolean() });
export type Publish = z.infer<typeof PublishSchema>;

/** JSON Schema for Tirion's --output-schema, derived from the zod schema so the two cannot drift. */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}
