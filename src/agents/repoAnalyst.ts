import { z } from "zod";
import { GitHubClient, RepoRef, type TreeEntry } from "../github.ts";
import { detectInjection } from "../security.ts";
import type { AgentDefinition } from "./types.ts";

export const RepoMapSchema = z.object({
  repo: z.string(),
  url: z.string(),
  defaultBranch: z.string(),
  description: z.string().nullable(),
  license: z.string().nullable(),
  archived: z.boolean(),
  languages: z.array(z.object({ name: z.string(), share: z.number() })),
  ecosystems: z.array(z.object({ name: z.string(), manifest: z.string() })),
  frameworks: z.array(z.object({ name: z.string(), evidence: z.string() })),
  testing: z.object({
    frameworks: z.array(z.object({ name: z.string(), evidence: z.string() })),
    testFileCount: z.number(),
    testDirs: z.array(z.string()),
    commands: z.array(z.object({ command: z.string(), evidence: z.string() }))
  }),
  modules: z.array(z.object({ path: z.string(), files: z.number(), sourceFiles: z.number() })),
  contribution: z.object({
    guides: z.array(z.string()),
    templates: z.array(z.string()),
    ci: z.array(z.string()),
    conventions: z.array(z.object({ name: z.string(), evidence: z.string() })),
    excerpt: z.string().nullable(),
    injectionFlags: z.array(z.string())
  }),
  fileCount: z.number(),
  treeTruncated: z.boolean(),
  analyzedAt: z.string()
});
export type RepoMap = z.infer<typeof RepoMapSchema>;

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|scala|vue|svelte)$/;
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)(\/|$)|(^|\/)(test|tests|spec)\.[a-z]+$|[._-](test|spec)\.[a-z]+$|_test\.(go|py)$|^test_.*\.py$|\/test_[^/]*\.py$/;

const MANIFESTS: Record<string, string> = {
  "package.json": "npm",
  "pyproject.toml": "python",
  "requirements.txt": "python",
  "setup.py": "python",
  "go.mod": "go",
  "Cargo.toml": "rust",
  "pom.xml": "maven",
  "build.gradle": "gradle",
  "build.gradle.kts": "gradle",
  Gemfile: "ruby",
  "composer.json": "php"
};

const JS_FRAMEWORKS: Record<string, string> = {
  react: "React", next: "Next.js", vue: "Vue", svelte: "Svelte", express: "Express", fastify: "Fastify",
  "@nestjs/core": "NestJS", "@angular/core": "Angular", electron: "Electron", koa: "Koa", hono: "Hono"
};
const JS_TEST: Record<string, string> = { vitest: "Vitest", jest: "Jest", mocha: "Mocha", ava: "AVA", "@playwright/test": "Playwright", cypress: "Cypress", tap: "tap", uvu: "uvu" };
const PY_HINTS: Record<string, string> = { django: "Django", flask: "Flask", fastapi: "FastAPI", pytest: "pytest", numpy: "NumPy", pandas: "pandas", torch: "PyTorch" };
const CONVENTION_FILES: Record<string, string> = {
  ".editorconfig": "EditorConfig", ".prettierrc": "Prettier", "biome.json": "Biome", ".eslintrc": "ESLint", "eslint.config.js": "ESLint",
  "eslint.config.mjs": "ESLint", ".pre-commit-config.yaml": "pre-commit", "ruff.toml": "Ruff", ".flake8": "flake8", "rustfmt.toml": "rustfmt",
  ".golangci.yml": "golangci-lint", "commitlint.config.js": "commitlint", "tsconfig.json": "TypeScript"
};

export interface AnalystDeps {
  readonly github: GitHubClient;
}

