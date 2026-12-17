# `repo-autopilot` Technical Specification Reference

This self-contained specification defines the architecture, directory layout, 5-layer workflow behaviors, technical constraints, tier/cost rules, child repository contracts, and Definition of Done for `repo-autopilot`.

---

## 1. Repository Directory Structure

### Parent Repository (`repo-autopilot`)

```text
repo-autopilot/
├── .github/
│   └── workflows/
│       ├── layer1-pr-review.yml          # PR review & adversarial edge-case audit
│       ├── layer2-nightly-tests.yml      # Nightly coverage target selection & test Draft PR
│       ├── layer3-weekly-audit.yml       # Weekly security, debt & spec-drift audit
│       ├── layer4-label-fix.yml          # Autonomous fix & re-audit triggered by `ai-fix` label
│       ├── layer5-product-evolve.yml     # Biweekly UX audit & monthly PM ideation (Discussions)
│       ├── layer5-prototype.yml          # Feature-flagged MVP Draft PR triggered by `ai-prototype` label
│       ├── monthly-cost-report.yml       # 22nd-of-month balance summary & surplus credit Issue
│       └── self-test.yml                 # Lint, schema validation & unit tests for repo-autopilot itself
├── config/
│   ├── pricing.json                      # Model unit pricing table (per 1M tokens: input, cached, output)
│   └── tiers.json                        # S / A / B tier definitions (models, budgets, frequencies, enabled layers)
├── prompts/
│   ├── layer1-claude-explore.md
│   ├── layer1-openai-audit.md
│   ├── layer2-openai-select.md
│   ├── layer2-claude-test.md
│   ├── layer3-openai-audit.md
│   ├── layer3-claude-sync.md
│   ├── layer4-claude-fix.md
│   ├── layer4-openai-verify.md
│   ├── layer5-ux-friction.md
│   ├── layer5-pm-ideation.md
│   └── layer5-prototype.md
├── schemas/
│   ├── layer1-claude-review.schema.json
│   ├── layer1-openai-audit.schema.json
│   ├── layer2-coverage-targets.schema.json
│   ├── layer3-weekly-audit.schema.json
│   ├── layer4-verify.schema.json
│   └── layer5-product-proposals.schema.json
├── scripts/
│   ├── lib/
│   │   ├── openai-client.mjs             # Responses API wrapper, retry/backoff, dual output_text parser, usage extraction
│   │   ├── cost-tracker.mjs              # Claude + OpenAI cost calculator, $GITHUB_STEP_SUMMARY writer, non-fatal Webhook POST
│   │   ├── github-comment.mjs            # HTML marker-based PR/Issue comment Upsert helper
│   │   └── coverage-parser.mjs           # Runtime-agnostic adapter for Node (json-summary) & Python (coverage.py JSON)
│   ├── validate-repo.mjs                 # Zero-dependency schema, config & workflow static security validator
│   ├── run-layer1-audit.mjs
│   ├── select-coverage-targets.mjs
│   ├── check-coverage-gain.mjs
│   ├── run-layer3-audit.mjs
│   ├── run-layer4-verify.mjs
│   ├── run-layer5-product.mjs
│   └── run-monthly-cost-report.mjs
├── tests/                                # Unit & dry-run tests using built-in `node:test`
├── templates/
│   ├── CLAUDE.md                         # Engineering conventions template for child repositories
│   ├── PRODUCT.md                        # Product strategy & Strict Non-Goals template for child repositories
│   └── child-workflows/
│       ├── ai-qa-events.yml              # Caller workflow for Layer 1 / 4 / 5 (prototype)
│       └── ai-qa-schedules.yml           # Caller workflow for Layer 2 / 3 / 5 (scheduled)
├── docs/
│   └── gcp-cost-collector.md             # Minimal GCP Cloud Run + Firestore cost aggregation endpoint guide
└── README.md                             # Setup guide, Org Secrets, Public/Private ops, API hard-limit checklist
```

### Child Repository Minimum Footprint
Each adopting project adds only:
- `CLAUDE.md` (tech stack, test/coverage commands, forbidden actions, conventions)
- `PRODUCT.md` (target audience, stage, monetization, Strict Non-Goals, current bottleneck)
- `.github/workflows/ai-qa-events.yml`
- `.github/workflows/ai-qa-schedules.yml`

---

## 2. Five-Layer Architecture Specification

