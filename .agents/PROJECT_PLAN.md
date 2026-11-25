# `repo-autopilot` Master Project Plan & Role Division

## 1. Orchestration Architecture

To build `repo-autopilot` reliably and without single-model blind spots, our local development workflow mirrors `repo-autopilot`'s own runtime architecture:

```
                    ┌──────────────────────────────────────┐
                    │         User (Project Owner)         │
                    │  Approves Plan, Spec & Budget Scope  │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │   Gemini / Antigravity (Coordinator) │
                    │  • Owns .agents/REQUESTS.md & Git    │
                    │  • Dispatches scoped REQ-XXX tasks   │
                    │  • Runs final mechanical DoD checks  │
                    └───────┬──────────────────────┬───────┘
                            │                      │
         Implementation &   │                      │  Contract Validation &
         Prompt/YAML Drafts │                      │  Adversarial Gate Audit
                            ▼                      ▼
           ┌─────────────────────────┐    ┌─────────────────────────┐
           │   Claude Code (claude)  │    │      Codex (codex)      │
           │  • scripts/** (ESM)     │───▶│  • Schema strictness    │
           │  • .github/workflows/** │    │  • Security/Fork guards │
           │  • prompts/** & docs/** │◀───│  • /tmp isolation check │
           │  • templates/** & tests │    │  • Edge/Negative tests  │
           └─────────────────────────┘    └─────────────────────────┘
```

### Why This Division Works
1. **Claude Code (`claude`)** excels at multi-file repository scaffolding, clean Node.js 22 ESM implementation, structured prompt engineering (`prompts/*.md`), child repository templates (`templates/`), and GitHub Actions YAML authoring.
2. **Codex (`codex`)** excels at adversarial specification checking—catching subtle OpenAI Structured Outputs violations (`additionalProperties: false` / missing `required` keys), Responses API contract bugs (`temperature` leaks, `output_text` fallback edge cases), GitHub Actions security gaps (`pull_request_target`, fork leaks, `$GITHUB_WORKSPACE` contamination), and missing negative test cases (e.g., Layer 2 Gate 2 non-test file tampering).
3. **Gemini (Orchestrator)** prevents edit collisions by enforcing non-overlapping `Permitted Edits` per `REQ-XXX`, verifying Git revisions before and after every step, running mechanical checks, and committing only audited milestones.

---

## 2. Five-Phase Roadmap & Request Breakdown

Development proceeds strictly phase-by-phase (never building all 5 layers at once). Each phase ends with an independent Codex milestone audit and a clean Git commit verified against the Definition of Done.

### Phase 0: Team Setup & Baseline Initialization (`M0`)
- **`REQ-000` (Orchestrator -> User Review):** Create `AGENTS.md`, `CLAUDE.md`, `.gitignore`, `.agents/SPEC.md`, `.agents/PLAYBOOK.md`, `.agents/PROJECT_PLAN.md`, `.agents/REQUESTS.md`, and `.agents/env.example.json`; verify local `node`, `claude`, and `codex` CLI execution routes and commit baseline (`M0`).

---

### Phase 1: Foundation, Shared Libraries, Templates & Self-Test (`M1`)

| Req ID | Task Summary | Owner (Write) | Auditor (Review) | Key Deliverables |
|---|---|---|---|---|
| `REQ-001` | Repo metadata, pricing/tier configs & static repo validators | Claude Code | Codex | `package.json` (zero deps, `test` & `validate` scripts), `config/pricing.json`, `config/tiers.json`, `scripts/validate-repo.mjs` (validates strict OpenAI JSON schemas + workflow safety rules), `tests/validate-repo.test.mjs` |
| `REQ-002` | Core shared libraries (`scripts/lib/`) & unit tests | Claude Code | Codex | `scripts/lib/openai-client.mjs`, `scripts/lib/cost-tracker.mjs`, `scripts/lib/github-comment.mjs`, `scripts/lib/coverage-parser.mjs`, `tests/openai-client.test.mjs`, `tests/cost-tracker.test.mjs`, `tests/github-comment.test.mjs`, `tests/coverage-parser.test.mjs` |
| `REQ-003` | Child repo contract templates & `self-test.yml` | Claude Code | Codex | `templates/CLAUDE.md`, `templates/PRODUCT.md`, `templates/child-workflows/ai-qa-events.yml`, `templates/child-workflows/ai-qa-schedules.yml`, `.github/workflows/self-test.yml` |
| `REQ-004` | Phase 1 Adversarial Audit & Edge-Case Test Hardening | Codex | Gemini (Verify) | Full Phase 1 audit report + adversarial edge-case unit tests (`tests/phase1-adversarial.test.mjs` if gaps found) |

**Phase 1 Exit Gate:** `node --test` green, `node scripts/validate-repo.mjs` green, `self-test.yml` verified, shared contracts frozen for Phase 2.

---

### Phase 2: Layer 1 (PR Review) & Layer 2 (Nightly Test Factory) (`M2`)

| Req ID | Task Summary | Owner (Write) | Auditor (Review) | Key Deliverables |
|---|---|---|---|---|
| `REQ-005` | Layer 1 Dual-AI PR Review & Upsert Comment pipeline | Claude Code | Codex | `schemas/layer1-claude-review.schema.json`, `schemas/layer1-openai-audit.schema.json`, `prompts/layer1-claude-explore.md`, `prompts/layer1-openai-audit.md`, `scripts/run-layer1-audit.mjs`, `.github/workflows/layer1-pr-review.yml`, `tests/layer1-audit.test.mjs` |
| `REQ-006` | Layer 2 Nightly Coverage Selector, 4 Mechanical Gates & Workflow | Claude Code | Codex | `schemas/layer2-coverage-targets.schema.json`, `prompts/layer2-openai-select.md`, `prompts/layer2-claude-test.md`, `scripts/select-coverage-targets.mjs`, `scripts/check-coverage-gain.mjs`, `.github/workflows/layer2-nightly-tests.yml`, `tests/layer2-gates.test.mjs` |
| `REQ-007` | Phase 2 Adversarial Security & Isolation Audit | Codex | Gemini (Verify) | Audit of `/tmp/repo-autopilot` & `/tmp/ai-work` isolation, fork guard, `deep-audit` tier escalation, `<3` open PR skip rule, and Gate 1–4 bypass attempts (`tests/phase2-adversarial.test.mjs`) |

