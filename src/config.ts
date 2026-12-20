import { resolve } from "node:path";
import { z } from "zod";

const int = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const ConfigSchema = z.object({
  stateDir: z.string().default(".nightcrew"),
  runsDir: z.string().default("runs"),
  tirionBin: z.string().default("tirion"),
  tirionTimeoutMs: int(900_000),
  tirionMaxModelRequests: int(60),
  testTimeoutMs: int(600_000),
  maxTasks: int(12),
  maxRetries: z.coerce.number().int().min(0).default(1),
  maxIterations: int(3),
  maxDurationMs: int(6 * 3_600_000),
  maxModelCalls: int(120),
  maxConcurrency: int(1),
  scanIntervalMs: int(30 * 60_000),
  githubToken: z.string().optional(),
  sonarToken: z.string().optional(),
  sonarOrganization: z.string().optional(),
  sonarHost: z.string().default("https://sonarcloud.io")
});

export type Config = z.infer<typeof ConfigSchema> & { stateDirAbs: string; runsDirAbs: string };

/** Reads NIGHTCREW_* settings from the environment; invalid values fail loudly instead of silently defaulting. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = (k: string) => (env[k] === "" ? undefined : env[k]);
  const parsed = ConfigSchema.parse({
    stateDir: e("NIGHTCREW_STATE_DIR"),
    runsDir: e("NIGHTCREW_RUNS_DIR"),
    tirionBin: e("NIGHTCREW_TIRION_BIN"),
    tirionTimeoutMs: e("NIGHTCREW_TIRION_TIMEOUT_MS"),
    tirionMaxModelRequests: e("NIGHTCREW_TIRION_MAX_MODEL_REQUESTS"),
    testTimeoutMs: e("NIGHTCREW_TEST_TIMEOUT_MS"),
    maxTasks: e("NIGHTCREW_MAX_TASKS"),
    maxRetries: e("NIGHTCREW_MAX_RETRIES"),
    maxIterations: e("NIGHTCREW_MAX_ITERATIONS"),
    maxDurationMs: e("NIGHTCREW_MAX_DURATION_MS"),
    maxModelCalls: e("NIGHTCREW_MAX_MODEL_CALLS"),
    maxConcurrency: e("NIGHTCREW_MAX_CONCURRENCY"),
    scanIntervalMs: e("NIGHTCREW_SCAN_INTERVAL_MS"),
    githubToken: e("GITHUB_TOKEN"),
    sonarToken: e("SONAR_TOKEN"),
    sonarOrganization: e("SONAR_ORGANIZATION"),
    sonarHost: e("SONAR_HOST_URL")
  });
  return { ...parsed, stateDirAbs: resolve(parsed.stateDir), runsDirAbs: resolve(parsed.runsDir) };
}
