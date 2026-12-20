import { run } from "./exec.ts";
import type { GitHubClient } from "./github.ts";
import { logger } from "./log.ts";
import { scrubbedEnv } from "./security.ts";
import type { TaskStore } from "./store.ts";
import type { Prepared, Publish, Review } from "./agents/schemas.ts";

/** Git environment carrying the token as an HTTP header via GIT_CONFIG_*; it never appears in argv or remotes. */
export function gitAuthEnv(token: string): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { ...scrubbedEnv(), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

/**
 * Pushes the feature branch and opens a draft pull request. Only called after an explicit publish
 * approval. Idempotent: a recorded effect, or an existing PR for the branch, is reused, so a crash
 * between push and PR creation never produces a duplicate PR. Never merges.
 */
export async function publish(deps: { github: GitHubClient; store: TaskStore }, p: Prepared, review: Review): Promise<Publish> {
  const key = `publish:${p.taskId}`;
  const done = deps.store.effect<Publish>(key);
  if (done) {
    logger.info("publish.reused", `already published as ${done.pullRequestUrl}`, { taskId: p.taskId });
    return { ...done, reused: true };
  }
  const token = deps.github.gitToken;
  if (!token) throw new Error("[final] publishing needs a GitHub token with contents:write and pull_requests:write on the repository");
  if (p.workspace.branch === p.defaultBranch) throw new Error("[final] refusing to push the default branch");
  const sha = (await run("git", ["rev-parse", "HEAD"], { cwd: p.workspace.path, timeoutMs: 30_000 })).stdout.trim();
  const push = await run("git", ["push", "origin", `${p.workspace.branch}:refs/heads/${p.workspace.branch}`], { cwd: p.workspace.path, timeoutMs: 300_000, env: gitAuthEnv(token) });
  if (push.code !== 0) throw new Error(`git push failed: ${push.stderr.trim().slice(-400)}`);
  const owner = p.repo.split("/")[0]!;
  const existing = await deps.github.findPullRequest(p.repo, owner, p.workspace.branch);
  const pr =
    existing ??
    (await deps.github.createPullRequest(p.repo, {
      title: `Fix #${p.issue.number}: ${p.issue.title}`,
      head: p.workspace.branch,
      base: p.defaultBranch,
      draft: true,
      body: [`Fixes #${p.issue.number}.`, "", review.summary, "", "Checks run by NightCrew before opening this PR:", ...review.checks.map((c) => `- ${c.passed ? "✅" : "❌"} ${c.name}: ${c.detail}`), "", "_Prepared by NightCrew (Tirion implementation, SonarQube analysis, independent review) and published after explicit human approval._"].join("\n")
    }));
  const result: Publish = { branch: p.workspace.branch, pushedSha: sha, pullRequestUrl: pr.html_url, pullRequestNumber: pr.number, reused: Boolean(existing) };
  deps.store.recordEffect(key, p.taskId, "pull_request", result);
  logger.info("publish.done", `${existing ? "found existing" : "opened draft"} PR ${pr.html_url}`, { taskId: p.taskId });
  return result;
}