/** Pure analysis over fetched data, separated so it is unit-testable without the network. */
export function buildRepoMap(input: {
  meta: Awaited<ReturnType<GitHubClient["repo"]>>;
  languages: Record<string, number>;
  tree: { entries: TreeEntry[]; truncated: boolean };
  files: Record<string, string | undefined>;
}): RepoMap {
  const { meta, languages, tree, files } = input;
  const blobs = tree.entries.filter((e) => e.type === "blob").map((e) => e.path);
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  const ecosystems = blobs.filter((p) => MANIFESTS[base(p)] && depth(p) <= 1).map((p) => ({ name: MANIFESTS[base(p)]!, manifest: p }));

  const frameworks: RepoMap["frameworks"] = [];
  const testFrameworks: RepoMap["testing"]["frameworks"] = [];
  const commands: RepoMap["testing"]["commands"] = [];
  const pkgRaw = files["package.json"];
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      for (const [dep, name] of Object.entries(JS_FRAMEWORKS)) if (deps[dep]) frameworks.push({ name, evidence: `package.json depends on ${dep}` });
      for (const [dep, name] of Object.entries(JS_TEST)) if (deps[dep]) testFrameworks.push({ name, evidence: `package.json depends on ${dep}` });
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) commands.push({ command: "npm test", evidence: `package.json scripts.test = ${pkg.scripts.test}` });
    } catch {
      frameworks.push({ name: "unparseable package.json", evidence: "package.json is not valid JSON" });
    }
  }
  const pyText = `${files["pyproject.toml"] ?? ""}\n${files["requirements.txt"] ?? ""}`.toLowerCase();
  for (const [dep, name] of Object.entries(PY_HINTS)) {
    if (new RegExp(`(^|[^a-z])${dep}([^a-z]|$)`).test(pyText)) (dep === "pytest" ? testFrameworks : frameworks).push({ name, evidence: `python manifest mentions ${dep}` });
  }
  if (pyText.includes("pytest") || blobs.some((p) => /(^|\/)(pytest\.ini|conftest\.py)$/.test(p))) commands.push({ command: "pytest", evidence: "pytest configuration or dependency present" });
  if (files["go.mod"]) commands.push({ command: "go test ./...", evidence: "go.mod present" });
  if (files["Cargo.toml"]) commands.push({ command: "cargo test", evidence: "Cargo.toml present" });

  const testFiles = blobs.filter((p) => SOURCE_EXT.test(p) && TEST_FILE.test(p));
  const testDirs = [...new Set(testFiles.map((p) => p.split("/").slice(0, Math.max(1, p.split("/").findIndex((s) => /^(test|tests|__tests__|spec)$/.test(s)) + 1)).join("/")))].slice(0, 10);

  const modules = new Map<string, { files: number; sourceFiles: number }>();
  for (const p of blobs) {
    const parts = p.split("/");
    const key = parts.length === 1 ? "(root)" : parts[0] === "src" || parts[0] === "packages" || parts[0] === "lib" ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : parts[0]!;
    const m = modules.get(key) ?? { files: 0, sourceFiles: 0 };
    m.files++;
    if (SOURCE_EXT.test(p) && !TEST_FILE.test(p)) m.sourceFiles++;
    modules.set(key, m);
  }

  const guides = blobs.filter((p) => /(^|\/)(CONTRIBUTING|CODE_OF_CONDUCT|DEVELOPMENT|HACKING|GOVERNANCE)(\.[a-z]+)?$/i.test(p) && depth(p) <= 2);
  const templates = blobs.filter((p) => /^\.github\/(ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE|pull_request_template)/i.test(p));
  const ci = blobs.filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p) || /^(\.gitlab-ci\.yml|\.circleci\/config\.yml|azure-pipelines\.yml)$/.test(p));
  const conventions = blobs.filter((p) => depth(p) === 0 && CONVENTION_FILES[p]).map((p) => ({ name: CONVENTION_FILES[p]!, evidence: p }));
  const contributing = guides.find((g) => /CONTRIBUTING/i.test(g));
  const contribText = contributing ? files[contributing] : undefined;

  return RepoMapSchema.parse({
    repo: meta.full_name,
    url: meta.html_url,
    defaultBranch: meta.default_branch,
    description: meta.description,
    license: meta.license?.spdx_id ?? null,
    archived: meta.archived,
    languages: Object.entries(languages).sort((a, b) => b[1] - a[1]).map(([name, bytes]) => ({ name, share: Math.round((bytes / total) * 1000) / 10 })),
    ecosystems,
    frameworks,
    testing: { frameworks: testFrameworks, testFileCount: testFiles.length, testDirs, commands },
    modules: [...modules.entries()].map(([path, m]) => ({ path, ...m })).sort((a, b) => b.files - a.files).slice(0, 25),
    contribution: {
      guides,
      templates,
      ci,
      conventions,
      excerpt: contribText ? contribText.slice(0, 1500) : null,
      injectionFlags: contribText ? detectInjection(contribText) : []
    },
    fileCount: blobs.length,
    treeTruncated: tree.truncated,
    analyzedAt: new Date().toISOString()
  });
}

const base = (p: string) => p.split("/").pop()!;
const depth = (p: string) => p.split("/").length - 1;

export function createRepoAnalyst(deps: AnalystDeps): AgentDefinition<{ repo: string }, RepoMap> {
  return {
    name: "repository-analyst",
    description: "Maps a repository's languages, ecosystems, frameworks, tests, modules and contribution conventions from real GitHub data.",
    capabilities: ["repo.read", "repo.analyze"],
    tools: ["github.repo", "github.tree", "github.contents", "github.languages"],
    permissions: ["github:read"],
    constraints: { timeoutMs: 120_000, maxAttempts: 3, mayModifyFiles: false, requiresApproval: false },
    inputSchema: z.object({ repo: RepoRef }),
    outputSchema: RepoMapSchema,
    async run({ repo }) {
      const meta = await deps.github.repo(repo);
      const [languages, tree] = await Promise.all([deps.github.languages(repo), deps.github.tree(repo, meta.default_branch)]);
      const wanted = tree.entries
        .filter((e) => e.type === "blob" && ((depth(e.path) === 0 && (MANIFESTS[e.path] || /^CONTRIBUTING/i.test(e.path))) || /^(\.github|docs)\/CONTRIBUTING/i.test(e.path)))
        .map((e) => e.path);
      const files: Record<string, string | undefined> = {};
      await Promise.all(wanted.map(async (p) => (files[p] = await deps.github.file(repo, p, meta.default_branch))));
      return buildRepoMap({ meta, languages, tree, files });
    }
  };
}