**Phase 2 Exit Gate:** Offline dry-run of Layer 1 & Layer 2 with fixture diffs/coverage JSON passes; Gate 2 provably rejects any non-test file touch; zero `$GITHUB_WORKSPACE` pollution in YAML steps.

---

### Phase 3: Layer 3 (Weekly Audit) & Layer 4 (`ai-fix` Autonomous Fix) (`M3`)

| Req ID | Task Summary | Owner (Write) | Auditor (Review) | Key Deliverables |
|---|---|---|---|---|
| `REQ-008` | Layer 3 Weekly Security/Debt Audit & Doc-Sync PR pipeline | Claude Code | Codex | `schemas/layer3-weekly-audit.schema.json`, `prompts/layer3-openai-audit.md`, `prompts/layer3-claude-sync.md`, `scripts/run-layer3-audit.mjs` (with Issue dedup logic), `.github/workflows/layer3-weekly-audit.yml`, `tests/layer3-audit.test.mjs` |
| `REQ-009` | Layer 4 `ai-fix` Minimal Patch & OpenAI Post-Fix Verification | Claude Code | Codex | `schemas/layer4-verify.schema.json`, `prompts/layer4-claude-fix.md`, `prompts/layer4-openai-verify.md`, `scripts/run-layer4-verify.mjs`, `.github/workflows/layer4-label-fix.yml`, `tests/layer4-verify.test.mjs` |
| `REQ-010` | Phase 3 Adversarial Audit (Dedup & Rollback Safety) | Codex | Gemini (Verify) | Audit of Issue spam prevention, Layer 4 rejected-patch clean discard & failure comment flow, and permission scoping (`tests/phase3-adversarial.test.mjs`) |

**Phase 3 Exit Gate:** Duplicate weekly findings do not create duplicate Issues; rejected Layer 4 diffs are cleanly discarded and explained via comment without committing.

---

### Phase 4: Layer 5 (Product Evolution & Prototype) & Monthly Cost Report (`M4`)

| Req ID | Task Summary | Owner (Write) | Auditor (Review) | Key Deliverables |
|---|---|---|---|---|
| `REQ-011` | Layer 5 UX Friction, PM Ideation (Discussions) & `ai-prototype` MVP PR | Claude Code | Codex | `schemas/layer5-product-proposals.schema.json`, `prompts/layer5-ux-friction.md`, `prompts/layer5-pm-ideation.md`, `prompts/layer5-prototype.md`, `scripts/run-layer5-product.mjs` (GitHub GraphQL Discussions + Strict Non-Goals check), `.github/workflows/layer5-product-evolve.yml`, `tests/layer5-product.test.mjs` |
| `REQ-012` | Monthly Cost Aggregation & Surplus Credit Utilization Issue | Claude Code | Codex | `.github/workflows/monthly-cost-report.yml` (plus supporting report generator/script & unit tests in `tests/monthly-cost-report.test.mjs`) |
| `REQ-013` | Phase 4 Adversarial Audit (Non-Goals & GraphQL Resilience) | Codex | Gemini (Verify) | Audit of `PRODUCT.md` Strict Non-Goals enforcement, GraphQL error handling, feature-flag enforcement on `ai-prototype`, and 22nd-of-month surplus math (`tests/phase4-adversarial.test.mjs`) |

**Phase 4 Exit Gate:** Mock GraphQL Discussions posting, `ai-prototype` Draft PR gating, and monthly surplus credit menu generation pass unit & dry-run tests.

---

### Phase 5: Operational Docs, GCP Cost Collector & Final Release Audit (`M5`)

| Req ID | Task Summary | Owner (Write) | Auditor (Review) | Key Deliverables |
|---|---|---|---|---|
| `REQ-014` | Operational `README.md` & `docs/gcp-cost-collector.md` | Claude Code | Codex | `README.md` (onboarding, Public vs. Private repo visibility, Org Secrets, Anthropic/OpenAI console hard-limit checklist), `docs/gcp-cost-collector.md` (Cloud Run + Firestore minimal collector within `$10/mo` envelope) |
| `REQ-015` | Full-Repository End-to-End Release Audit | Codex | Gemini + User | Comprehensive audit across all 7 workflows, 6 schemas, 11 prompts, all `scripts/`, `templates/`, `tests/`, and documentation against every Definition of Done criterion |

---

## 3. Key Risk Controls

1. **Zero Schema Drift:** `REQ-001` builds `scripts/validate-repo.mjs` first so every schema and workflow added in Phases 1–4 is mechanically checked for OpenAI `strict: true` compliance and workflow security invariants from day one.
2. **Edit Collision Prevention:** Claude Code and Codex never hold write permissions on overlapping files at the same time; Codex writes only to dedicated `tests/phase*-adversarial.test.mjs` (when authorized) or returns read-only audit findings for Claude Code to address.
3. **Cost & Sandbox Discipline During Development:** Local orchestration runs bounded, non-interactive `claude` / `codex` tasks scoped to individual `REQ-XXX` briefs rather than open-ended multi-phase loops.
