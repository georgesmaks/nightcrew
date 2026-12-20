import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { logToFile, logger } from "./log.ts";
import { createRepoAnalyst } from "./agents/repoAnalyst.ts";
import { createIssueResearcher } from "./agents/issueResearcher.ts";
import { invokeAgent } from "./agents/types.ts";
import { createDeps } from "./wiring.ts";
import { Orchestrator, PLAN_GATE, PUBLISH_GATE } from "./workflow.ts";
import { NightShift } from "./nightshift.ts";
import { detectCommands, runTests } from "./testRunner.ts";
import { taskId as makeTaskId } from "./store.ts";
import type { Prepared } from "./agents/schemas.ts";

const USAGE = `nightcrew <command>

Understand
  analyze <owner/repo>                  Repository Analyst: grounded architecture map
  issues <owner/repo> [--enqueue N]     Issue Researcher: ranked candidates; optionally queue the top N
  agents                                The agent registry (capabilities, tools, permissions, limits)

Interactive contribution
  enqueue <owner/repo> <issue>          Queue one issue as a task
  run <task>                            Run/resume a task's Omega workflow to its next gate or end
  approve <task> [--reason R]           Approve the pending gate (plan, or publish), then continue
  reject <task> [--reason R]            Reject the pending gate ("find another issue")
  instruct <task> <text>                Add an instruction the agents must follow
  protect <task> <path>                 Forbid changes under a path ("do not touch the database layer")
  retest <task>                         Run the task's tests again in its worktree
  cancel <task>                         Stop the task's active agent (in a running night shift)
  status [task]                         Queue overview, or one task's artifacts and checkpoint
  recheck <task>                        Re-run tests, SonarQube (with fixes) and review for a task at the publish gate
  sonar [owner/repo]                    SonarQube Cloud analysis of this checkout's main branch (needs SONAR_TOKEN, SONAR_ORGANIZATION)

Autonomous night shift
  nightshift <owner/repo>... [--auto-approve-plans] [--min-score S]
  pause | resume | stop                 Control a running night shift

Tasks are named <owner/repo>#<issue>.
`;

