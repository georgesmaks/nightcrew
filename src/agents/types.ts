import type { z } from "zod";

export type Capability =
  | "repo.read"
  | "repo.analyze"
  | "issues.discover"
  | "issues.rank"
  | "code.investigate"
  | "code.modify"
  | "tests.run"
  | "quality.analyze"
  | "code.review";

export type Permission = "github:read" | "workspace:read" | "workspace:write" | "process:exec" | "network:sonarcloud" | "model:tirion";

export interface ExecutionConstraints {
  /** Wall-clock limit for one invocation. */
  readonly timeoutMs: number;
  /** Attempts the orchestrator may make on failure (1 = no retry). */
  readonly maxAttempts: number;
  /** Whether the agent may change files. Agents without it run Tirion with edit tools denied. */
  readonly mayModifyFiles: boolean;
  /** Whether a human approval must be recorded before this agent runs. */
  readonly requiresApproval: boolean;
}

export interface AgentContext {
  readonly taskId: string;
  readonly signal?: AbortSignal;
}

/**
 * A reusable agent template. The registry holds instances of these; the orchestrator selects them by
 * capability. Agents exchange only schema-validated structured values.
 */
export interface AgentDefinition<I = unknown, O = unknown> {
  readonly name: string;
  readonly description: string;
  readonly capabilities: readonly Capability[];
  readonly tools: readonly string[];
  readonly permissions: readonly Permission[];
  readonly constraints: ExecutionConstraints;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  run(input: I, ctx: AgentContext): Promise<O>;
}

/** Runs an agent with input and output validation, so a malformed handoff fails loudly at the boundary. */
export async function invokeAgent<I, O>(agent: AgentDefinition<I, O>, input: unknown, ctx: AgentContext): Promise<O> {
  const parsedInput = agent.inputSchema.parse(input);
  const output = await agent.run(parsedInput, ctx);
  return agent.outputSchema.parse(output);
}
