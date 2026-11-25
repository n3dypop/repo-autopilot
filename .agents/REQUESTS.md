# Shared Request Record (`repo-autopilot`)

> **Single Source of Truth:** The `Status` column in the Active & Queued Requests table below is the single authoritative status for each request (`draft` | `dispatched` | `in_progress` | `in_review` | `changes_requested` | `accepted` | `blocked` | `withdrawn`). Only the **Orchestrator (Gemini)** updates this file unless explicitly delegated.

---

## Milestone Overview

| Milestone | Phase | Target Scope | Gate Status |
|---|---|---|---|
| `M0` | Phase 0 | Team charter (`AGENTS.md`, `CLAUDE.md`), specification, playbook, and Phase 1–5 plan | `accepted` |
| `M1` | Phase 1 | Configs, `scripts/lib/*`, child templates, `validate-repo.mjs`, `self-test.yml` | `pending` |
| `M2` | Phase 2 | Layer 1 (`layer1-pr-review.yml`) & Layer 2 (`layer2-nightly-tests.yml` + 4 gates) | `pending` |
| `M3` | Phase 3 | Layer 3 (`layer3-weekly-audit.yml`) & Layer 4 (`layer4-label-fix.yml`) | `pending` |
| `M4` | Phase 4 | Layer 5 (`layer5-product-evolve.yml`) & `monthly-cost-report.yml` | `pending` |
| `M5` | Phase 5 | `README.md`, `docs/gcp-cost-collector.md`, and full release audit | `pending` |

---

## Active & Queued Requests (Phase 0 – Phase 1)

| ID | Rev | Status | Owner | Reviewer | Base Revision | Permitted Edits | Summary & Acceptance Criteria |
|---|---|---|---|---|---|---|---|
| `REQ-000` | 1 | `accepted` | Gemini | User | `INITIAL` | `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `.agents/**` | Establish multi-agent roles, technical constraints, Antigravity restrictions, playbook, and 5-phase plan. **Criteria:** User approves plan & role division; baseline committed as `M0`. |
| `REQ-001` | 1 | `draft` | Claude Code | Codex | `TBD (M0 SHA)` | `package.json`, `config/pricing.json`, `config/tiers.json`, `scripts/validate-repo.mjs`, `tests/validate-repo.test.mjs` | Initialize zero-dep ESM `package.json`, model pricing & S/A/B tier configs, and automated validator checking OpenAI strict JSON schemas + workflow safety guards (`/tmp` isolation, no `pull_request_target`, fork guard, permissions, concurrency, timeout). **Criteria:** `node --test` & `node scripts/validate-repo.mjs` pass. |
| `REQ-002` | 1 | `draft` | Claude Code | Codex | `TBD (REQ-001 SHA)` | `scripts/lib/openai-client.mjs`, `scripts/lib/cost-tracker.mjs`, `scripts/lib/github-comment.mjs`, `scripts/lib/coverage-parser.mjs`, `tests/openai-client.test.mjs`, `tests/cost-tracker.test.mjs`, `tests/github-comment.test.mjs`, `tests/coverage-parser.test.mjs` | Implement all 4 zero-dependency shared libraries + unit tests covering Responses API (`gpt-6.2-sol`/`gpt-6.2-astra`, no `temperature`/`top_p`, dual `output_text` fallback, 60 KB truncation), cost math + `$GITHUB_STEP_SUMMARY` + non-fatal webhook, HTML marker comment upsert, and Node/Python coverage adapters. |
| `REQ-003` | 1 | `draft` | Claude Code | Codex | `TBD (REQ-002 SHA)` | `templates/CLAUDE.md`, `templates/PRODUCT.md`, `templates/child-workflows/ai-qa-events.yml`, `templates/child-workflows/ai-qa-schedules.yml`, `.github/workflows/self-test.yml`, `tests/templates-and-selftest.test.mjs` | Create child repository contract templates (`CLAUDE.md`, `PRODUCT.md`, caller workflows) and `self-test.yml` running `node scripts/validate-repo.mjs` and `node --test`. |
| `REQ-004` | 1 | `draft` | Codex | Gemini | `TBD (REQ-003 SHA)` | `tests/phase1-adversarial.test.mjs` (or `READ-ONLY` if no test gaps) | Independent Phase 1 milestone audit across `config/`, `scripts/lib/`, `templates/`, `.github/workflows/self-test.yml`, and `tests/`; add adversarial unit tests for any uncovered edge cases. |

*(Phase 2–5 requests `REQ-005` through `REQ-015` are defined in [`.agents/PROJECT_PLAN.md`](PROJECT_PLAN.md) and will be promoted into this table upon `M1` completion.)*

---

## Decision & History Log

- **2026-11-25 (`REQ-000`, Rev 1):** Initialized `repo-autopilot` multi-agent workspace structure (`AGENTS.md`, `CLAUDE.md`, `.agents/SPEC.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/REQUESTS.md`, `.agents/env.example.json`). Pending User approval of plan and role division before committing `M0` and verifying local CLI routes for `REQ-001`.
