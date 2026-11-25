# Multi-Agent Orchestration & Handoff Playbook

This playbook defines how **Gemini (Orchestrator)**, **Claude Code (`claude`)**, and **Codex (`codex`)** coordinate tasks, verify versions, audit changes, resolve design disagreements, and handle interruptions on `repo-autopilot`.

---

## 1. Pre-Invocation & Route Verification

Before assigning, launching, delegating, or retrying any task, verify the route for that participant:

| Participant | Permitted Route & Pre-Checks |
|---|---|
| **Gemini (Orchestrator)** | **User-run handoff ONLY** when external agents need Gemini input. Never invoke `agy -p`, `--print`, `--prompt`, `agy acp`, usage queries, or any automated API/MCP/hook/wrapper to Gemini. Within an active user-opened Antigravity session, Gemini coordinates CLI tasks directly on the user's instruction. |
| **Claude Code (`claude`)** | Verify executable path (from environment or gitignored `.agents/env.local.json`), working directory, loaded `CLAUDE.md` + `AGENTS.md`, scoped `--allowedTools`, `--permission-mode`, and budget/turn bounds before dispatch. |
| **Codex (`codex`)** | Verify executable path (from environment or gitignored `.agents/env.local.json`), target workspace/checkout, and session sandbox permissions (read-only for reviews/audits; bounded workspace-write only when assigned explicit `Permitted Edits`). |

- Keep machine-specific binary paths in gitignored `.agents/env.local.json` (modeled on `.agents/env.example.json`) and never put credentials or local usernames in `.agents/REQUESTS.md`, prompts, or committed files.
- If a required CLI route, tool permission, or backend capability is unknown or unavailable, **defer automatic delivery** and confirm with the user rather than improvising workarounds.

---

## 2. Request Lifecycle: From Dispatch to Acceptance

Every unit of work is tracked in [`.agents/REQUESTS.md`](REQUESTS.md) using a persistent `REQ-XXX` identifier. The `Status` field in the Request table is the **single authoritative source of status** (`draft` | `dispatched` | `in_progress` | `in_review` | `changes_requested` | `accepted` | `blocked` | `withdrawn`).

| Stage | Required Actions & Evidence |
|---|---|
| **1. Request** | Orchestrator records `REQ-XXX`, `Owner`, `Reviewer`, `Base Revision` (Git commit SHA), `Permitted Edits` (explicit file/glob list), `Acceptance Criteria`, and relevant exclusions. Share only the context needed for that request. |
| **2. Delivery & Start** | Confirm no active request has overlapping `Permitted Edits`. Recipient verifies `git rev-parse HEAD` matches `Base Revision` and confirms required tools are available. |
| **3. Implementation Result** | Implementer returns `REQ-XXX`, inspected `Base Revision`, modified files, commands run (`node --test`, dry-run checks), observed output, and any unverified conditions. |
| **4. Independent Audit** | Reviewer (typically Codex auditing Claude Code, or vice versa) inspects the exact frozen tree/commit or diff snapshot, confirms revision identity, traces numeric/gate logic end-to-end, runs or specifies verification checks, and reports findings by severity (`critical`, `high`, `medium`, `low`). |
| **5. Acceptance & Integration** | Orchestrator compares baseline, reviewed revision, and working tree; verifies all `Acceptance Criteria` and blocking findings are resolved; updates `Status` to `accepted` with the integrated commit SHA; and creates a clean Git commit. |

### Re-Reviews & Version Pinning
- Reuse the same `REQ-XXX` ID when addressing review findings (`Rev 1`, `Rev 2`, ...).
- Always record the `Base Commit` and `Target Commit` (or snapshot diff path under `.agents/snapshots/<REQ-ID>-rev<N>.patch` for uncommitted work).
- Before applying review findings, compare the version sent, the version cited in the reviewer's reply, and the current workspace state.

---

## 3. Verifying Claims & Auditing Shared Contracts

