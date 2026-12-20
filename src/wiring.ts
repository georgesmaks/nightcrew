import { join } from "node:path";
import type { Config } from "./config.ts";
import { GitHubClient } from "./github.ts";
import { analyze } from "./sonar.ts";
import { TaskStore } from "./store.ts";
import { registerEnvSecrets, registerSecret } from "./security.ts";
import { budgetedTirion, type WorkforceDeps } from "./agents/deps.ts";

/** Production wiring: the real Tirion CLI, SonarQube Cloud, GitHub, and the SQLite store. */
export function createDeps(config: Config, env: NodeJS.ProcessEnv = process.env): WorkforceDeps {
  registerSecret(config.githubToken);
  registerSecret(config.sonarToken);
  registerEnvSecrets(env);
  const store = new TaskStore(join(config.stateDirAbs, "nightcrew.db"));
  const sonarConfig = {
    token: config.sonarToken,
    organization: config.sonarOrganization,
    host: config.sonarHost,
    projectKey: env.NIGHTCREW_SONAR_PROJECT_KEY || undefined,
    timeoutMs: Number(env.NIGHTCREW_SONAR_TIMEOUT_MS ?? 600_000),
    userHome: env.SONAR_USER_HOME || join(config.stateDirAbs, "sonar-home")
  };
  return {
    config,
    store,
    github: new GitHubClient(config.githubToken),
    workspaceRoot: join(config.stateDirAbs, "work"),
    tirion: budgetedTirion(
      { bin: config.tirionBin, timeoutMs: config.tirionTimeoutMs, maxModelRequests: config.tirionMaxModelRequests, model: env.NIGHTCREW_TIRION_MODEL || undefined },
      store,
      config.maxModelCalls
    ),
    sonar: (input) => analyze(sonarConfig, input),
    sonarConfig
  };
}
