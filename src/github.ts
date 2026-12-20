import { execFileSync } from "node:child_process";
import { z } from "zod";
import { registerSecret } from "./security.ts";
import { logger } from "./log.ts";

export const RepoRef = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "expected owner/repo");
export type RepoRef = z.infer<typeof RepoRef>;

const RepoMeta = z.object({
  full_name: z.string(),
  description: z.string().nullable(),
  default_branch: z.string(),
  language: z.string().nullable(),
  topics: z.array(z.string()).optional().default([]),
  stargazers_count: z.number(),
  open_issues_count: z.number(),
  license: z.object({ spdx_id: z.string().nullable() }).nullable(),
  html_url: z.string(),
  clone_url: z.string(),
  archived: z.boolean(),
  pushed_at: z.string()
});
export type RepoMeta = z.infer<typeof RepoMeta>;

const TreeEntry = z.object({ path: z.string(), type: z.string(), size: z.number().optional() });
const Tree = z.object({ tree: z.array(TreeEntry), truncated: z.boolean() });
export type TreeEntry = z.infer<typeof TreeEntry>;

const Label = z.union([z.string(), z.object({ name: z.string() })]).transform((l) => (typeof l === "string" ? l : l.name));
export const Issue = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.string(),
  html_url: z.string(),
  labels: z.array(Label),
  assignees: z.array(z.object({ login: z.string() })).default([]),
  comments: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  user: z.object({ login: z.string() }).nullable(),
  pull_request: z.unknown().optional(),
  locked: z.boolean().optional()
});
export type Issue = z.infer<typeof Issue>;

const Comment = z.object({ body: z.string().nullable(), user: z.object({ login: z.string() }).nullable(), created_at: z.string() });
export type IssueComment = z.infer<typeof Comment>;

const TimelineEvent = z
  .object({
    event: z.string().optional(),
    source: z.object({ issue: z.object({ number: z.number(), state: z.string(), pull_request: z.unknown().optional(), html_url: z.string() }).optional() }).optional()
  })
  .passthrough();

function resolveToken(explicit?: string): string | undefined {
  if (explicit) return explicit;
  try {
    const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

export class GitHubClient {
  private readonly token: string | undefined;
  constructor(token?: string, private readonly baseUrl = "https://api.github.com") {
    this.token = resolveToken(token);
    registerSecret(this.token);
    if (!this.token) logger.warn("github.auth", "No GitHub token (GITHUB_TOKEN or `gh auth token`); using unauthenticated rate limits");
  }

  get authenticated(): boolean {
    return Boolean(this.token);
  }

  /** Token for git over HTTPS; never logged (registered for redaction). */
  get gitToken(): string | undefined {
    return this.token;
  }

  private async request<T>(path: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "nightcrew"
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub ${init.method ?? "GET"} ${path} failed: ${res.status} ${text.slice(0, 300)}`);
    }
    return schema.parse(await res.json());
  }

  repo(repo: RepoRef): Promise<RepoMeta> {
    return this.request(`/repos/${repo}`, RepoMeta);
  }

  async tree(repo: RepoRef, ref: string): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const t = await this.request(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, Tree);
    return { entries: t.tree, truncated: t.truncated };
  }

  /** Returns a file's text, or undefined when it does not exist. */
  async file(repo: RepoRef, path: string, ref?: string): Promise<string | undefined> {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    try {
      const f = await this.request(`/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}${q}`, z.object({ content: z.string(), encoding: z.string() }));
      return Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    } catch (err) {
      if (err instanceof Error && / 404 /.test(err.message)) return undefined;
      throw err;
    }
  }

  async languages(repo: RepoRef): Promise<Record<string, number>> {
    return this.request(`/repos/${repo}/languages`, z.record(z.string(), z.number()));
  }

  /** Open issues only (pull requests are filtered out). */
  async openIssues(repo: RepoRef, max = 100): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; out.length < max && page <= 10; page++) {
      const batch = await this.request(`/repos/${repo}/issues?state=open&per_page=100&page=${page}&sort=updated`, z.array(Issue));
      out.push(...batch.filter((i) => !i.pull_request));
      if (batch.length < 100) break;
    }
    return out.slice(0, max);
  }

  issue(repo: RepoRef, n: number): Promise<Issue> {
    return this.request(`/repos/${repo}/issues/${n}`, Issue);
  }

  comments(repo: RepoRef, n: number): Promise<IssueComment[]> {
    return this.request(`/repos/${repo}/issues/${n}/comments?per_page=100`, z.array(Comment));
  }

  /** Pull requests that reference the issue (from the timeline's cross-reference events). */
  async linkedPullRequests(repo: RepoRef, n: number): Promise<Array<{ number: number; state: string; url: string }>> {
    const events = await this.request(`/repos/${repo}/issues/${n}/timeline?per_page=100`, z.array(TimelineEvent));
    return events
      .filter((e) => e.event === "cross-referenced" && e.source?.issue?.pull_request)
      .map((e) => ({ number: e.source!.issue!.number, state: e.source!.issue!.state, url: e.source!.issue!.html_url }));
  }

  /** Opens a pull request. Callers must hold an explicit user publish approval. */
  async createPullRequest(repo: RepoRef, input: { title: string; head: string; base: string; body: string; draft?: boolean }): Promise<{ number: number; html_url: string }> {
    return this.request(`/repos/${repo}/pulls`, z.object({ number: z.number(), html_url: z.string() }), {
      method: "POST",
      body: JSON.stringify({ ...input, draft: input.draft ?? true }),
      headers: { "Content-Type": "application/json" }
    });
  }

  async findPullRequest(repo: RepoRef, owner: string, branch: string): Promise<{ number: number; html_url: string } | undefined> {
    const prs = await this.request(`/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`, z.array(z.object({ number: z.number(), html_url: z.string() })));
    return prs[0];
  }
}
