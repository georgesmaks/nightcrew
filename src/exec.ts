import { spawn } from "node:child_process";
import { scrubbedEnv } from "./security.ts";

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Keep at most this many bytes of each stream (the tail). */
  maxOutputBytes?: number;
}

/**
 * Runs a program without a shell (no injection through arguments), in its own process group so a
 * timeout or cancellation kills the whole tree. Repository code gets a secret-free environment.
 */
export function run(cmd: string, args: readonly string[], opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  const max = opts.maxOutputBytes ?? 200_000;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? scrubbedEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const keep = (buf: string, chunk: Buffer) => (buf + chunk.toString("utf8")).slice(-max);
    child.stdout.on("data", (c: Buffer) => (stdout = keep(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = keep(stderr, c)));
    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);
    const onAbort = () => killTree();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

export async function git(cwd: string, args: readonly string[], timeoutMs = 120_000): Promise<string> {
  const r = await run("git", args, { cwd, timeoutMs, env: { ...scrubbedEnv(), GIT_TERMINAL_PROMPT: "0" } });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (${r.code}): ${r.stderr.trim().slice(-500)}`);
  return r.stdout.trim();
}
