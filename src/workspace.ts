import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { git } from "./exec.ts";

export interface Workspace {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "__");

/**
 * One bare-ish mirror clone per repository and one git worktree per task on its own feature branch.
 * The default branch is never checked out for writing. Creation is idempotent, so a resumed task reuses
 * the worktree (and the commits) its earlier attempt left.
 */
export async function ensureWorkspace(root: string, repo: string, cloneUrl: string, defaultBranch: string, issueNumber: number): Promise<Workspace> {
  const mirror = join(root, "repos", safe(repo));
  const path = join(root, "worktrees", safe(repo), `issue-${issueNumber}`);
  const branch = `nightcrew/issue-${issueNumber}`;
  mkdirSync(join(root, "worktrees", safe(repo)), { recursive: true });
  if (!existsSync(join(mirror, ".git"))) {
    mkdirSync(mirror, { recursive: true });
    await git(mirror, ["clone", "--no-tags", cloneUrl, "."], 600_000);
  } else {
    await git(mirror, ["fetch", "--no-tags", "origin", defaultBranch], 600_000);
  }
  const baseRef = `origin/${defaultBranch}`;
  const baseSha = await git(mirror, ["rev-parse", baseRef]);
  if (!existsSync(path)) {
    const hasBranch = (await git(mirror, ["branch", "--list", branch])) !== "";
    await git(mirror, hasBranch ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, baseRef]);
  }
  const current = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) throw new Error(`worktree ${path} is on ${current}, expected ${branch}`);
  if (current === defaultBranch) throw new Error("refusing to work on the default branch");
  // Keep tool artefacts (scanner work dir, installed dependencies) out of the task's commits.
  const rel = await git(path, ["rev-parse", "--git-path", "info/exclude"]);
  const exclude = isAbsolute(rel) ? rel : join(path, rel);
  const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!existing.includes("# nightcrew")) {
    mkdirSync(join(exclude, ".."), { recursive: true });
    appendFileSync(exclude, "\n# nightcrew\n.scannerwork/\nnode_modules/\ncoverage/\n__pycache__/\n.pytest_cache/\n");
  }
  return { path, branch, baseRef, baseSha };
}

/** The task's own change: diffed from where the branch meets the default branch, so merged-in main commits are not counted. */
export async function diffAgainstBase(ws: Workspace): Promise<{ stat: string; patch: string; files: string[] }> {
  const base = await git(ws.path, ["merge-base", ws.baseRef, "HEAD"]).catch(() => ws.baseSha);
  const files = (await git(ws.path, ["diff", "--name-only", base])).split("\n").filter(Boolean);
  const stat = await git(ws.path, ["diff", "--stat", base]);
  // Fixed a/ b/ prefixes: user config such as diff.mnemonicPrefix must not change how the patch is parsed.
  const patch = await git(ws.path, ["diff", "--src-prefix=a/", "--dst-prefix=b/", base]);
  return { stat, patch, files };
}

/**
 * Brings a feature branch up to date with the default branch by merging it in (a merge commit; history is
 * never rewritten). A conflict aborts the merge and throws, leaving the branch as it was.
 */
export async function syncWithBase(ws: Workspace): Promise<{ merged: boolean; behind: number }> {
  await git(ws.path, ["fetch", "--no-tags", "origin", ws.baseRef.replace(/^origin\//, "")], 600_000);
  const behind = Number(await git(ws.path, ["rev-list", "--count", `HEAD..${ws.baseRef}`]));
  if (!behind) return { merged: false, behind: 0 };
  try {
    await git(ws.path, ["-c", "user.name=NightCrew", "-c", "user.email=nightcrew@users.noreply.github.com", "merge", "--no-edit", "--no-ff", ws.baseRef]);
  } catch (err) {
    await git(ws.path, ["merge", "--abort"]).catch(() => undefined);
    throw new Error(`could not merge ${ws.baseRef} into ${ws.branch} (conflict); branch left unchanged: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { merged: true, behind };
}

/** Commits everything the developer changed; returns the new sha, or undefined if nothing changed. */
export async function commitAll(ws: Workspace, message: string): Promise<string | undefined> {
  await git(ws.path, ["add", "-A"]);
  const staged = await git(ws.path, ["diff", "--cached", "--name-only"]);
  if (!staged) return undefined;
  await git(ws.path, ["-c", "user.name=NightCrew", "-c", "user.email=nightcrew@users.noreply.github.com", "commit", "-q", "-m", message]);
  return git(ws.path, ["rev-parse", "HEAD"]);
}
