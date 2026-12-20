import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "./exec.ts";
import type { TestReport } from "./agents/schemas.ts";

export interface Commands {
  test: string[] | null;
  install: string[] | null;
}

/** Detects how to install and test a checkout from its own manifests. Lifecycle scripts are disabled on install. */
export function detectCommands(dir: string): Commands {
  const has = (f: string) => existsSync(join(dir, f));
  if (has("package.json")) {
    let test: string[] | null = null;
    let deps = 0;
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string>; dependencies?: object; devDependencies?: object };
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) test = ["npm", "test", "--silent"];
      deps = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
    } catch {
      test = null;
    }
    if (deps === 0) return { test, install: null };
    const install = has("package-lock.json") ? ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"] : ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"];
    return { test, install };
  }
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.py") || has("requirements.txt")) return { test: ["python3", "-m", "pytest", "-q"], install: null };
  if (has("go.mod")) return { test: ["go", "test", "./..."], install: null };
  if (has("Cargo.toml")) return { test: ["cargo", "test"], install: null };
  return { test: null, install: null };
}

/** Runs the project's tests in the worktree with a secret-free env and a hard timeout. Reports exactly what happened. */
export async function runTests(dir: string, cmds: Commands, timeoutMs: number, signal?: AbortSignal): Promise<TestReport> {
  if (!cmds.test) return { command: null, ran: false, passed: false, exitCode: null, timedOut: false, durationMs: 0, outputTail: "", note: "no test command detected" };
  if (cmds.install && !existsSync(join(dir, "node_modules")) && cmds.install[0] === "npm") {
    const inst = await run(cmds.install[0], cmds.install.slice(1), { cwd: dir, timeoutMs, signal });
    if (inst.code !== 0) {
      return { command: cmds.install.join(" "), ran: true, passed: false, exitCode: inst.code, timedOut: inst.timedOut, durationMs: inst.durationMs, outputTail: tail(inst.stdout + inst.stderr), note: "dependency install failed" };
    }
  }
  const r = await run(cmds.test[0]!, cmds.test.slice(1), { cwd: dir, timeoutMs, signal });
  return {
    command: cmds.test.join(" "),
    ran: true,
    passed: r.code === 0 && !r.timedOut,
    exitCode: r.code,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    outputTail: tail(`${r.stdout}\n${r.stderr}`),
    note: r.timedOut ? `timed out after ${timeoutMs} ms` : null
  };
}

const tail = (s: string, n = 4000) => (s.length > n ? s.slice(-n) : s).trim();
