# Shared Request Record (`repo-autopilot`)

> **Single Source of Truth:** The `Status` column in the Active & Queued Requests table below is the single authoritative status for each request (`draft` | `dispatched` | `in_progress` | `in_review` | `changes_requested` | `accepted` | `blocked` | `withdrawn`). Only the **Orchestrator (Gemini)** updates this file unless explicitly delegated.

---

## Milestone Overview

| Milestone | Phase | Target Scope | Gate Status |
|---|---|---|---|
| `M0` | Phase 0 | Team charter (`AGENTS.md`, `CLAUDE.md`), specification, playbook, and Phase 1–5 plan | `accepted` |
| `M1` | Phase 1 | Configs, `scripts/lib/*`, child templates, `validate-repo.mjs`, `self-test.yml` | `accepted` |
| `M2` | Phase 2 | Layer 1 (`layer1-pr-review.yml`) & Layer 2 (`layer2-nightly-tests.yml` + 4 gates) | `in_progress` |
| `M3` | Phase 3 | Layer 3 (`layer3-weekly-audit.yml`) & Layer 4 (`layer4-label-fix.yml`) | `pending` |
| `M4` | Phase 4 | Layer 5 (`layer5-product-evolve.yml`) & `monthly-cost-report.yml` | `pending` |
| `M5` | Phase 5 | `README.md`, `docs/gcp-cost-collector.md`, and full release audit | `pending` |

---

## Active & Queued Requests (Phase 0 – Phase 1)

| ID | Rev | Status | Owner | Reviewer | Base Revision | Permitted Edits | Summary & Acceptance Criteria |
|---|---|---|---|---|---|---|---|
| `REQ-000` | 1 | `accepted` | Gemini | User | `INITIAL` | `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `.agents/**` | Establish multi-agent roles, technical constraints, Antigravity restrictions, playbook, and 5-phase plan. **Criteria:** User approves plan & role division; baseline committed as `M0`. |
| `REQ-001` | 2 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `.gitattributes`, `package.json`, `config/pricing.json`, `config/tiers.json`, `scripts/validate-repo.mjs`, `tests/validate-repo.test.mjs` | Accepted in `M1` after Rev 2 + `REQ-004` hardening. |
| `REQ-002` | 1 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `scripts/lib/*.mjs`, `tests/*-client.test.mjs`, `tests/cost-tracker.test.mjs`, `tests/github-comment.test.mjs`, `tests/coverage-parser.test.mjs` | Accepted in `M1` after `REQ-004` hardening (184 tests pass). |
| `REQ-003` | 1 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `templates/**`, `.github/workflows/self-test.yml`, `tests/templates-and-selftest.test.mjs` | Accepted in `M1`. |
| `REQ-004` | 2 | `accepted` | Codex | Gemini | `31a5e780614ac83b50fddcfd6e5092be6b0a59f9` | `tests/phase1-adversarial.test.mjs` + Phase 1 fixes | Codex milestone audit + 14 adversarial regression tests all passing (184/184 pass). |
| `REQ-005` | 1 | `in_progress` | Claude Code | Codex | `M1-HEAD` | `schemas/layer1-*.schema.json`, `prompts/layer1-*.md`, `scripts/run-layer1-audit.mjs`, `.github/workflows/layer1-pr-review.yml`, `tests/layer1-audit.test.mjs` | Implement Layer 1 Dual-AI PR Review & Upsert comment pipeline (`<!-- ai-dual-review -->`, `deep-audit`, `fail_on_critical`). |
| `REQ-006` | 1 | `draft` | Claude Code | Codex | `TBD` | `schemas/layer2-coverage-targets.schema.json`, `prompts/layer2-*.md`, `scripts/select-coverage-targets.mjs`, `scripts/check-coverage-gain.mjs`, `.github/workflows/layer2-nightly-tests.yml`, `tests/layer2-gates.test.mjs` | Implement Layer 2 Nightly Test Factory (`<3` open PR cap, 4 mechanical gates, `/tmp` isolation). |
| `REQ-007` | 1 | `draft` | Codex | Gemini | `TBD` | `tests/phase2-adversarial.test.mjs` | Independent Phase 2 adversarial audit across Layer 1 & Layer 2 workflows, schemas, prompts, and gates. |

*(Phase 2–5 requests `REQ-005` through `REQ-015` are defined in [`.agents/PROJECT_PLAN.md`](PROJECT_PLAN.md) and will be promoted into this table upon `M1` completion.)*

---

## Decision & History Log

- **2026-11-25 (`REQ-000`, Rev 1):** Initialized `repo-autopilot` multi-agent workspace structure (`AGENTS.md`, `CLAUDE.md`, `.agents/SPEC.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/REQUESTS.md`, `.agents/env.example.json`). Pending User approval of plan and role division before committing `M0` and verifying local CLI routes for `REQ-001`.