1. **Trace Producer and Consumer:** When verifying formulas, token/cost calculations (`pricing.json` -> `cost-tracker.mjs`), tier budgets (`tiers.json` -> workflow flags), or JSON schemas (`schemas/*.json` -> `scripts/run-*.mjs`), trace both where the value is produced and every place that consumes it.
2. **Prove Negative & Rejection Gates:** Any claim such as *"non-test files are rejected"*, *"duplicate Issues are suppressed"*, or *"existing PR comment is updated in place"* requires both a positive test case and an adversarial/negative test case that would fail if the guard were missing.
3. **Shared Contract Modification Rule:** Once `config/*.json`, `schemas/*.schema.json`, or `scripts/lib/*.mjs` are accepted, any later change requires:
   - Identifying every downstream script, prompt, workflow, and test that reads the contract;
   - Explicit Orchestrator approval of scope;
   - Re-running the full `node --test` suite and schema validator.

---

## 4. Escalation to Design Discussion (Two-Round Rule)

Switch from patch-and-retry to a formal **Design Discussion** whenever:
- The **same failure remains** after a fix attempt, OR
- The count of serious (`critical` / `high`) open findings **rises across two successive review rounds** of comparable scope, OR
- A trade-off affects shared contracts or cross-layer architecture.

### Design Discussion Procedure
1. Orchestrator freezes overlapping edits and gives **Claude Code** and **Codex** the identical problem statement, `Base Revision`, constraints, and available evidence.
2. Each agent **independently** proposes an approach, states when their option would be a poor fit, and names a concrete observation or bounded test that would settle the choice.
3. Orchestrator compares both proposals, runs a minimal isolated check if needed, records the chosen design, rationale, remaining objections, and revisit conditions in `.agents/REQUESTS.md` (escalating spec/budget trade-offs to the **User**), and cleans up any trial artifacts.

---

## 5. Interrupted Requests & Error Handling

- **Before Retrying a Failed/Interrupted CLI Run:** Inspect `git status` and `git diff` first to see what partial edits occurred. Re-verify the route in Section 1 and obey backend stop conditions.
- **`403 PERMISSION_DENIED`:** Stop the affected route immediately. Redact sensitive details, report to the user, keep dependent tasks `blocked`, and never retry automatically or switch accounts/credentials/backends.
- **Ownership Transfer:** If one agent cannot complete an open request, Orchestrator verifies the previous session has terminated (no concurrent writer), records the new `Owner`, `Base Revision`, and preserved partial diff/notes in `.agents/REQUESTS.md`, and dispatches from that verified state.
- **External Side Effects:** Never automatically repeat an external side effect (such as remote push, PR creation, or webhook call) until the target system's state is checked.

---

## 6. Standard Communication Templates

### A. Dispatch Brief Template (Orchestrator -> Claude Code / Codex)
```markdown
### Dispatch: REQ-XXX (Rev N)
- **Role:** [Implementer | Adversarial Auditor]
- **Base Revision:** `<git-sha-or-UNCOMMITTED-INITIAL>`
- **Permitted Edits:** `<explicit paths, or READ-ONLY>`
- **Context References:** `AGENTS.md`, `.agents/SPEC.md` (§...), `<specific files>`
- **Objective:** <concise task description>
- **Acceptance Criteria:**
  1. ...
  2. ...
- **Restrictions:** Do not touch files outside Permitted Edits. Do not run `git commit`/`git push`. Never invoke `agy` CLI or contact Gemini automatically.
```

### B. Result / Audit Report Template (Agent -> Orchestrator)
```markdown
### Result: REQ-XXX (Rev N)
- **Agent & Role:** `<Claude Code | Codex>` (`<Implementer | Auditor>`)
- **Verified Revision:** `<git rev-parse HEAD + clean/dirty check>`
- **Conclusion:** `[PASS | PASS_WITH_NOTES | CHANGES_REQUESTED | BLOCKED]`
- **Files Touched (if writer):** `<list>`
- **Verification Executed:** `<exact commands & pass counts>`
- **Findings / Notes:** `<severity, file:line, issue, concrete fix or test>`
- **Unverified Conditions:** `<anything not tested live, e.g., live GitHub Actions runner>`
```
