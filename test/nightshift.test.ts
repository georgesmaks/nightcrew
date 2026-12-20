import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NightShift } from "../src/nightshift.ts";
import { Orchestrator } from "../src/workflow.ts";
import { logToFile, stopLogToFile } from "../src/log.ts";
import { REPO, effects, makeDeps, makeOrigin } from "./fixtures/harness.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-ns-"));
  makeOrigin(root);
});
afterEach(() => {
  stopLogToFile();
  rmSync(root, { recursive: true, force: true });
});

describe("night shift", () => {
  it("scans real issues, works the eligible one under a standing plan approval, never auto-publishes, and stops at the task limit", async () => {
    const deps = makeDeps(root);
    (deps.config as { maxTasks: number }).maxTasks = 1;
    logToFile(join(root, "runs", "log.jsonl"));
    const shift = new NightShift(deps, new Orchestrator(deps), { repos: [REPO], autoApprovePlans: true, approver: "tester", minScore: 60, maxEnqueuePerScan: 5, tickMs: 20, heartbeatMs: 1_000_000 });
    const reason = await shift.run();
    expect(reason).toBe("task limit");
    const tasks = deps.store.list();
    expect(tasks.map((t) => t.id)).toEqual([`${REPO}#7`]); // the discussion issue was excluded, not invented into work
    expect(tasks[0]!.status).toBe("awaiting_publish_approval"); // publishing still needs a human
    expect(effects(root).filter((e) => e.kind === "pr")).toHaveLength(0);
    const log = readFileSync(join(root, "runs", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; message: string });
    expect(log.find((l) => l.event === "scan.done")?.message).toMatch(/scanned 2 open issue\(s\), 1 suitable, 1 excluded, 1 newly queued/);
    expect(log.some((l) => l.event === "approval.recorded" && /standing|tester/.test(l.message))).toBe(true);
    deps.store.close();
  }, 60_000);

  const opts = { repos: [] as string[], autoApprovePlans: false, approver: "t", minScore: 60, maxEnqueuePerScan: 1, tickMs: 10, heartbeatMs: 1_000_000 };

  it("honours a duration budget already spent before a restart", async () => {
    const deps = makeDeps(root);
    deps.store.setCounter("nightshift_ms", deps.config.maxDurationMs);
    expect(await new NightShift(deps, new Orchestrator(deps), opts).run()).toBe("duration limit");
    deps.store.close();
  });

  it("does not claim work while paused, and resumes on request", async () => {
    const deps = makeDeps(root);
    deps.store.setCounter("last_scan_at", Date.now()); // no scan in this test
    deps.store.enqueue({ repo: REPO, issueNumber: 11, title: "x", priority: 1 });
    const shift = new NightShift(deps, new Orchestrator(deps), opts);
    deps.store.requestControl("nightshift", "pause");
    await shift.tick();
    expect(deps.store.get(`${REPO}#11`)?.status).toBe("queued");
    deps.store.update(`${REPO}#11`, { status: "cancelled" }); // keep the resumed tick from starting a workflow after the store closes
    deps.store.requestControl("nightshift", "stop");
    deps.store.requestControl("nightshift", "resume");
    await shift.tick();
    expect(deps.store.counter("paused")).toBe(0);
    deps.store.close();
  });

  it("refuses to start while another live worker holds the lock", async () => {
    const deps = makeDeps(root);
    const other = spawn("sleep", ["30"]);
    mkdirSync(deps.config.stateDirAbs, { recursive: true });
    writeFileSync(join(deps.config.stateDirAbs, "nightshift.lock"), String(other.pid));
    try {
      expect(await new NightShift(deps, new Orchestrator(deps), opts).run()).toBe("lock");
    } finally {
      other.kill("SIGKILL");
      deps.store.close();
    }
  });

  it("re-queues tasks a killed worker left running, keeping their checkpoint", () => {
    const deps = makeDeps(root);
    deps.store.enqueue({ repo: REPO, issueNumber: 9, title: "x", priority: 1 });
    deps.store.claimNext();
    deps.store.update(`${REPO}#9`, { checkpoint: JSON.stringify({ phase: "after_superstep", completedNodeIds: ["input", "prepare"], nextNodeIds: ["investigate"] }) });
    const shift = new NightShift(deps, new Orchestrator(deps), { repos: [], autoApprovePlans: false, approver: "t", minScore: 60, maxEnqueuePerScan: 1 });
    expect(shift.recoverInterrupted()).toEqual([`${REPO}#9`]);
    expect(deps.store.get(`${REPO}#9`)?.status).toBe("queued");
    expect(deps.store.get(`${REPO}#9`)?.checkpoint).toContain("investigate");
    deps.store.close();
  });
});
