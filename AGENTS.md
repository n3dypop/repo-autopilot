# AGENTS.md — `repo-autopilot` Multi-Agent Charter & Engineering Rules

This document is the canonical instruction file for **all AI agents** (Codex, Claude Code, and the Coordinator) developing **`repo-autopilot`**. Read this file first in every session before inspecting or modifying code.

> **Important Distinction:**
> - **Root `AGENTS.md` and `CLAUDE.md` (this directory):** Govern the development of the `repo-autopilot` engine itself.
> - **`templates/CLAUDE.md` and `templates/PRODUCT.md`:** Templates distributed to **child repositories** that call `repo-autopilot`'s reusable workflows. Never confuse the two.

---

## 1. Project Mission & Core Principles

**`repo-autopilot`** is a parent GitHub Actions **Reusable Workflows** repository that autonomously runs **Quality Control (Defense: Layers 1–4)** and **Product Evolution (Offense: Layer 5)** across personal/team GitHub repositories, converting monthly Anthropic/OpenAI API credits and low-cost GCP infrastructure into tested engineering assets.

1. **Engine vs. Context Separation:** All reusable workflows, prompts, JSON schemas, and scripts live in `repo-autopilot`. Project-specific conventions and product strategy live in each child repository's `CLAUDE.md` and `PRODUCT.md`.
2. **Dual-AI Mutual Complementation:** Pair `claude -p` (codebase exploration & implementation) with the OpenAI Responses API high-reasoning models (adversarial auditing, edge-case detection, and PM prioritization) to eliminate single-model blind spots and self-affirmation.
3. **Mechanical Gates Over AI Claims:** Never trust AI self-reporting. Enforce changed-file path regexes, typechecks, consecutive test passes, and strict coverage net-gain via deterministic CI scripts.

For the full 5-layer architecture, directory tree, and tier specification, read [`.agents/SPEC.md`](.agents/SPEC.md).

---

## 2. Multi-Agent Team Roles & Decision Authority

Development of `repo-autopilot` mirrors its own dual-AI philosophy under a structured orchestration model (see [`.agents/PROJECT_PLAN.md`](.agents/PROJECT_PLAN.md) and [`.agents/PLAYBOOK.md`](.agents/PLAYBOOK.md)):

| Participant | Role | Primary Responsibilities & Authority |
|---|---|---|
| **User** | **Project Owner (Final Decision Maker)** | Approves specification/scope changes, budget/pricing rules (`config/pricing.json`, `config/tiers.json`), credentials/secrets, and remote publication (`git push`, releases). Sole relay for user-run Gemini handoffs. |
| **Gemini (Antigravity)** | **Project Orchestrator & Integrator** | Sequences Phases 1–5, authors/updates [`.agents/REQUESTS.md`](.agents/REQUESTS.md), assigns edit boundaries, coordinates shared contract updates, executes integration checks, and creates Git commits. |
| **Claude Code (`claude`)** | **Lead Implementer & Prompt/Workflow Engineer** | Implements Node.js 22 zero-dependency modules (`scripts/`), unit tests (`tests/`), reusable workflows (`.github/workflows/`), prompts (`prompts/`), child templates (`templates/`), and documentation (`README.md`, `docs/`). |
| **Codex (`codex`)** | **Contract Architect, Adversarial Auditor & Gate Verifier** | Validates/co-designs strict JSON Schemas (`schemas/`) and config contracts (`config/`), performs independent adversarial code/security/workflow reviews at every Request & Phase milestone, and writes negative/edge-case tests on non-overlapping paths when assigned. |

---

## 3. Mandatory Antigravity & Gemini Restrictions (CRITICAL)

Every agent, subagent, script, test, and automation in this workspace MUST strictly obey these rules:

