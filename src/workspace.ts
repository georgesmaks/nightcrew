import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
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
  await advanceLocalBase(mirror, defaultBranch);
  const baseSha = await git(mirror, ["rev-parse", baseRef]);
  if (!existsSync(path)) {
    const hasBranch = (await git(mirror, ["branch", "--list", branch])) !== "";
    await git(mirror, hasBranch ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, baseRef]);
  }
  const current = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) throw new Error(`worktree ${path} is on ${current}, expected ${branch}`);
  if (current === defaultBranch) throw new Error("refusing to work on the default branch");
  await excludeArtefacts(path);
  return { path, branch, baseRef, baseSha };
}

/**
 * Tool artefacts kept out of the task's commits: scanner work dir, installed dependencies, coverage, and the
 * Node/tsx compile caches that tools write into the checkout when their temp dir points there.
 */
const ARTEFACTS = [".scannerwork/", "node_modules/", "coverage/", "__pycache__/", ".pytest_cache/", "node-compile-cache/", "tsx-cache-*/"];

/** Adds every missing artefact pattern to the worktree's exclude file, so older worktrees pick up new ones. */
async function excludeArtefacts(path: string): Promise<void> {
  const rel = await git(path, ["rev-parse", "--git-path", "info/exclude"]);
  const exclude = isAbsolute(rel) ? rel : join(path, rel);
  const existing = existsSync(exclude) ? readFileSync(exclude, "utf8").split("\n") : [];
  const missing = ARTEFACTS.filter((p) => !existing.includes(p));
  if (!missing.length) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `\n${existing.includes("# nightcrew") ? "" : "# nightcrew\n"}${missing.join("\n")}\n`);
}

/**
 * Fast-forwards the mirror's local default branch to the fetched remote one. SonarQube's scanner computes a
 * branch's new code against the local `refs/heads/<default>` when it exists, so a stale local branch makes the
 * default branch's own later commits count as the task's new code. Never moves the branch other than forward.
 */
async function advanceLocalBase(mirror: string, defaultBranch: string): Promise<void> {
  const head = await git(mirror, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head === defaultBranch) await git(mirror, ["merge", "--ff-only", "-q", `origin/${defaultBranch}`]);
  else await git(mirror, ["fetch", "-q", ".", `refs/remotes/origin/${defaultBranch}:refs/heads/${defaultBranch}`]);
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
  const defaultBranch = ws.baseRef.replace(/^origin\//, "");
  await git(ws.path, ["fetch", "--no-tags", "origin", defaultBranch], 600_000);
  const commonDir = await git(ws.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  await advanceLocalBase(dirname(commonDir), defaultBranch);
  await excludeArtefacts(ws.path);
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
