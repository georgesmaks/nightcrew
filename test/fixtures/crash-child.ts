// Child process for the pull-the-plug test: advances a task whose developer step never returns,
// so the parent can SIGKILL this process mid-implementation.
import { makeDeps } from "./harness.ts";
import { Orchestrator } from "../../src/workflow.ts";

const [root, taskId] = process.argv.slice(2) as [string, string];
const orchestrator = new Orchestrator(makeDeps(root, { hangOnBuild: true }));
await orchestrator.advance(taskId);
