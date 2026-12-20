import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { run } from "./exec.ts";
import { logger } from "./log.ts";

/** The parts of `tirion --format result-json` NightCrew relies on (schema_version 1, observed). */
const TirionResult = z
  .object({
    schema_version: z.number(),
    outcome: z.object({ status: z.string() }).passthrough(),
    exit_code: z.number(),
    exit_classification: z.string().optional(),
    tools: z.object({ calls: z.number(), successes: z.number(), errors: z.number(), denials: z.number() }).passthrough().optional(),
    model_steps: z.number().optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional()
  })
  .passthrough();
export type TirionResult = z.infer<typeof TirionResult>;

export interface TirionOptions {
  readonly bin: string;
  readonly timeoutMs: number;
  readonly maxModelRequests: number;
  /** Optional model override; otherwise Tirion's own configured provider/model is used. */
  readonly model?: string;
  readonly permissionMode?: "allow-and-record" | "fail-on-ask";
}

export interface TirionTask<T> {
  readonly cwd: string;
  readonly prompt: string;
  /** "ask" for read-only investigation/review, "build" for code changes. */
  readonly mode: "ask" | "build";
  readonly outputSchema: z.ZodType<T>;
  /** JSON Schema handed to `--output-schema`; must describe `outputSchema`. */
  readonly jsonSchema: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly agent: string;
  readonly taskId: string;
}

export interface TirionOutcome<T> {
  readonly ok: boolean;
  readonly output?: T;
  readonly result?: TirionResult;
  readonly error?: string;
  readonly durationMs: number;
}

/**
 * Runs one headless Tirion turn. Nothing here fabricates success: a non-zero exit, a timeout, a missing
 * or schema-invalid answer all come back as `ok: false` with the reason.
 */
export async function runTirion<T>(opts: TirionOptions, task: TirionTask<T>): Promise<TirionOutcome<T>> {
  const dir = mkdtempSync(join(tmpdir(), "nightcrew-tirion-"));
  const answerFile = join(dir, "answer.json");
  const resultFile = join(dir, "result.json");
  const schemaFile = join(dir, "schema.json");
  writeFileSync(schemaFile, JSON.stringify(task.jsonSchema));
  const args = [
    "-C", task.cwd,
    "--prompt", task.prompt,
    "--mode", task.mode,
    "--access", "workspace",
    "--prompt-permission-mode", opts.permissionMode ?? "allow-and-record",
    "--max-model-requests", String(opts.maxModelRequests),
    "--timeout", String(Math.max(30, Math.floor(opts.timeoutMs / 1000))),
    "--no-subagents",
    "--no-memory-auto-save",
    "--quiet",
    "--format", "result-json",
    "--result-file", resultFile,
    "--output-last-message", answerFile,
    "--output-schema", `@${schemaFile}`
  ];
  if (opts.model) args.push("--build-base-model", opts.model);
  logger.info("tirion.start", `${task.mode} turn in ${task.cwd}`, { agent: task.agent, taskId: task.taskId });
  try {
    // Tirion needs its own provider credentials and home, so it keeps the caller's environment.
    const r = await run(opts.bin, args, { cwd: task.cwd, timeoutMs: opts.timeoutMs + 60_000, env: process.env, signal: task.signal });
    const result = parseResult(readOr(resultFile) ?? r.stdout);
    const base = { result, durationMs: r.durationMs };
    if (r.timedOut) return fail(task, { ...base, error: "Tirion timed out" });
    if (r.code !== 0 || !result || result.exit_code !== 0) {
      return fail(task, { ...base, error: result?.error ?? `tirion exited ${r.code ?? r.signal}: ${r.stderr.trim().slice(-400)}` });
    }
    const raw = readOr(answerFile);
    if (!raw?.trim()) return fail(task, { ...base, error: "Tirion produced no final answer" });
    const parsed = task.outputSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return fail(task, { ...base, error: `Tirion answer failed validation: ${parsed.error.message.slice(0, 400)}` });
    logger.info("tirion.done", `ok in ${Math.round(r.durationMs / 1000)}s, ${result.tools?.calls ?? 0} tool calls, ${result.model_steps ?? 0} model steps`, { agent: task.agent, taskId: task.taskId });
    return { ok: true, output: parsed.data, ...base };
  } catch (err) {
    return fail(task, { durationMs: 0, error: err instanceof Error ? err.message : String(err) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fail<T>(task: TirionTask<T>, o: Omit<TirionOutcome<T>, "ok">): TirionOutcome<T> {
  logger.error("tirion.failed", o.error ?? "unknown failure", { agent: task.agent, taskId: task.taskId });
  return { ok: false, ...o };
}

function readOr(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function parseResult(text: string): TirionResult | undefined {
  try {
    const r = TirionResult.safeParse(JSON.parse(text));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}
