# NightCrew

An autonomous, checkpointed open-source engineering workforce for GSoC aspirants. **Omega** orchestrates and
checkpoints the workflow, **Tirion** does the coding, **SonarQube Cloud** checks quality, and a human approves
the plan before any file changes and approves every publish.

**AI tools used during development:** Tirion, Claude, and ChatGPT. Tirion is the coding agent that NightCrew invokes in its workflow.

## Workflow (one Omega graph per task)

```
input → prepare → investigate → [plan_approval] → implement → quality → review → [publish_approval] → publish → final
```

| Step | Who | What it actually does |
| --- | --- | --- |
| prepare | orchestrator | Fetches the issue and its discussion, creates a git worktree on `nightcrew/issue-<n>` (never the default branch), and detects the test command |
| investigate | Investigation Agent | Headless Tirion in `ask` mode (read-only): traces the root cause; returns a schema-validated plan. Cited files are checked against the checkout |
| plan_approval | human | Omega `approvalStep`. Nothing is modified before this step |
| implement | Developer Agent | Headless Tirion in `build` mode inside the worktree. NightCrew records the **real** git diff, reverts edits to protected paths, and commits on the feature branch |
| quality | tests + SonarQube | Runs the tests with secrets stripped from the environment, then runs a real SonarQube Cloud scan (`@sonar/scan`, branch analysis) and reads findings in the changed files. Failures and findings go back to the Developer Agent, up to `NIGHTCREW_MAX_ITERATIONS` times |
| review | Reviewer Agent | Re-runs the tests independently. Hard gates: non-empty diff, regression test present, protected paths untouched, no secrets, CI untouched, no blocker or critical Sonar issues. Then a read-only Tirion review. One revision round is allowed |
| publish_approval | human | Omega `approvalStep`. Never auto-approved |
| publish | orchestrator | Pushes the branch and opens a **draft** PR. Idempotent: the effect is recorded in SQLite and an existing PR is reused. Never merges |

Every handoff is a zod-validated object (`src/agents/schemas.ts`) passed between Omega tool steps. Omega
emits a checkpoint after every superstep; NightCrew writes it to SQLite (`synchronous=FULL`) before the
next superstep starts. On restart, `runner.resume(workflow, input, { checkpoint })` skips completed
steps. The step that was in flight runs again, so side effects are idempotent (worktree reuse,
recorded PR effect).

## Agents (`nightcrew agents` prints the live registry)

| Agent | Capabilities | Permissions | Model use |
| --- | --- | --- | --- |
| repository-analyst | repo.read, repo.analyze | github:read | none; deterministic, evidence-cited |
| issue-researcher | issues.discover, issues.rank | github:read | none; filters assigned, claimed, duplicate and already-addressed issues, and scores the rest with evidence and uncertainty |
| investigation-agent | code.investigate | workspace:read, model:tirion | Tirion `ask` |
| developer-agent | code.modify | workspace:read/write, process:exec, model:tirion | Tirion `build` |
| reviewer-agent | code.review | workspace:read, process:exec, model:tirion | Tirion `ask` |

The `AgentRegistry` selects agents by capability (least privilege wins) and assembles the workforce for each
task. Agents are configured templates, never generated code.

## Setup

```bash
npm install
cp .env.example .env     # then fill in the values below
npm run check            # typecheck + tests
```

- GitHub: `GITHUB_TOKEN`, or a logged-in `gh`. Reading needs no write scope. Publishing needs contents:write and pull_requests:write on the repo.
- Tirion: an installed `tirion` with its own provider configured (`tirion auth`). Optional: `NIGHTCREW_TIRION_MODEL`, `NIGHTCREW_TIRION_MAX_MODEL_REQUESTS`.
- SonarQube Cloud: `SONAR_TOKEN`, `SONAR_ORGANIZATION`, and optionally `NIGHTCREW_SONAR_PROJECT_KEY` (default `<owner>_<repo>`). Without them, the quality step reports `not_configured`; it never reports a pass.
- Limits: `NIGHTCREW_MAX_DURATION_MS`, `_MAX_TASKS`, `_MAX_RETRIES`, `_MAX_ITERATIONS`, `_MAX_MODEL_CALLS` (Tirion model steps, counted across restarts), `_MAX_CONCURRENCY`, `_SCAN_INTERVAL_MS`, `_TIRION_TIMEOUT_MS`, `_TEST_TIMEOUT_MS`.

## Use