| Layer | Workflow | Triggers | Dual-AI Pipeline Order & Roles | Deliverables & Mechanical Gates |
|---|---|---|---|---|
| **Layer 1** | `layer1-pr-review.yml` | PR `opened`, `synchronize`, `reopened`, `labeled` (non-Draft) | **Claude (read-only context exploration) -> OpenAI (adversarial edge-case & security audit)**. Upgrades to deep model when `deep-audit` label is present. | Upsert into a single PR comment (`<!-- ai-dual-review -->`). Optional CI failure when `critical` findings exist (`fail_on_critical`). |
| **Layer 2** | `layer2-nightly-tests.yml` | Nightly `cron` + `workflow_dispatch` | **OpenAI (ranks targets by churn x low coverage) -> Claude (authors & runs tests)**. Immediately skips if >= 3 open `ai-nightly-tests` PRs exist. | **Draft PR created ONLY if all 4 mechanical gates pass:** (1) Only test files modified, (2) Typecheck + full test suite pass, (3) Added tests pass 2 consecutive runs (anti-flaky), (4) Strict net coverage gain on target file(s). |
| **Layer 3** | `layer3-weekly-audit.yml` | Weekly Sunday `cron` + `workflow_dispatch` | **OpenAI (holistic security, authz & architecture debt audit) -> Claude (README/docs vs. implementation drift sync)**. | Prioritized Audit Issue (with duplicate suppression) + Doc-Sync Draft PR (only when concrete drift exists). |
| **Layer 4** | `layer4-label-fix.yml` | Issue or PR labeled `ai-fix` | **Claude (minimal-diff fix + passing tests) -> OpenAI (adversarial re-audit of diff & side-effect check)**. | Commit / PR created ONLY if OpenAI verification passes AND mechanical test gates pass; otherwise discard working tree changes and post rejection rationale comment. |
| **Layer 5** | `layer5-product-evolve.yml` | Biweekly/monthly `cron` + `ai-prototype` label + `workflow_dispatch` | Reads `PRODUCT.md`; **Claude (discovers UX friction & low-cost data-backed improvements) x OpenAI (evaluates PM impact, retention, monetization & Strict Non-Goals)**. | Scheduled runs publish proposals to **GitHub Discussions** (GraphQL API). `ai-prototype` creates a feature-flagged MVP **Draft PR**. |

---

## 3. Critical Technical Constraints

### ① Runtime & Zero Dependencies
- **Node.js 22** standard runtime; built-in `fetch` for HTTP/REST/GraphQL and `node:test` for unit tests.
- Zero external npm packages in `scripts/`.
- Workflow `inputs.runtime` (`node` / `python` / `go`) selects test/typecheck/coverage adapter behavior (`node` complete in v1; `python` extensible adapter in `coverage-parser.mjs`).

### ② CI Workspace Isolation
- Child repo lives in `$GITHUB_WORKSPACE`.
- **Never clone `repo-autopilot` inside `$GITHUB_WORKSPACE`.**
- Always clone `repo-autopilot` (`--depth 1`) to **`/tmp/repo-autopilot`** and write all intermediate files (diffs, coverage snapshots, raw JSON responses) to **`/tmp/ai-work`**.

### ③ `claude -p` Invocation Rules
- Auth: `ANTHROPIC_API_KEY` environment variable only.
- Mandatory headless flags:
  - `--permission-mode dontAsk`
  - `--no-session-persistence`
  - `--output-format json` (plus `--json-schema` reading `.structured_output` when structured)
  - `--max-turns <N>` and `--max-budget-usd <USD>` (injected from `config/tiers.json`)
- Least-privilege `--allowedTools`:
  - Layer 1 & Layer 5 (analysis): `"Read,Grep,Glob,Bash(git diff *),Bash(git log *)"` (read-only).
  - Layer 2, Layer 4 & Layer 5 (prototype): `Read,Grep,Glob,Edit,Write` + explicitly specified test/typecheck commands only. **Never allow `git` commands inside Claude**; workflow shell handles git staging/commits/push/PR creation after gates succeed.

### ④ OpenAI Responses API Rules
- Endpoint: `POST https://api.openai.com/v1/responses`
- Models:
  - Economy: `gpt-6.1-terra`
  - Standard: `gpt-6.2-sol`
  - Deep audit / PM ideation / `publish_gate`: `gpt-6.3-astra` (fallback: `gpt-6.2-astra`)
