import { z } from "zod";
import { GitHubClient, RepoRef, type Issue, type IssueComment } from "../github.ts";
import { detectInjection } from "../security.ts";
import { RepoMapSchema, type RepoMap } from "./repoAnalyst.ts";
import type { AgentDefinition } from "./types.ts";

export const CandidateSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  labels: z.array(z.string()),
  score: z.number(),
  difficulty: z.enum(["beginner", "intermediate", "advanced"]),
  uncertainty: z.enum(["low", "medium", "high"]),
  skills: z.array(z.string()),
  relevantFiles: z.array(z.string()),
  reproducible: z.boolean(),
  evidence: z.array(z.string()),
  risks: z.array(z.string())
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const ResearchOutputSchema = z.object({
  repo: z.string(),
  scannedIssues: z.number(),
  candidates: z.array(CandidateSchema),
  excluded: z.array(z.object({ number: z.number(), title: z.string(), reason: z.string() })),
  researchedAt: z.string()
});
export type ResearchOutput = z.infer<typeof ResearchOutputSchema>;

const EXCLUDE_LABELS = /^(duplicate|invalid|wontfix|won't fix|question|discussion|needs[- ]design|blocked|on hold|stale|rfc|epic|tracking)$/i;
const BEGINNER_LABELS = /good[- ]first[- ]issue|beginner|easy|starter|first[- ]timers?/i;
const HELP_LABELS = /help[- ]wanted|contributions? welcome|up[- ]for[- ]grabs/i;
const BUG_LABELS = /^(bug|type: ?bug|kind\/bug|defect|regression)$/i;
const DOC_LABELS = /doc/i;
const HARD_LABELS = /performance|security|breaking|architecture|refactor|concurrency/i;
const CLAIM = /\b(i('d| would) like to (work|take)|can i (work|take|pick)|i('ll| will) (work|take|pick)|assign (it|this) to me|working on (it|this))\b/i;

/** File paths mentioned in text that really exist in the repository tree. */
export function mentionedFiles(text: string, treePaths: readonly string[]): string[] {
  const tokens = new Set(text.match(/[A-Za-z0-9_./-]+\.[A-Za-z]{1,5}\b/g) ?? []);
  const hits = new Set<string>();
  for (const token of tokens) {
    const clean = token.replace(/^\.?\//, "");
    for (const p of treePaths) if (p === clean || p.endsWith(`/${clean}`)) hits.add(p);
    if (hits.size >= 8) break;
  }
  return [...hits];
}

/** Scores one issue from observable evidence only; returns undefined with a reason when unsuitable. */
export function assessIssue(
  issue: Issue,
  comments: readonly IssueComment[],
  linkedPRs: ReadonlyArray<{ number: number; state: string }>,
  repoMap: RepoMap | undefined,
  treePaths: readonly string[],
  now = Date.now()
): { candidate: Candidate } | { excluded: string } {
  if (issue.state !== "open") return { excluded: "not open" };
  if (issue.locked) return { excluded: "locked" };
  const bad = issue.labels.find((l) => EXCLUDE_LABELS.test(l));
  if (bad) return { excluded: `label "${bad}"` };
  if (issue.assignees.length) return { excluded: `assigned to ${issue.assignees.map((a) => a.login).join(", ")}` };
  const openPR = linkedPRs.find((p) => p.state === "open");
  if (openPR) return { excluded: `open pull request #${openPR.number} already addresses it` };
  const claim = comments.slice(-5).find((c) => c.body && CLAIM.test(c.body) && now - Date.parse(c.created_at) < 30 * 86_400_000);
  if (claim) return { excluded: `claimed in a comment by ${claim.user?.login ?? "someone"} within 30 days` };

  const body = issue.body ?? "";
  const evidence: string[] = [];
  const risks: string[] = [];
  let score = 50;

  const beginner = issue.labels.some((l) => BEGINNER_LABELS.test(l));
  const help = issue.labels.some((l) => HELP_LABELS.test(l));
  const bug = issue.labels.some((l) => BUG_LABELS.test(l));
  const docs = issue.labels.some((l) => DOC_LABELS.test(l));
  const hard = issue.labels.some((l) => HARD_LABELS.test(l));
  if (beginner) (score += 20), evidence.push("maintainers labelled it beginner-friendly");
  if (help) (score += 12), evidence.push("maintainers asked for outside help");
  if (bug) (score += 6), evidence.push("labelled as a bug");

  const hasRepro = /steps to reproduce|reproduc|expected (behaviou?r|result)|actual (behaviou?r|result)/i.test(body);
  const hasCode = /```/.test(body);
  if (hasRepro) (score += 10), evidence.push("description includes reproduction / expected-vs-actual details");
  if (hasCode) (score += 4), evidence.push("description includes code or logs");
  if (body.trim().length < 80) (score -= 15), risks.push("very short description; requirements are unclear");

  const files = mentionedFiles(`${issue.title}\n${body}\n${comments.map((c) => c.body ?? "").join("\n")}`, treePaths);
  if (files.length) (score += 8), evidence.push(`mentions ${files.length} file(s) that exist in the repo: ${files.slice(0, 3).join(", ")}`);
  else risks.push("no repository files referenced; the investigator must locate the code");

  if (issue.comments > 25) (score -= 15), risks.push(`long discussion (${issue.comments} comments); likely contentious or complex`);
  else if (issue.comments >= 1 && issue.comments <= 8) (score += 3), evidence.push(`active but focused discussion (${issue.comments} comments)`);
  const ageDays = (now - Date.parse(issue.updated_at)) / 86_400_000;
  if (ageDays > 365) (score -= 10), risks.push(`no activity for ${Math.round(ageDays)} days; may be obsolete`);
  if (linkedPRs.some((p) => p.state === "closed")) risks.push(`earlier PR(s) ${linkedPRs.map((p) => `#${p.number}`).join(", ")} were closed; read why before starting`);
  if (hard) (score -= 8), risks.push("labels indicate performance/security/architecture work");
  const injection = detectInjection(body);
  if (injection.length) (score -= 30), risks.push("issue text contains instruction-like content (possible prompt injection)");
  if (repoMap && repoMap.testing.testFileCount === 0) risks.push("repository has no detected tests; regression testing needs new infrastructure");

  const difficulty: Candidate["difficulty"] = beginner || (docs && !hard) ? "beginner" : hard || issue.comments > 15 ? "advanced" : "intermediate";
  const skills = [...new Set([...(repoMap?.languages.slice(0, 2).map((l) => l.name) ?? []), ...(repoMap?.testing.frameworks.map((f) => f.name) ?? []), ...(docs ? ["technical writing"] : [])])];
  const uncertainty: Candidate["uncertainty"] = evidence.length >= 3 && files.length ? "low" : evidence.length >= 2 ? "medium" : "high";

  return {
    candidate: {
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      labels: issue.labels,
      score: Math.max(0, Math.min(100, score)),
      difficulty,
      uncertainty,
      skills,
      relevantFiles: files,
      reproducible: hasRepro || hasCode,
      evidence,
      risks
    }
  };
}

export interface ResearcherDeps {
  readonly github: GitHubClient;
}

export function createIssueResearcher(deps: ResearcherDeps): AgentDefinition<{ repo: string; repoMap?: RepoMap; limit?: number }, ResearchOutput> {
  return {
    name: "issue-researcher",
    description: "Finds real open GitHub issues, removes unsuitable/claimed/already-addressed ones, and ranks the rest with evidence and uncertainty.",
    capabilities: ["issues.discover", "issues.rank"],
    tools: ["github.issues", "github.comments", "github.timeline", "github.tree"],
    permissions: ["github:read"],
    constraints: { timeoutMs: 300_000, maxAttempts: 3, mayModifyFiles: false, requiresApproval: false },
    inputSchema: z.object({ repo: RepoRef, repoMap: RepoMapSchema.optional(), limit: z.number().int().positive().max(100).optional() }),
    outputSchema: ResearchOutputSchema,
    async run({ repo, repoMap, limit = 40 }) {
      const issues = await deps.github.openIssues(repo, limit);
      const meta = repoMap ? { defaultBranch: repoMap.defaultBranch } : { defaultBranch: (await deps.github.repo(repo)).default_branch };
      const tree = (await deps.github.tree(repo, meta.defaultBranch)).entries.filter((e) => e.type === "blob").map((e) => e.path);
      const candidates: Candidate[] = [];
      const excluded: ResearchOutput["excluded"] = [];
      for (const issue of issues) {
        const quick = assessIssue(issue, [], [], repoMap, tree);
        if ("excluded" in quick) {
          excluded.push({ number: issue.number, title: issue.title, reason: quick.excluded });
          continue;
        }
        // Only fetch discussion and cross-references for issues that survive the cheap filters.
        const [comments, linked] = await Promise.all([issue.comments ? deps.github.comments(repo, issue.number) : Promise.resolve([]), deps.github.linkedPullRequests(repo, issue.number)]);
        const full = assessIssue(issue, comments, linked, repoMap, tree);
        if ("excluded" in full) excluded.push({ number: issue.number, title: issue.title, reason: full.excluded });
        else candidates.push(full.candidate);
      }
      candidates.sort((a, b) => b.score - a.score || a.number - b.number);
      return { repo, scannedIssues: issues.length, candidates, excluded, researchedAt: new Date().toISOString() };
    }
  };
}
