# Shared Request Record (`repo-autopilot`)

> **Single Source of Truth:** The `Status` column in the Active & Queued Requests table below is the single authoritative status for each request (`draft` | `dispatched` | `in_progress` | `in_review` | `changes_requested` | `accepted` | `blocked` | `withdrawn`). Only the **Orchestrator (Gemini)** updates this file unless explicitly delegated.

---

## Milestone Overview

| Milestone | Phase | Target Scope | Gate Status |
|---|---|---|---|
| `M0` | Phase 0 | Team charter (`AGENTS.md`, `CLAUDE.md`), specification, playbook, and Phase 1–5 plan | `accepted` |
| `M1` | Phase 1 | Configs, `scripts/lib/*`, child templates, `validate-repo.mjs`, `self-test.yml` | `accepted` |
| `M2` | Phase 2 | Layer 1 (`layer1-pr-review.yml`) & Layer 2 (`layer2-nightly-tests.yml` + 4 gates) | `accepted` |
| `M3` | Phase 3 | Layer 3 (`layer3-weekly-audit.yml`) & Layer 4 (`layer4-label-fix.yml`) | `accepted` |
| `M4` | Phase 4 | Layer 5 (`layer5-product-evolve.yml`, `layer5-prototype.yml`) & `monthly-cost-report.yml` | `accepted` |
| `M5` | Phase 5 | `README.md`, `docs/gcp-cost-collector.md`, and full release audit | `accepted` |
| `M6` | Phase 6 | Two-job privilege separation, official OpenAI pricing, and post-review hardening | `accepted` |
| `M7` | Phase 7 | Post-pilot empirical hardening (LCOV, Gate 4 per-file non-regression, Non-Goals parser, `.github/autopilot/` contracts, `--dry-run` & workflow guards) | `accepted` |

---

## Active & Queued Requests (Phase 0 – Phase 5)

