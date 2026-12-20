/**
 * Test harness: a real git origin, real worktrees, real test execution and the real Omega workflow.
 * Only the external services are doubles: GitHub's REST API, SonarQube, and Tirion's model (a script
 * that edits files the way Tirion would). The production CLI never uses this file.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import type { GitHubClient } from "../../src/github.ts";
import { TaskStore } from "../../src/store.ts";
import type { SonarRunner, TirionRunner, WorkforceDeps } from "../../src/agents/deps.ts";
import type { SonarReport } from "../../src/agents/schemas.ts";

export const REPO = "acme/calc";

export function makeOrigin(root: string): string {
  const src = join(root, "origin-src");
  mkdirSync(join(src, "test"), { recursive: true });
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "calc", version: "1.0.0", type: "module", scripts: { test: "node test/run.js" } }));
  writeFileSync(join(src, "math.js"), "export const add = (a, b) => a - b;\n");
  writeFileSync(join(src, "test", "run.js"), "import { readdirSync } from 'node:fs';\nfor (const f of readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.js'))) await import(`./${f}`);\nconsole.log('ok');\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: src, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const bare = join(root, "origin.git");
  execFileSync("git", ["clone", "-q", "--bare", src, bare], { stdio: "ignore" });
  return bare;
}

export const effectsFile = (root: string) => join(root, "effects.jsonl");
export const effects = (root: string): Array<{ kind: string; [k: string]: unknown }> =>
  existsSync(effectsFile(root)) ? readFileSync(effectsFile(root), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const record = (root: string, e: object) => appendFileSync(effectsFile(root), `${JSON.stringify(e)}\n`);

export function fakeGitHub(root: string, cloneUrl: string): GitHubClient {
  return {
    authenticated: true,
    gitToken: undefined,
    repo: async () => ({ full_name: REPO, description: null, default_branch: "main", language: "JavaScript", topics: [], stargazers_count: 0, open_issues_count: 1, license: null, html_url: "https://github.com/acme/calc", clone_url: cloneUrl, archived: false, pushed_at: new Date().toISOString() }),
    issue: async (_r: string, n: number) => ({ number: n, title: "add() subtracts", body: "Steps to reproduce: add(2,3) returns -1. Expected result: 5. See math.js", state: "open", html_url: `https://github.com/acme/calc/issues/${n}`, labels: ["bug"], assignees: [], comments: 0, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", user: { login: "u" }, locked: false }),
    comments: async () => [],
    languages: async () => ({ JavaScript: 100 }),
    tree: async () => ({ truncated: false, entries: ["package.json", "math.js", "test/run.js"].map((path) => ({ path, type: "blob" })) }),
    file: async () => undefined,
    linkedPullRequests: async () => [],
    openIssues: async () => [
      { number: 7, title: "add() subtracts", body: "Steps to reproduce: add(2,3) gives -1, expected result 5. See math.js", state: "open", html_url: "https://github.com/acme/calc/issues/7", labels: ["bug", "good first issue"], assignees: [], comments: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), user: { login: "u" }, locked: false },
      { number: 8, title: "Rewrite in Rust?", body: "thoughts", state: "open", html_url: "https://github.com/acme/calc/issues/8", labels: ["discussion"], assignees: [], comments: 40, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), user: { login: "u" }, locked: false }
    ],
    findPullRequest: async () => {
      const prs = effects(root).filter((e) => e.kind === "pr");
      return prs[0] ? { number: 1, html_url: "https://github.com/acme/calc/pull/1" } : undefined;
    },
    createPullRequest: async () => {
      record(root, { kind: "pr" });
      return { number: 1, html_url: "https://github.com/acme/calc/pull/1" };
    }
  } as unknown as GitHubClient;
}

/** A scripted stand-in for Tirion's model: produces schema-valid answers and, in build mode, real file edits. */
export function scriptedTirion(root: string, opts: { hangOnBuild?: boolean; introduceSmell?: boolean } = {}): TirionRunner {
  return async (task) => {
    const agent = task.agent;
    record(root, { kind: "tirion", agent, mode: task.mode });
    let answer: unknown;
    if (agent === "investigation-agent") {
      answer = { summary: "add uses subtraction", rootCause: "math.js implements add as a - b", evidence: [{ file: "math.js", detail: "line 1: a - b" }], filesToChange: ["math.js", "test/add.test.js"], plan: ["change - to +"], testPlan: ["test/add.test.js asserts add(2,3) === 5"], risks: [], confidence: "high", feasible: true };
    } else if (agent === "developer-agent") {
      if (opts.hangOnBuild) await new Promise(() => setInterval(() => {}, 1000));
      const smelly = opts.introduceSmell && !task.prompt.includes("SonarQube Cloud reported");
      writeFileSync(join(task.cwd, "math.js"), smelly ? "export const add = (a, b) => { var unused = 1; return a + b; };\n" : "export const add = (a, b) => a + b;\n");
      writeFileSync(join(task.cwd, "test", "add.test.js"), "import assert from 'node:assert/strict';\nimport { add } from '../math.js';\nassert.equal(add(2, 3), 5);\n");
      answer = { summary: smelly ? "fixed add" : "fixed add and addressed findings", testsAdded: ["test/add.test.js"], testsRun: ["npm test: pass"] };
    } else {
      answer = { approved: true, summary: "Correct minimal fix with a regression test.", findings: [] };
    }
    const parsed = task.outputSchema.parse(answer);
    return { ok: true, output: parsed, durationMs: 1, result: { schema_version: 1, outcome: { status: "succeeded" }, exit_code: 0, model_steps: 1, tools: { calls: 1, successes: 1, errors: 0, denials: 0 } } };
  };
}

/** SonarQube double: reports a real-looking finding while `var unused` is present in math.js. */
export function scriptedSonar(root: string): SonarRunner {
  return async ({ dir, branch }) => {
    record(root, { kind: "sonar" });
    const smell = readFileSync(join(dir, "math.js"), "utf8").includes("var unused");
    const report: SonarReport = {
      status: "analyzed",
      projectKey: "acme_calc",
      branch,
      qualityGate: smell ? "ERROR" : "OK",
      findingsInChangedFiles: smell ? [{ key: "k1", rule: "javascript:S1481", severity: "MINOR", type: "CODE_SMELL", file: "math.js", line: 1, message: 'Remove the declaration of the unused "unused" variable.' }] : [],
      dashboardUrl: null,
      note: null
    };
    return report;
  };
}

export function makeDeps(root: string, opts: { hangOnBuild?: boolean; introduceSmell?: boolean } = {}): WorkforceDeps {
  const config = { ...loadConfig({ NIGHTCREW_STATE_DIR: join(root, "state"), NIGHTCREW_RUNS_DIR: join(root, "runs"), NIGHTCREW_MAX_RETRIES: "1", NIGHTCREW_TEST_TIMEOUT_MS: "60000" }) };
  const cloneUrl = join(root, "origin.git");
  return {
    config,
    store: new TaskStore(join(root, "state", "nightcrew.db")),
    github: fakeGitHub(root, cloneUrl),
    workspaceRoot: join(root, "work"),
    tirion: scriptedTirion(root, opts),
    sonar: scriptedSonar(root),
    sonarConfig: { host: "https://sonarcloud.io", timeoutMs: 60_000 }
  };
}
