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
| `REQ-001` | 2 | `in_review` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `.gitattributes`, `package.json`, `config/pricing.json`, `config/tiers.json`, `scripts/validate-repo.mjs`, `tests/validate-repo.test.mjs` | Rev 1 audited by Codex (`changes_requested`). Rev 2 fixed all 6 findings + 52/52 tests pass. Pending `REQ-004` milestone sign-off. |
| `REQ-002` | 1 | `in_review` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `scripts/lib/openai-client.mjs`, `scripts/lib/cost-tracker.mjs`, `scripts/lib/github-comment.mjs`, `scripts/lib/coverage-parser.mjs`, `tests/openai-client.test.mjs`, `tests/cost-tracker.test.mjs`, `tests/github-comment.test.mjs`, `tests/coverage-parser.test.mjs` | Implemented all 4 zero-dependency shared libraries + unit tests (143 cumulative tests pass). Pending `REQ-004` milestone sign-off. |
| `REQ-003` | 1 | `in_review` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `templates/CLAUDE.md`, `templates/PRODUCT.md`, `templates/child-workflows/ai-qa-events.yml`, `templates/child-workflows/ai-qa-schedules.yml`, `.github/workflows/self-test.yml`, `tests/templates-and-selftest.test.mjs` | Created child repository contract templates (`CLAUDE.md`, `PRODUCT.md`, caller workflows) and `self-test.yml` (170 cumulative tests pass). Pending `REQ-004` milestone sign-off. |
| `REQ-004` | 1 | `in_progress` | Codex | Gemini | `PHASE1-IMPL-HEAD` | `tests/phase1-adversarial.test.mjs` | Independent Phase 1 milestone audit across `config/`, `scripts/lib/`, `templates/`, `.github/workflows/self-test.yml`, and `tests/`; add adversarial unit tests for any uncovered edge cases. |

*(Phase 2–5 requests `REQ-005` through `REQ-015` are defined in [`.agents/PROJECT_PLAN.md`](PROJECT_PLAN.md) and will be promoted into this table upon `M1` completion.)*

---

## Decision & History Log

- **2026-11-25 (`REQ-000`, Rev 1):** Initialized `repo-autopilot` multi-agent workspace structure (`AGENTS.md`, `CLAUDE.md`, `.agents/SPEC.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/REQUESTS.md`, `.agents/env.example.json`). Pending User approval of plan and role division before committing `M0` and verifying local CLI routes for `REQ-001`.