| ID | Rev | Status | Owner | Reviewer | Base Revision | Permitted Edits | Summary & Acceptance Criteria |
|---|---|---|---|---|---|---|---|
| `REQ-000` | 1 | `accepted` | Gemini | User | `INITIAL` | `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `.agents/**` | Establish multi-agent roles, technical constraints, Antigravity restrictions, playbook, and 5-phase plan. **Criteria:** User approves plan & role division; baseline committed as `M0`. |
| `REQ-001` | 2 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `.gitattributes`, `package.json`, `config/pricing.json`, `config/tiers.json`, `scripts/validate-repo.mjs`, `tests/validate-repo.test.mjs` | Accepted in `M1` after Rev 2 + `REQ-004` hardening. |
| `REQ-002` | 1 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `scripts/lib/*.mjs`, `tests/*-client.test.mjs`, `tests/cost-tracker.test.mjs`, `tests/github-comment.test.mjs`, `tests/coverage-parser.test.mjs` | Accepted in `M1` after `REQ-004` hardening (184 tests pass). |
| `REQ-003` | 1 | `accepted` | Claude Code | Codex | `ee2f4aaa35b66b366472cc4b4675dcfb1046a833` | `templates/**`, `.github/workflows/self-test.yml`, `tests/templates-and-selftest.test.mjs` | Accepted in `M1`. |
| `REQ-004` | 2 | `accepted` | Codex | Gemini | `31a5e780614ac83b50fddcfd6e5092be6b0a59f9` | `tests/phase1-adversarial.test.mjs` + Phase 1 fixes | Codex milestone audit + 14 adversarial regression tests all passing (184/184 pass). |
| `REQ-005` | 1 | `accepted` | Claude Code | Codex | `535f120` | `schemas/layer1-*.schema.json`, `prompts/layer1-*.md`, `scripts/run-layer1-audit.mjs`, `.github/workflows/layer1-pr-review.yml`, `tests/layer1-audit.test.mjs` | Accepted in `M2` after `REQ-007` hardening. |
| `REQ-006` | 1 | `accepted` | Claude Code | Codex | `535f120` | `schemas/layer2-coverage-targets.schema.json`, `prompts/layer2-*.md`, `scripts/select-coverage-targets.mjs`, `scripts/check-coverage-gain.mjs`, `.github/workflows/layer2-nightly-tests.yml`, `tests/layer2-gates.test.mjs` | Accepted in `M2` after `REQ-007` hardening. |
| `REQ-007` | 2 | `accepted` | Codex | Gemini | `0b21146` | `tests/phase2-adversarial.test.mjs` + Phase 2 fixes | Codex milestone audit + SHA-256 manifest, `job.workflow_sha` pinning, `--setting-sources user`, octal porcelain & denominator fixes (240/240 tests pass). |
| `REQ-008` | 1 | `accepted` | Claude Code | Codex | `bddf0cf` | `schemas/layer3-weekly-audit.schema.json`, `prompts/layer3-*.md`, `scripts/run-layer3-audit.mjs`, `.github/workflows/layer3-weekly-audit.yml`, `tests/layer3-audit.test.mjs` | Accepted in `M3` after `REQ-010` hardening. |
| `REQ-009` | 1 | `accepted` | Claude Code | Codex | `bddf0cf` | `schemas/layer4-verify.schema.json`, `prompts/layer4-*.md`, `scripts/run-layer4-verify.mjs`, `.github/workflows/layer4-label-fix.yml`, `tests/layer4-verify.test.mjs` | Accepted in `M3` after `REQ-010` hardening. |
| `REQ-010` | 2 | `accepted` | Codex | Gemini | `8ae62d6` | `tests/phase3-adversarial.test.mjs` + Phase 3 fixes | Codex milestone audit + overflow marker preservation, omitted-diff rejection, pre-test path gate & `/tmp` deny rules (301/301 pass). |
| `REQ-011` | 1 | `accepted` | Claude Code | Codex | `1dc1bdb` | `schemas/layer5-product-proposals.schema.json`, `prompts/layer5-*.md`, `scripts/run-layer5-product.mjs`, `.github/workflows/layer5-product-evolve.yml`, `.github/workflows/layer5-prototype.yml`, `tests/layer5-product.test.mjs` | Accepted in `M4` after `REQ-013` permission split & non-goal hardening. |
| `REQ-012` | 1 | `accepted` | Claude Code | Codex | `1dc1bdb` | `scripts/run-monthly-cost-report.mjs`, `.github/workflows/monthly-cost-report.yml`, `tests/monthly-cost-report.test.mjs` | Accepted in `M4` after `REQ-013` collector/historical-month hardening. |
| `REQ-013` | 2 | `accepted` | Codex | Gemini | `5204fa5` | `tests/phase4-adversarial.test.mjs` + Phase 4 fixes | Codex milestone audit + 9 adversarial tests all passing (370/370 pass). |
| `REQ-014` | 1 | `accepted` | Claude Code | Codex | `a359b7f` | `README.md`, `docs/gcp-cost-collector.md`, `tests/docs-and-readme.test.mjs` | Accepted in `M5` after `REQ-015` Bearer-auth & doc-math polish. |
| `REQ-015` | 2 | `accepted` | Codex | Gemini | `989cca6` | `tests/phase5-release-audit.test.mjs` + release hardening | Full-repository Codex release audit + 8 release fixes & live collector round-trip test (416/416 tests pass across 80 suites). |
| `REQ-016` | 1 | `accepted` | Claude Code | Codex | `17f0290` | `config/pricing.json`, `scripts/run-child-cmd.mjs`, `scripts/lib/*`, `scripts/run-*.mjs`, `tests/*` | Official OpenAI Standard pricing, Bot author verification, refusal/parse usage preservation, and secret-scrubbing child command wrapper. |
| `REQ-017` | 1 | `accepted` | Claude Code | Codex | `17f0290` | `.github/workflows/layer*.yml`, `scripts/check-coverage-gain.mjs`, `tests/layer*.test.mjs`, `tests/phase5-release-audit.test.mjs` | Split Layer 2, Layer 4, and Layer 5 Prototype into read-only execution Job 1 + clean-runner verification/publication Job 2; pinned Claude CLI version; blocked `git diff --output`. |
| `REQ-018` | 1 | `accepted` | Claude Code | Codex | `17f0290` | `templates/**`, `.github/workflows/monthly-cost-report.yml`, `scripts/run-monthly-cost-report.mjs`, `README.md`, `docs/gcp-cost-collector.md`, `tests/*` | Wired `max_targets` dispatch input & `vars.MONTHLY_*_BUDGET_USD` fallbacks; synced `README.md` & collector guide to 2-job architecture and official pricing (455/455 tests pass). |
| `REQ-019` | 1 | `accepted` | Claude Code | Codex | `26bb133` | `scripts/lib/coverage-parser.mjs`, `scripts/lib/openai-client.mjs`, `scripts/select-coverage-targets.mjs`, `scripts/check-coverage-gain.mjs`, `prompts/layer1-claude-explore.md`, `prompts/layer2-claude-test.md`, `tests/coverage-parser.test.mjs`, `tests/openai-client.test.mjs`, `tests/layer2-gates.test.mjs` | Native LCOV coverage parser, per-file Gate 4 non-regression, `.github/autopilot/` contract helper + `node_version` + `coverage_exclude` + `in_coverage_report` candidate filtering, OpenAI `max_output_tokens` & `status === "completed"` guard, offline `--dry-run`, and prompt path sync. |
| `REQ-020` | 1 | `accepted` | Claude Code | Codex | `26bb133` | `scripts/run-layer1-audit.mjs`, `scripts/run-layer3-audit.mjs`, `scripts/run-layer4-verify.mjs`, `scripts/run-layer5-product.mjs`, `tests/layer1-audit.test.mjs`, `tests/layer3-audit.test.mjs`, `tests/layer4-verify.test.mjs`, `tests/layer5-product.test.mjs` | True offline `--dry-run`, `.github/autopilot/` contract priority, Layer 3 nested manifests + `security_critical_paths` expansion + trusted-author fingerprint dedup, Layer 4 pre-OpenAI truncation guard + Issue `author_association` gate, and Layer 5 `nonGoalPhrases` compound-verb fix + `forbidden_terms` + `PRODUCT.md` requirement. |
| `REQ-021` | 1 | `accepted` | Claude Code | Codex | `26bb133` | `.github/workflows/layer*.yml`, `templates/**`, `README.md`, `tests/templates-and-selftest.test.mjs`, `tests/docs-and-readme.test.mjs` | `.git/**` write deny rules, Issue `author_association` workflow guards, `.github/autopilot/` baseline lookup, child `node_version` setup (`ENGINE_NODE` pinned), explicit caller secrets, and template/README updates. |
| `REQ-022` | 2 | `accepted` | Codex | Gemini | `26bb133` | `tests/phase7-pilot-hardening.test.mjs` + Rev 2 hardening fixes | Independent Codex Phase 7 adversarial audit (Rev 1 + Rev 2) + 30 Phase 7 adversarial regression tests & live local child-repo LCOV re-verification. |

---

## Decision & History Log

- **2026-11-25 (`REQ-000`, Rev 1):** Initialized `repo-autopilot` multi-agent workspace structure (`AGENTS.md`, `CLAUDE.md`, `.agents/SPEC.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/REQUESTS.md`, `.agents/env.example.json`).
- **2026-11-26 (`M1`–`M5`, `REQ-001`–`REQ-015`):** Completed all 5 implementation phases via Claude Code implementation + Codex (`gpt-6.2-sol` `xhigh`) adversarial milestone & release audits. All 416 offline unit, contract, and adversarial tests pass across 80 suites with zero external npm dependencies.
- **2026-11-26 (`M6`, `REQ-016`–`REQ-018`):** Completed two-job privilege separation (`Job 1` read-only execution + `Job 2` untainted verification/publication), official OpenAI Standard pricing sync, and secret-scrubbing child command wrapper (455 tests pass across 92 suites).
- **2026-11-27 (`M7`, `REQ-019`–`REQ-022`):** Completed post-pilot empirical hardening (native `node:test` LCOV support, `ENGINE_NODE`-pinned child `node_version`, per-file Gate 4 baseline non-regression, Unicode & compound-verb `nonGoalPhrases` + `forbidden_terms`, `.github/autopilot/` contract priority, true offline `--dry-run`, OpenAI refusal-first & `max_output_tokens` guards, `.git/**` deny rules, `author_association` guards, and explicit caller secrets). All 525 tests pass across 107 suites.
