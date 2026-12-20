# NightCrew

An autonomous, checkpointed open-source engineering workforce for GSoC aspirants. **Omega** orchestrates and
checkpoints the workflow, **Tirion** does the coding, **SonarQube Cloud** checks quality, and a human approves
the plan before any file changes and approves every publish.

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

## Verified so far (`npm run check`)

- 15 tests pass, using a real git origin and worktrees, real test execution and the real Omega runtime. GitHub, Sonar and Tirion's model are scripted doubles **in tests only**.
- Plan gate: no developer run before approval. Rejecting the plan ends the task without code changes.
- Sonar feedback loop: a finding is fed back to the developer, the next scan is clean, and the reviewer approves.
- Pull-the-plug: a real child process is SIGKILLed mid-implementation. After restart, the investigation is not repeated, `implement` resumes from the saved checkpoint, and publishing twice yields one PR.
- Night shift: it scans issues, excludes the unsuitable one, works the eligible one, stops at `awaiting_publish_approval`, and honours the task limit.

## Not yet demonstrated

- An end-to-end live run on a real issue with real Tirion and SonarQube Cloud.
- The six-hour unattended log.
- The SonarQube Cloud project and its passing quality gate on `main`.
- The dashboard (M7).