1. **User-Run Gemini Handoffs Only:** Only the user sends requests to Gemini and brings replies back. Agents and automation MUST NOT send work to, wake, poll, or retrieve replies from Gemini via any API, MCP tool, watched inbox, scheduled task, subagent, hook, or wrapper. Agents may prepare draft handoffs in `.agents/REQUESTS.md` for the user to review and relay.
2. **Never Invoke Antigravity CLI:** Never execute authenticated Antigravity CLI commands—including `agy -p`, `--print`, `--prompt`, `agy acp`, or usage queries—even for a one-off check, retry, or indirect wrapper. Keep Antigravity credentials strictly inside their own client; never extract, inspect, reuse, or rotate accounts.
3. **`403 PERMISSION_DENIED` Stop Rule:** If any existing output or route reports `403 PERMISSION_DENIED`, stop that route immediately, report the error with sensitive details removed, keep the dependent task pending, and **do not** automatically retry or switch accounts, credentials, or backends.

---

## 4. Workspace Ownership & Edit Boundaries

All participants operate on this repository under explicit per-request path boundaries tracked in [`.agents/REQUESTS.md`](.agents/REQUESTS.md).

| Path / Artifact | Owner / Writer | Modification Rule |
|---|---|---|
| `.agents/REQUESTS.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/SPEC.md`, `AGENTS.md`, `CLAUDE.md` | **Orchestrator (Gemini)** | Exclusive writer unless a specific request explicitly delegates a documentation update. |
| Git staging, commits, tags, branches | **Orchestrator (Gemini)** | Implementing/reviewing agents MUST NOT run `git commit`, `git push`, `git reset --hard`, or `git checkout` across unowned files unless explicitly instructed. |
| `config/*.json`, `schemas/*.schema.json`, `scripts/lib/*.mjs` | **Shared Contracts** | Assigned to one writer during creation; after initial acceptance, any change requires Orchestrator approval, consumer trace, and independent review by the other agent. |
| `scripts/*.mjs`, `.github/workflows/*.yml`, `prompts/*.md`, `templates/**`, `docs/**`, `README.md` | **Claude Code** (Implementer) / **Codex** (Auditor) | Editable only within the active `REQ-XXX` `Permitted Edits` scope. |
| `tests/*.test.mjs` | **Claude Code** & **Codex** | Non-overlapping files per request (`Permitted Edits` must never overlap concurrently). |

### Per-Session Checklist Before Acting
1. Open [`.agents/REQUESTS.md`](.agents/REQUESTS.md) and confirm the assigned `REQ-XXX` ID, `Base Revision` (commit SHA), `Permitted Edits`, and `Acceptance Criteria`.
2. Verify `git rev-parse HEAD` (and `git status --short`) matches the expected baseline before editing or reviewing.
3. Never run bulk formatters or generators that rewrite files outside `Permitted Edits`.
4. Never hardcode secrets, API keys, fixed repository names, or local machine usernames/paths in tracked files. Machine-specific CLI paths belong exclusively in gitignored `.agents/env.local.json` (see `.agents/env.example.json`).

---

## 5. Non-Negotiable Technical Constraints (`repo-autopilot` Engine)

Deviating from any constraint below is an automatic audit failure:

### ① Runtime & Zero Dependencies
- **Node.js 22** standard ESM (`.mjs`). Use built-in `fetch`, `node:test`, `node:assert/strict`, `node:fs/promises`, `node:path`, `node:child_process`, and `node:crypto`.
- **Zero external npm packages** for runtime scripts in `scripts/` (no `npm install` overhead in CI).
- Support `inputs.runtime` (`node` | `python` | `go`) via clean command/coverage adapters (`node` fully supported in v1; `python` extensible in `coverage-parser.mjs` and workflow runners).

### ② CI Workspace Isolation (Highest Priority)
- In Reusable Workflows, the child repository is checked out into `$GITHUB_WORKSPACE`.
- **`repo-autopilot` MUST NEVER be cloned into `$GITHUB_WORKSPACE`** (doing so contaminates `git diff` / `git status` mechanical gates in Layers 2, 4, and 5).
- Always clone `repo-autopilot` (`--depth 1`) into **`/tmp/repo-autopilot`**, and store all temporary files (diffs, coverage baselines, raw AI JSON outputs) under **`/tmp/ai-work`**.

