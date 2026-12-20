import { z } from "zod";
import { run } from "./exec.ts";
import { scrubbedEnv } from "./security.ts";
import { logger } from "./log.ts";
import type { SonarFinding, SonarReport } from "./agents/schemas.ts";

export interface SonarConfig {
  readonly token?: string;
  readonly organization?: string;
  readonly host: string;
  /** Explicit key; otherwise SonarQube Cloud's default for GitHub imports, `<owner>_<repo>`. */
  readonly projectKey?: string;
  readonly timeoutMs: number;
  /** Scanner cache/JRE directory (SONAR_USER_HOME); defaults to the scanner's ~/.sonar. */
  readonly userHome?: string;
}

export const defaultProjectKey = (repo: string) => repo.replace("/", "_");

const Issues = z.object({
  issues: z.array(
    z.object({ key: z.string(), rule: z.string(), severity: z.string().optional(), type: z.string().optional(), component: z.string(), line: z.number().optional(), message: z.string() })
  )
});
const Gate = z.object({
  projectStatus: z.object({
    status: z.string(),
    conditions: z.array(z.object({ status: z.string(), metricKey: z.string(), actualValue: z.string().optional(), comparator: z.string().optional(), errorThreshold: z.string().optional() })).optional()
  })
});
const COMPARATOR: Record<string, string> = { LT: "<", GT: ">", EQ: "=", NE: "!=" };

async function api<T>(cfg: SonarConfig, path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await fetch(`${cfg.host}${path}`, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`SonarQube GET ${path.split("?")[0]} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return schema.parse(await res.json());
}

/** Open issues on a branch, restricted to the given files (the change under review). */
export async function fetchFindings(cfg: SonarConfig, projectKey: string, branch: string | null, files: readonly string[]): Promise<SonarFinding[]> {
  const q = new URLSearchParams({ componentKeys: projectKey, resolved: "false", ps: "500" });
  if (branch) q.set("branch", branch);
  const data = await api(cfg, `/api/issues/search?${q}`, Issues);
  const wanted = new Set(files);
  return data.issues
    .map((i) => {
      const file = i.component.includes(":") ? i.component.slice(i.component.indexOf(":") + 1) : null;
      return { key: i.key, rule: i.rule, severity: i.severity ?? "UNKNOWN", type: i.type ?? "UNKNOWN", file, line: i.line ?? null, message: i.message };
    })
    .filter((f) => f.file !== null && wanted.has(f.file));
}

/** The gate status and every failed condition, phrased as "metric actual must not be <comparator> threshold". */
export async function qualityGate(cfg: SonarConfig, projectKey: string, branch: string | null): Promise<{ status: string; failed: string[] }> {
  const q = new URLSearchParams({ projectKey });
  if (branch) q.set("branch", branch);
  const s = (await api(cfg, `/api/qualitygates/project_status?${q}`, Gate)).projectStatus;
  const failed = (s.conditions ?? [])
    .filter((c) => c.status === "ERROR")
    .map((c) => `${c.metricKey} is ${c.actualValue ?? "?"} (fails when ${COMPARATOR[c.comparator ?? ""] ?? c.comparator} ${c.errorThreshold})`);
  return { status: s.status, failed };
}

/**
 * Runs a real SonarQube Cloud analysis of the worktree (official @sonar/scan scanner, waiting for the
 * server to process it), then reads the quality gate and the open issues in the changed files.
 */
export async function analyze(cfg: SonarConfig, input: { repo: string; dir: string; branch: string | null; changedFiles: readonly string[]; signal?: AbortSignal }): Promise<SonarReport> {
  const projectKey = cfg.projectKey ?? defaultProjectKey(input.repo);
  if (!cfg.token || !cfg.organization) {
    return { status: "not_configured", projectKey, branch: input.branch, qualityGate: null, findingsInChangedFiles: [], dashboardUrl: null, note: "SONAR_TOKEN and SONAR_ORGANIZATION are not set; no analysis ran" };
  }
  const dashboardUrl = `${cfg.host}/project/overview?id=${encodeURIComponent(projectKey)}${input.branch ? `&branch=${encodeURIComponent(input.branch)}` : ""}`;
  const args = [
    "--yes", "@sonar/scan",
    `-Dsonar.host.url=${cfg.host}`,
    `-Dsonar.organization=${cfg.organization}`,
    `-Dsonar.projectKey=${projectKey}`,
    "-Dsonar.qualitygate.wait=true",
    `-Dsonar.qualitygate.timeout=${Math.floor(cfg.timeoutMs / 1000)}`
  ];
  if (input.branch) args.push(`-Dsonar.branch.name=${input.branch}`);
  logger.info("sonar.scan", `analyzing ${projectKey}${input.branch ? ` branch ${input.branch}` : ""}`, { agent: "sonarqube" });
  // The token travels in the environment (SONAR_TOKEN), never on the command line.
  const r = await run("npx", args, { cwd: input.dir, timeoutMs: cfg.timeoutMs, env: { ...scrubbedEnv(), ...(cfg.userHome ? { SONAR_USER_HOME: cfg.userHome } : {}), SONAR_TOKEN: cfg.token }, signal: input.signal });
  const scanFailed = r.code !== 0 && !/QUALITY GATE STATUS: FAILED/i.test(r.stdout + r.stderr);
  if (scanFailed) {
    const planLimit = /not allowed to access data from non main branches/i.test(r.stdout + r.stderr);
    const prefix = planLimit ? "SonarQube Cloud: this organization's plan does not allow analysis of non-main branches; " : "";
    return { status: "failed", projectKey, branch: input.branch, qualityGate: null, findingsInChangedFiles: [], dashboardUrl, note: `${prefix}scanner exited ${r.code}${r.timedOut ? " (timeout)" : ""}: ${(r.stderr || r.stdout).trim().slice(-600)}` };
  }
  try {
    const [gate, findings] = await Promise.all([qualityGate(cfg, projectKey, input.branch), fetchFindings(cfg, projectKey, input.branch, input.changedFiles)]);
    logger.info("sonar.result", `quality gate ${gate.status}${gate.failed.length ? ` (${gate.failed.join("; ")})` : ""}, ${findings.length} open finding(s) in changed files`, { agent: "sonarqube" });
    return { status: "analyzed", projectKey, branch: input.branch, qualityGate: gate.status, findingsInChangedFiles: findings, failedConditions: gate.failed, dashboardUrl, note: null };
  } catch (err) {
    return { status: "failed", projectKey, branch: input.branch, qualityGate: null, findingsInChangedFiles: [], dashboardUrl, note: err instanceof Error ? err.message : String(err) };
  }
}