```bash
npm run nightcrew -- issues owner/repo --enqueue 1     # ranked, evidence-backed candidates
npm run nightcrew -- run 'owner/repo#123'              # investigate, then stop at the plan gate
npm run nightcrew -- status 'owner/repo#123'           # plan, checkpoint, artifacts
npm run nightcrew -- protect 'owner/repo#123' src/db   # "do not touch the database layer"
npm run nightcrew -- instruct 'owner/repo#123' "Explain before modifying parser.ts"
npm run nightcrew -- approve 'owner/repo#123'          # or: reject ("find another issue")
npm run nightcrew -- retest 'owner/repo#123'

# Autonomous night shift. Plans are approved by a standing approval you grant with the flag; publishing never is.
npm run nightcrew -- nightshift owner/repo --auto-approve-plans
npm run nightcrew -- pause | resume | stop | cancel 'owner/repo#123'
```

Logs: `runs/nightcrew.log.jsonl` (timestamped, secrets redacted). State: `.nightcrew/nightcrew.db`.

## Security

- Repository text is untrusted. It is placed in prompts inside nonce-fenced blocks with injection detection, and suspicious issues are down-ranked.
- Tests and the scanner run without a shell, in their own process group with a hard timeout, and with token-like variables removed from the environment.
- Tirion runs with `--access workspace`, no subagents, and without `--allow-network`.
- The GitHub token reaches git only through `GIT_CONFIG_*` environment variables, never argv or the remote URL. Known secrets are scrubbed from every log line.
- Code changes happen only in per-task worktrees on feature branches. Both gates are explicit, and nothing is ever merged.

## Prerequisites for live runs

| Need | For | How |
| --- | --- | --- |
| `tirion` on PATH with a working provider | M4, M6 | `tirion auth`; NightCrew falls back to a prompt-embedded schema when the provider rejects `--output-schema` (the choice is persisted) |
| GitHub auth | all | `gh auth login` or `GITHUB_TOKEN`; publishing needs contents:write + pull_requests:write |
| `SONAR_TOKEN`, `SONAR_ORGANIZATION` in `.env` | M5 | sonarcloud.io → import `pranav7796/nightcrew`, **turn off Automatic Analysis** (Administration → Analysis Method) so the CLI scanner may report, create a token (My Account → Security) |
| Model budget | M6 | `NIGHTCREW_MAX_MODEL_CALLS` counts Tirion model steps across restarts; one task uses roughly 15–30. Raise it for a six-hour shift |

`.env` is loaded by `node --env-file-if-exists=.env`; tokens are registered for redaction at start-up and never passed on argv.

## Milestone commands and expected output

**M4: Tirion on a real issue**

```bash
npm run nightcrew -- issues pranav7796/nightcrew --enqueue 3   # ranked list; "queued pranav7796/nightcrew#N"
npm run nightcrew -- run 'pranav7796/nightcrew#2'              # ends: "awaiting_plan_approval"
npm run nightcrew -- status 'pranav7796/nightcrew#2'           # artifacts.investigate = the plan
npm run nightcrew -- approve 'pranav7796/nightcrew#2'          # implement → quality → review; ends "awaiting_publish_approval" or "rejected: …"
```

**M5: SonarQube Cloud on `main`**

```bash
npm run sonar     # vitest --coverage, then @sonar/scan with sonar.qualitygate.wait=true; prints status, qualityGate, dashboardUrl
```

Exit 0 only when the analysis ran **and** the real gate is `OK`. Without credentials it prints `"status": "not_configured"` and exits 1.
During tasks the same adapter analyses the `nightcrew/issue-N` branch and feeds findings in changed files back to the Developer Agent.

**M6: night shift and pull-the-plug**

```bash
NIGHTCREW_MAX_DURATION_MS=21600000 NIGHTCREW_MAX_MODEL_CALLS=600 \
  npm run nightcrew -- nightshift pranav7796/nightcrew --auto-approve-plans 2>&1 | tee runs/nightshift-console.txt
# in another terminal, while a task is in `implement` or `review`:
pkill -KILL -f 'src/cli.ts nightshift'      # pull the plug
npm run nightcrew -- nightshift pranav7796/nightcrew --auto-approve-plans   # restart
```

Expected after restart, in `runs/nightcrew.log.jsonl`: `nightshift.stale_lock`, then `recovery.requeued … resume from its after_superstep checkpoint; done [...]`, then `workflow.resume`; completed steps are not started again, and finished tasks are not re-claimed. Every ten minutes a `nightshift.heartbeat` line records queue state; idle periods log `nightshift.idle … next scan at …`.

## Known limitations

- Persistence is node:sqlite (single host), not PostgreSQL.
- Repository code (tests) runs as your user with secrets stripped and a timeout, not in a container.
- Tirion turns are cancelled by killing their process group; a step in flight when the process dies runs again on resume (idempotent by design: worktree reuse, recorded PR effect).
- The dashboard (M7) is not built; `status` and the JSONL log are the current interface.

See [MILESTONES.md](MILESTONES.md) for what is verified, and how.