async function main(argv: string[]): Promise<number> {
  const config = loadConfig();
  mkdirSync(config.stateDirAbs, { recursive: true });
  logToFile(join(config.runsDirAbs, "nightcrew.log.jsonl"));
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { reason: { type: "string" }, enqueue: { type: "string" }, "auto-approve-plans": { type: "boolean" }, "min-score": { type: "string" } }
  });
  const [command, ...rest] = positionals;
  if (!command || command === "help") return void process.stdout.write(USAGE), 0;
  const deps = createDeps(config);
  const { store, github } = deps;
  const me = process.env.NIGHTCREW_APPROVER || userInfo().username;

  switch (command) {
    case "analyze": {
      const repo = need(rest[0], "owner/repo");
      const map = await invokeAgent(createRepoAnalyst({ github }), { repo }, { taskId: `analyze:${repo}` });
      store.saveArtifact(`repo:${repo}`, "repomap", map);
      console.log(JSON.stringify(map, null, 2));
      return 0;
    }
    case "issues": {
      const repo = need(rest[0], "owner/repo");
      const repoMap = await invokeAgent(createRepoAnalyst({ github }), { repo }, { taskId: `analyze:${repo}` });
      const research = await invokeAgent(createIssueResearcher({ github }), { repo, repoMap }, { taskId: `research:${repo}` });
      store.saveArtifact(`repo:${repo}`, "repomap", repoMap);
      store.saveArtifact(`repo:${repo}`, "research", research);
      for (const c of research.candidates.slice(0, 15)) {
        console.log(`#${c.number} [score ${c.score}] ${c.difficulty}, ${c.uncertainty} uncertainty: ${c.title}\n    ${c.url}`);
        if (c.relevantFiles.length) console.log(`    files: ${c.relevantFiles.join(", ")}`);
        if (c.skills.length) console.log(`    skills: ${c.skills.join(", ")}`);
        for (const e of c.evidence) console.log(`    + ${e}`);
        for (const r of c.risks) console.log(`    - ${r}`);
      }
      for (const x of research.excluded.slice(0, 10)) console.log(`excluded #${x.number}: ${x.reason}`);
      console.log(`scanned ${research.scannedIssues}, suitable ${research.candidates.length}, excluded ${research.excluded.length}`);
      const n = Number(values.enqueue ?? 0);
      for (const c of research.candidates.slice(0, n)) if (store.enqueue({ repo, issueNumber: c.number, title: c.title, priority: c.score })) console.log(`queued ${makeTaskId(repo, c.number)}`);
      return 0;
    }
    case "agents": {
      console.log(JSON.stringify(new Orchestrator(deps).registry.describe(), null, 2));
      return 0;
    }
    case "enqueue": {
      const repo = need(rest[0], "owner/repo");
      const n = Number(need(rest[1], "issue number"));
      const issue = await github.issue(repo, n);
      if (issue.state !== "open") throw new Error(`#${n} is ${issue.state}`);
      console.log(store.enqueue({ repo, issueNumber: n, title: issue.title, priority: 100 }) ? `queued ${makeTaskId(repo, n)}` : `${makeTaskId(repo, n)} already exists`);
      return 0;
    }
    case "run": {
      const id = taskArg(rest[0], store);
      const t = store.get(id)!;
      if (t.status === "running") throw new Error(`${id} is marked running; if no process is working on it, it was interrupted: \`nightcrew status ${id}\` shows its checkpoint and \`run\` resumes it after \`nightcrew requeue ${id}\``);
      if (t.status === "queued") store.update(id, { attempts: t.attempts + 1 });
      return report(await new Orchestrator(deps).advance(id), id);
    }
    case "requeue": {
      const id = taskArg(rest[0], store);
      store.update(id, { status: "queued" });
      console.log(`${id} queued; it resumes from its last checkpoint`);
      return 0;
    }
    case "approve":
    case "reject": {
      const id = taskArg(rest[0], store);
      const t = store.get(id)!;
      const gate = t.status === "awaiting_plan_approval" ? PLAN_GATE : t.status === "awaiting_publish_approval" ? PUBLISH_GATE : undefined;
      if (!gate) throw new Error(`${id} is ${t.status}; nothing to ${command}`);
      const o = new Orchestrator(deps);
      o.decide(id, gate, command === "approve", values.reason ?? (command === "approve" ? "approved" : "rejected"), me);
      return report(await o.advance(id), id);
    }
    case "instruct": {
      const id = taskArg(rest[0], store);
      store.addInstruction(id, need(rest.slice(1).join(" ") || undefined, "instruction text"));
      logger.info("instruction.added", rest.slice(1).join(" "), { taskId: id });
      return 0;
    }
    case "protect": {
      const id = taskArg(rest[0], store);
      store.addInstruction(id, `PROTECT:${need(rest[1], "path")}`);
      logger.info("instruction.protect", `agents may not modify ${rest[1]}`, { taskId: id });
      return 0;
    }
    case "retest": {
      const id = taskArg(rest[0], store);
      const prepared = store.artifacts(id).prepare?.value as Prepared | undefined;
      if (!prepared) throw new Error(`${id} has no worktree yet`);
      const r = await runTests(prepared.workspace.path, detectCommands(prepared.workspace.path), config.testTimeoutMs);
      store.saveArtifact(id, "retest", r);
      console.log(`${r.command ?? "(no test command)"}: ${r.ran ? (r.passed ? "PASS" : "FAIL") : r.note}\n${r.outputTail}`);
      return r.passed ? 0 : 1;
    }
    case "recheck": {
      const id = taskArg(rest[0], store);
      const r = await new Orchestrator(deps).recheck(id);
      const s = r.quality?.finalSonar;
      console.log(`${id}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`);
      if (r.quality) {
        for (const it of r.quality.iterations) console.log(`  iteration ${it.iteration}: tests ${it.tests.passed ? "PASS" : "FAIL"}, sonar ${it.sonar.status} gate=${it.sonar.qualityGate} findings=${it.sonar.findingsInChangedFiles.map((f) => `${f.rule}@${f.file}:${f.line}`).join(", ") || "none"}${it.fix ? ` → developer fix ${it.fix.commit?.slice(0, 7)}` : ""}`);
        console.log(`  final sonar: ${s?.status} gate=${s?.qualityGate} ${s?.dashboardUrl ?? ""}`);
      }
      if (r.review) console.log(`  review: ${r.review.approved ? "approved" : "rejected"}: ${r.review.summary.slice(0, 300)}`);
      return r.status === "awaiting_publish_approval" && !r.reason ? 0 : 1;
    }
    case "sonar": {
      // Analyses this checkout's default branch (main) in SonarQube Cloud and reports the real gate.
      const repo = rest[0] ?? "pranav7796/nightcrew";
      const r = await deps.sonar({ repo, dir: process.cwd(), branch: null, changedFiles: [] });
      store.saveArtifact(`repo:${repo}`, "sonar-main", r);
      console.log(JSON.stringify({ status: r.status, projectKey: r.projectKey, qualityGate: r.qualityGate, dashboardUrl: r.dashboardUrl, note: r.note }, null, 2));
      return r.status === "analyzed" && r.qualityGate === "OK" ? 0 : 1;
    }
    case "cancel":
      store.requestControl(taskArg(rest[0], store), "cancel");
      console.log("cancel requested; the running night shift stops the active agent within one tick");
      return 0;
    case "pause":
    case "resume":
    case "stop":
      store.requestControl("nightshift", command);
      if (command !== "stop") store.setFlag("paused", command === "pause");
      console.log(`${command} recorded`);
      return 0;
    case "status": {
      if (rest[0]) {
        const id = taskArg(rest[0], store);
        const t = store.get(id)!;
        const cp = t.checkpoint ? JSON.parse(t.checkpoint) : null;
        console.log(JSON.stringify({ ...t, checkpoint: cp && { phase: cp.phase, superstep: cp.superstep, completed: cp.completedNodeIds, next: cp.nextNodeIds }, instructions: JSON.parse(t.instructions), artifacts: store.artifacts(id) }, null, 2));
        return 0;
      }
      for (const t of store.list()) console.log(`${t.status.padEnd(26)} ${t.id.padEnd(40)} attempts=${t.attempts} ${t.error ? `error=${t.error.slice(0, 80)}` : ""}`);
      console.log(`tirion runs=${store.counter("tirion_runs")} model steps=${store.counter("tirion_model_steps")}/${config.maxModelCalls} night shift=${Math.round(store.counter("nightshift_ms") / 60_000)}min paused=${store.counter("paused") === 1}`);
      return 0;
    }
    case "nightshift": {
      if (!rest.length) throw new Error("name at least one owner/repo");
      const shift = new NightShift(deps, new Orchestrator(deps), {
        repos: rest,
        autoApprovePlans: Boolean(values["auto-approve-plans"]),
        approver: `${me} (standing approval via --auto-approve-plans)`,
        minScore: Number(values["min-score"] ?? 60),
        maxEnqueuePerScan: 5
      });
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => shift.stop("signal"));
      const reason = await shift.run();
      writeFileSync(join(config.runsDirAbs, `nightshift-summary-${Date.now()}.json`), JSON.stringify({ stoppedBecause: reason, tasks: store.list().map(({ id, status, attempts, error }) => ({ id, status, attempts, error })) }, null, 2));
      return reason === "lock" ? 1 : 0;
    }
    default:
      process.stdout.write(USAGE);
      return 1;
  }
}

function report(r: { status: string; reason?: string }, id: string): number {
  console.log(`${id}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`);
  if (r.status === "awaiting_plan_approval") console.log(`review the plan with \`nightcrew status ${id}\`, then \`nightcrew approve ${id}\` or \`nightcrew reject ${id}\``);
  if (r.status === "awaiting_publish_approval") console.log(`review the diff and checks with \`nightcrew status ${id}\`, then \`nightcrew approve ${id}\` to push a draft PR`);
  return r.status === "failed" ? 1 : 0;
}

function taskArg(v: string | undefined, store: { get(id: string): unknown }): string {
  const id = need(v, "task (owner/repo#issue)");
  if (!store.get(id)) throw new Error(`no task ${id}`);
  return id;
}

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined || v === "") throw new Error(`missing ${what}\n\n${USAGE}`);
  return v;
};

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    logger.error("cli.failed", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
);
