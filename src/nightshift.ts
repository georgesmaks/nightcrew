import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "./log.ts";
import { invokeAgent } from "./agents/types.ts";
import { createRepoAnalyst } from "./agents/repoAnalyst.ts";
import { createIssueResearcher } from "./agents/issueResearcher.ts";
import { PLAN_GATE, type Orchestrator } from "./workflow.ts";
import type { WorkforceDeps } from "./agents/deps.ts";

export interface NightShiftOptions {
  readonly repos: readonly string[];
  /** A standing plan approval the user grants when starting the shift. Publishing is never auto-approved. */
  readonly autoApprovePlans: boolean;
  readonly approver: string;
  readonly minScore: number;
  readonly maxEnqueuePerScan: number;
  readonly tickMs?: number;
  readonly heartbeatMs?: number;
}

type StopReason = "duration limit" | "task limit" | "model budget" | "signal" | "lock";

/**
 * The autonomous worker. Each tick: apply controls, enforce limits, rescan on schedule, start queued
 * tasks up to the concurrency limit. Limits and progress live in SQLite, so they hold across restarts.
 * When nothing is eligible it waits and says so; it never invents work.
 */
export class NightShift {
  private running = new Map<string, Promise<unknown>>();
  private stopping: StopReason | undefined;
  private idleLogged = false;
  private lastTick = Date.now();
  private lastHeartbeat = 0;

  constructor(private readonly deps: WorkforceDeps, private readonly orchestrator: Orchestrator, private readonly opts: NightShiftOptions) {}

  stop(reason: StopReason = "signal"): void {
    this.stopping ??= reason;
  }

  private get lockPath(): string {
    return join(this.deps.config.stateDirAbs, "nightshift.lock");
  }

  private acquireLock(): boolean {
    if (existsSync(this.lockPath)) {
      const pid = Number(readFileSync(this.lockPath, "utf8"));
      if (pid && pid !== process.pid && alive(pid)) {
        logger.error("nightshift.locked", `another night shift (pid ${pid}) is running`);
        return false;
      }
      logger.warn("nightshift.stale_lock", `previous worker (pid ${pid}) is gone; taking over`);
    }
    writeFileSync(this.lockPath, String(process.pid));
    return true;
  }

  /** Tasks left `running` by a killed process are re-queued; their Omega checkpoint is kept for resume. */
  recoverInterrupted(): string[] {
    const recovered: string[] = [];
    for (const t of this.deps.store.list("running")) {
      if (this.running.has(t.id)) continue;
      this.deps.store.update(t.id, { status: "queued" });
      recovered.push(t.id);
      const cp = t.checkpoint ? (JSON.parse(t.checkpoint) as { phase: string; completedNodeIds: string[]; nextNodeIds: string[] }) : undefined;
      logger.warn("recovery.requeued", cp ? `interrupted task will resume from its ${cp.phase} checkpoint; done [${cp.completedNodeIds.join(", ")}], next [${cp.nextNodeIds.join(", ")}]` : "interrupted before its first checkpoint; will start over", { taskId: t.id });
    }
    return recovered;
  }

  async run(): Promise<StopReason> {
    if (!this.acquireLock()) return "lock";
    const { config, store } = this.deps;
    logger.info("nightshift.start", `repos=${this.opts.repos.join(",")} autoApprovePlans=${this.opts.autoApprovePlans} limits: duration=${config.maxDurationMs}ms tasks=${config.maxTasks} modelSteps=${config.maxModelCalls} concurrency=${config.maxConcurrency} retries=${config.maxRetries}`);
    this.recoverInterrupted();
    try {
      while (!this.stopping) {
        await this.tick();
        await sleep(this.opts.tickMs ?? 5_000);
      }
      logger.info("nightshift.draining", `stopping (${this.stopping}); waiting for ${this.running.size} active task(s)`);
      await Promise.allSettled(this.running.values());
    } finally {
      rmSync(this.lockPath, { force: true });
    }
    logger.info("nightshift.stop", `stopped: ${this.stopping}; elapsed ${Math.round(store.counter("nightshift_ms") / 60_000)} min; ${store.counter("nightshift_tasks_finished")} task(s) finished`);
    return this.stopping!;
  }