- Reasoning: `reasoning: { effort: "medium" | "high" | "xhigh" }`. **Never send `temperature` or `top_p`.**
- Structured Outputs: `text: { format: { type: "json_schema", name: "...", strict: true, schema: ... } }`.
  - Every `object` in `schemas/*.schema.json` must have `"additionalProperties": false` and list all properties in `"required"`.
  - Fallback parser must check `data.output_text` first, then scan `data.output[]` -> `content[]` for `type === "output_text"`.
- Input bounding: strip lockfiles and build outputs (`*.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `dist/**`, `build/**`, `*.min.js`) and cap raw diff payloads at **60 KB** (61,440 bytes) with a clear truncation notice.

### ⑤ Security & Cost Safety Guards
- Never use `pull_request_target`.
- Guard all PR jobs with `github.event.pull_request.head.repo.full_name == github.repository`.
- Configure `concurrency` (`cancel-in-progress: true`) on PR workflows and explicit `timeout-minutes` + minimal `permissions` on all workflows.
- Layer 2 Gate 2 must enforce test-file-only modifications via regex (from child `CLAUDE.md` or workflow input); reject and discard if any production/config file was touched.
- Never hardcode secrets, tokens, fixed usernames, or fixed repository names (resolve via `github.repository_owner`, `github.repository`, or workflow `inputs`).

---

## 4. Tier Budget Matrix & Cost Tracking

Child repositories pass only `repo_tier` (`S` | `A` | `B`), resolved against `config/tiers.json`:

| Tier | Target Repos | Enabled Layers | Claude Max Budget / Run | OpenAI Model & Reasoning Effort |
|---|---|---|---|---|
| **S** | Flagship / monetized repos | Layers 1–5 (all) | `$1.50` (`deep-audit`: `$3.00` / `fable`; `high`: `$2.50` / `opus`) | `gpt-6.2-sol` (`high`); Audit & PM: `gpt-6.3-astra` (`xhigh`) |
| **A** | Active development / experimental | Layers 1, 2 (3x/wk), 4, 5 (monthly) | `$1.00` (`sonnet`; `high`/`deep-audit`: `$2.00` / `opus`) | `gpt-6.2-sol` (`high`); PM: `gpt-6.3-astra` (`xhigh`) |
| **B** | Maintenance repos | Layers 1, 3 (1x/mo) | `$0.60` (`sonnet`; `high`/`deep-audit`: `$1.20` / `opus`) | `gpt-6.2-sol` (`medium`) |

### Cost Tracker (`scripts/lib/cost-tracker.mjs`)
- Runs at workflow completion (`if: always()`).
- Reads Claude cost from `claude_raw.json` (`.total_cost_usd`) and calculates OpenAI cost from Responses API `.usage` (`input_tokens`, `input_tokens_details.cached_tokens` / `cached_tokens`, `output_tokens`) multiplied by `config/pricing.json`.
- Outputs:
  1. Appends a structured Markdown cost table to `$GITHUB_STEP_SUMMARY` (mandatory).
  2. If `COST_WEBHOOK_URL` secret is non-empty, sends a JSON payload via `POST` in non-fatal mode (log warning on network/HTTP failure; never fail the workflow).
- `monthly-cost-report.yml` runs on the **22nd of each month** (plus `workflow_dispatch`), summarizing month-to-date spend against monthly credit targets and opening an Issue with concrete surplus credit utilization actions (e.g., Tier S `max_targets=5` run or themed Layer 5 ideation).

---

## 5. Child Repository Contract Templates (`templates/`)

1. **`templates/CLAUDE.md`:** Tech stack, canonical commands (`typecheck`, `lint`, `test`, `test:coverage`), test file placement & regex pattern (machine-readable marker/section for Layer 2 Gate 2), mocking policy, security-critical paths, and per-layer Bot restrictions (Layers 2, 4, 5).
2. **`templates/PRODUCT.md`:** One-liner, target users, differentiators, current stage & monetization model, #1 bottleneck, **Strict Non-Goals** (features/directions AI must never propose), user feedback & competitor notes, and `ai-prototype` acceptance criteria (feature flag conventions).
3. **`templates/child-workflows/ai-qa-events.yml` & `ai-qa-schedules.yml`:** Minimal copy-pasteable caller workflows referencing reusable workflows with `repo_tier` and `secrets: inherit` (or explicit secret mapping).
