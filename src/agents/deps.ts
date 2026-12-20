import type { Config } from "../config.ts";
import type { GitHubClient } from "../github.ts";
import type { SonarConfig } from "../sonar.ts";
import type { TaskStore } from "../store.ts";
import { outputSchemaUnsupported, runTirion, setOutputSchemaUnsupported, type TirionOptions, type TirionOutcome, type TirionTask } from "../tirion.ts";
import type { SonarReport } from "./schemas.ts";

export type TirionRunner = <T>(task: TirionTask<T>) => Promise<TirionOutcome<T>>;
export type SonarRunner = (input: { repo: string; dir: string; branch: string | null; changedFiles: readonly string[]; signal?: AbortSignal }) => Promise<SonarReport>;

/** Everything the workforce needs; the CLI wires real implementations, tests may inject their own. */
export interface WorkforceDeps {
  readonly config: Config;
  readonly store: TaskStore;
  readonly github: GitHubClient;
  readonly workspaceRoot: string;
  readonly tirion: TirionRunner;
  readonly sonar: SonarRunner;
  readonly sonarConfig: SonarConfig;
}

/** Wraps the Tirion CLI with the persistent model-step budget, which holds across restarts. */
export function budgetedTirion(opts: TirionOptions, store: TaskStore, maxModelSteps: number): TirionRunner {
  return async (task) => {
    const used = store.counter("tirion_model_steps");
    if (used >= maxModelSteps) {
      return { ok: false, error: `model budget exhausted (${used}/${maxModelSteps} Tirion model steps)`, durationMs: 0 };
    }
    store.bump("tirion_runs");
    if (store.counter("tirion_output_schema_unsupported") === 1) setOutputSchemaUnsupported(true);
    const outcome = await runTirion(opts, task);
    if (outputSchemaUnsupported()) store.setFlag("tirion_output_schema_unsupported", true);
    store.bump("tirion_model_steps", outcome.result?.model_steps ?? 1);
    return outcome;
  };
}

/** User instructions recorded on a task; `PROTECT:<path>` entries are enforced path constraints. */
export function taskInstructions(store: TaskStore, taskId: string): { notes: string[]; protectedPaths: string[] } {
  const all = JSON.parse(store.get(taskId)?.instructions ?? "[]") as string[];
  return {
    notes: all.filter((i) => !i.startsWith("PROTECT:")),
    protectedPaths: all.filter((i) => i.startsWith("PROTECT:")).map((i) => i.slice(8).replace(/^\.?\//, ""))
  };
}

export const touchesProtected = (files: readonly string[], protectedPaths: readonly string[]) =>
  files.filter((f) => protectedPaths.some((p) => f === p || f.startsWith(p.endsWith("/") ? p : `${p}/`)));