  async tick(): Promise<void> {
    const { config, store } = this.deps;
    const now = Date.now();
    store.bump("nightshift_ms", now - this.lastTick);
    this.lastTick = now;

    for (const c of store.takeControls()) {
      if (c.action === "pause") store.setFlag("paused", true), logger.warn("control.pause", "autonomous execution paused by user");
      else if (c.action === "resume") store.setFlag("paused", false), logger.info("control.resume", "autonomous execution resumed by user");
      else if (c.action === "cancel") logger.warn("control.cancel", this.orchestrator.cancel(c.target) ? "stopping the active agent" : "task was not running here", { taskId: c.target });
      else if (c.action === "stop") this.stop("signal");
    }

    if (store.counter("nightshift_ms") >= config.maxDurationMs) return this.stop("duration limit");
    if (store.counter("nightshift_tasks_finished") >= config.maxTasks) return this.stop("task limit");
    if (store.counter("tirion_model_steps") >= config.maxModelCalls) return this.stop("model budget");

    if (now - this.lastHeartbeat >= (this.opts.heartbeatMs ?? 600_000)) {
      this.lastHeartbeat = now;
      const by = (s: Parameters<typeof store.list>[0]) => store.list(s).length;
      logger.info("nightshift.heartbeat", `queued=${by("queued")} running=${this.running.size} awaiting_plan=${by("awaiting_plan_approval")} awaiting_publish=${by("awaiting_publish_approval")} succeeded=${by("succeeded")} failed=${by("failed")} rejected=${by("rejected")} paused=${store.counter("paused") === 1} modelSteps=${store.counter("tirion_model_steps")}/${config.maxModelCalls}`);
    }
    if (store.counter("paused") === 1) return;

    if (now - store.counter("last_scan_at") >= config.scanIntervalMs) await this.scan();

    if (this.opts.autoApprovePlans) {
      for (const t of store.list("awaiting_plan_approval")) this.orchestrator.decide(t.id, PLAN_GATE, true, "standing approval granted when the night shift was started", this.opts.approver);
    }

    let started = false;
    while (this.running.size < config.maxConcurrency) {
      const task = store.claimNext();
      if (!task) break;
      started = true;
      this.idleLogged = false;
      logger.info("task.claimed", `attempt ${task.attempts}: #${task.issueNumber} ${task.title}`, { taskId: task.id });
      const p = this.orchestrator
        .advance(task.id)
        .then((r) => {
          if (["succeeded", "failed", "rejected", "cancelled", "awaiting_publish_approval"].includes(r.status)) store.bump("nightshift_tasks_finished");
        })
        .catch((err: unknown) => logger.error("task.crashed", err instanceof Error ? err.message : String(err), { taskId: task.id }))
        .finally(() => this.running.delete(task.id));
      this.running.set(task.id, p);
    }
    if (!started && this.running.size === 0 && !this.idleLogged) {
      this.idleLogged = true;
      const next = new Date(store.counter("last_scan_at") + config.scanIntervalMs).toISOString();
      const waiting = store.list("awaiting_plan_approval").length + store.list("awaiting_publish_approval").length;
      logger.info("nightshift.idle", `no eligible queued work${waiting ? ` (${waiting} task(s) wait for human approval)` : ""}; next scan at ${next}`);
    }
  }

  /** Re-reads each repository and its open issues (no model calls) and enqueues new eligible candidates. */
  async scan(): Promise<void> {
    const { store, github } = this.deps;
    store.setCounter("last_scan_at", Date.now());
    for (const repo of this.opts.repos) {
      try {
        const repoMap = await invokeAgent(createRepoAnalyst({ github }), { repo }, { taskId: `scan:${repo}` });
        store.saveArtifact(`repo:${repo}`, "repomap", repoMap);
        const research = await invokeAgent(createIssueResearcher({ github }), { repo, repoMap }, { taskId: `scan:${repo}` });
        store.saveArtifact(`repo:${repo}`, "research", research);
        let added = 0;
        for (const c of research.candidates) {
          if (c.score < this.opts.minScore || added >= this.opts.maxEnqueuePerScan) continue;
          if (store.enqueue({ repo, issueNumber: c.number, title: c.title, priority: c.score })) added++;
        }
        logger.info("scan.done", `${repo}: scanned ${research.scannedIssues} open issue(s), ${research.candidates.length} suitable, ${research.excluded.length} excluded, ${added} newly queued (min score ${this.opts.minScore})`, { agent: "issue-researcher" });
      } catch (err) {
        logger.error("scan.failed", `${repo}: ${err instanceof Error ? err.message : String(err)}`, { agent: "issue-researcher" });
      }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
