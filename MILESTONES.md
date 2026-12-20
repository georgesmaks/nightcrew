# NightCrew milestone report

Status as of 2026-12-20. Columns: **Code** = implemented, **Tests** = covered by `npm test` (23 passing),
**Live** = observed against real external systems, **Blocked** = waits on a user action.

| Milestone | Code | Tests | Live | Blocked by |
| --- | --- | --- | --- | --- |
| M1 Repository Analyst | yes | yes | yes: `issues pranav7796/nightcrew` | — |
| M2 Issue Researcher | yes | yes | yes: 3 real issues ranked with evidence (#2 98, #3 78, #1 74) | — |
| M3 Omega workflow, registry, gates, checkpoints | yes | yes (incl. SIGKILL of a real child process) | yes: checkpoints logged at every superstep of the live tasks | — |
| M4 Tirion implementation | yes | yes (scripted model in tests only) | **yes**, see below | publishing waits on your approval |
| M5 SonarQube loop + gate on main | yes | yes (scripted Sonar in tests only) | **no** | `SONAR_TOKEN`, `SONAR_ORGANIZATION`, project import |
| M6 Night shift, limits, recovery | yes | yes: task limit, duration budget across restart, pause/resume, lock, re-queue of interrupted tasks, SIGKILL resume | **no** six-hour run yet | M5 credentials; model budget for 6 h |
| M7 Dashboard | no | — | — | not started |

## M4 live evidence (real Tirion, real GitHub, real tests)

Logs: `runs/live-1.txt` … `runs/live-5.txt`, `runs/nightcrew.log.jsonl` (git-ignored, local).

| Issue | Outcome | Branch commit | Notes |
| --- | --- | --- | --- |
| #2 empty failure reason | reviewer approved, `awaiting_publish_approval` | `2f20fc9` (+22/−1, regression test) | publish held until SonarQube has analysed it (your choice) |
| #1 comments not paginated | reviewer approved, `awaiting_publish_approval` | `0d50a74` (+61/−2, pagination tests) | |
| #3 redact() misses sk-proj keys | **rejected** by the Reviewer | `85a38ef` | Tirion added a lookbehind that let keys leak in escaped/JSON contexts; the independent review reproduced the leak and blocked it. The system refused its own flawed change. |

Defects in NightCrew found by these live runs and fixed: provider rejects `--output-schema` (prompt-embedded schema
fallback, persisted); secret check flagged fake fixtures in tests (now per-file, real credentials block anywhere);
`[final]` rejections were retried (now read from `step.error`); `diff.mnemonicPrefix` broke patch parsing (fixed prefixes).

Usage so far: 12 Tirion runs, 66 model steps.

## What it takes to mark the rest complete

- **M5:** `npm run sonar` printing `"status": "analyzed", "qualityGate": "OK"` for `pranav7796_nightcrew` on `main`, plus one task whose
  `quality.iterations` shows a Sonar finding fed back and gone on the next scan.
- **M6:** a `runs/nightcrew.log.jsonl` spanning ≥ 6 h of `nightshift.*` lines, and a kill/restart showing `recovery.requeued` → `workflow.resume`
  with no repeated completed step and no duplicate PR.