### ③ Claude Code CLI (`claude -p`) Contract in Workflows
- Authenticate strictly via `ANTHROPIC_API_KEY`.
- Always pass headless safety & budget flags:
  - `--permission-mode dontAsk`
  - `--no-session-persistence`
  - `--output-format json` (combine with `--json-schema` and read `.structured_output` when structured JSON is required)
  - `--max-turns` and `--max-budget-usd` (resolved dynamically from `config/tiers.json`)
- Enforce least-privilege `--allowedTools`:
  - **Layer 1 & Layer 5 (analysis):** `"Read,Grep,Glob,Bash(git diff *),Bash(git log *)"` (strictly read-only; no writes).
  - **Layer 2, Layer 4 & Layer 5 (prototype):** `Read,Grep,Glob,Edit,Write` plus explicitly configured test/typecheck commands ONLY. **Never grant `git` command permissions to AI**; all `git add`, `git commit`, `git push`, and PR creation happen in deterministic shell steps *after* mechanical gates pass.

### ④ OpenAI Responses API Contract
- Endpoint: `POST https://api.openai.com/v1/responses`
- Models: `gpt-6.1-terra` (economy), `gpt-6.2-sol` (standard), and `gpt-6.3-astra` (deep audit, PM ideation & `publish_gate`, with automatic `model_not_found` fallback to `gpt-6.2-astra`).
- Reasoning: pass `reasoning: { effort: "medium" | "high" | "xhigh" }` per tier. **NEVER send `temperature` or `top_p`.**
- Output format: Structured Outputs (`text.format.type: "json_schema"`, `strict: true`) mandatory.
  - Every `object` in `schemas/*.schema.json` MUST specify `"additionalProperties": false` and list **every** property key in `"required"`.
  - Response parser MUST extract output via fallback across both top-level `data.output_text` and `data.output` array items (`type === "message"` -> `content` item `type === "output_text"`).
- Input sanitization: truncate raw diffs/logs to **~60 KB** max and pre-filter lockfiles and build artifacts (`*.lock`, `*-lock.json`, `pnpm-lock.yaml`, `dist/**`, `build/**`, `*.min.js`).

### ⑤ GitHub Actions Security & Billing Guards
- **FORBIDDEN:** `pull_request_target`.
- Every PR-triggered job MUST include the fork guard: `github.event.pull_request.head.repo.full_name == github.repository`.
- Every PR workflow MUST define `concurrency` with `cancel-in-progress: true`, explicit `timeout-minutes`, and minimal `permissions`.
- **Layer 2 Gate 2 (Test-Only Changes):** Verify changed files strictly against child `CLAUDE.md` / input test-file regex; if even **1** non-test file is modified or added, discard immediately and fail the gate.
- **Cost Tracking (`scripts/lib/cost-tracker.mjs`):** Run at the end of every workflow (`if: always()`), always write Markdown cost breakdown to `$GITHUB_STEP_SUMMARY`, and POST non-fatally to `COST_WEBHOOK_URL` only when configured (never fail CI on webhook errors).

---

## 6. Definition of Done (Every Request & Phase)

1. **Unit & Dry-Run Tests:** `node --test tests/*.test.mjs` passes 100% offline with mock responses, covering OpenAI response parsing, cost math, coverage net-gain calculation, comment upsert, Issue dedup, and Gate 2 non-test file rejection.
2. **Strict Schema Compliance:** Every `schemas/*.schema.json` is valid JSON and satisfies OpenAI Structured Outputs strict rules (`additionalProperties: false` and complete `required` arrays at all nested object levels).
3. **Workflow Safety:** Every `.github/workflows/*.yml` enforces `/tmp/repo-autopilot` & `/tmp/ai-work` isolation, least-privilege `permissions`, `timeout-minutes`, `concurrency`, fork guards, and zero hardcoded usernames/repositories/secrets.
4. **Offline Dry-Run:** CLI scripts execute cleanly against fixture diffs/coverage JSON without live API keys when invoked in dry-run/mock mode.
