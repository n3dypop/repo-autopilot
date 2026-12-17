# repo-autopilot

**repo-autopilot** is a zero-dependency (Node.js 22, pure ESM) engine of reusable GitHub Actions
workflows. It gives any child repository an AI QA and product team made of two AIs that check each
other's work: Anthropic **Claude Code** (`claude -p`, headless) and the **OpenAI Responses API**
(`gpt-6.1-terra` / `gpt-6.2-sol` / `gpt-6.3-astra`). Deterministic **mechanical gates** sit in front of every write.

---

## 1. Overview & Core Architecture

### Five layers: Defense (1–4) + Offense (5)

| Layer | Role | Reusable workflow | Trigger (child repo) | Output |
|---|---|---|---|---|
| 1 | Defense: PR review | `layer1-pr-review.yml` | `pull_request` (re-runs deeper on the `deep-audit` label) | PR comment |
| 2 | Defense: nightly tests | `layer2-nightly-tests.yml` | schedule / `workflow_dispatch` | Draft PR (`ai-nightly-tests`), **test files only** |
| 3 | Defense: weekly audit | `layer3-weekly-audit.yml` | schedule / `workflow_dispatch` | Issue (`ai-weekly-audit`) + doc-sync Draft PR |
| 4 | Defense: label fix | `layer4-label-fix.yml` | `ai-fix` label on an Issue or same-repo PR | Minimal-diff Draft PR, re-audited by OpenAI |
| 5 | Offense: product evolution | `layer5-product-evolve.yml` | schedule / `workflow_dispatch` (`mode`: `ux-friction` / `pm-ideation`) | UX/PM proposals posted to **GitHub Discussions** |
| 5 | Offense: prototype | `layer5-prototype.yml` | `ai-prototype` label on an Issue or same-repo PR | Feature-flagged (default-off) MVP **Draft PR** |
| — | Cost governance | `monthly-cost-report.yml` | schedule (22nd of each month, `0 0 22 * *`) / `workflow_dispatch` / `workflow_call` | Monthly cost Issue (`ai-cost-report`) |
| — | Engine self-test | `self-test.yml` | `push` / `pull_request` / `workflow_dispatch` in this repo | `validate-repo` + `node --test` |

All files are under [`.github/workflows/`](.github/workflows/). Child repositories never copy them.
They call them through the two caller templates in
[`templates/child-workflows/`](templates/child-workflows/).

### Engine vs. context separation

- **Engine (this repository):** workflows, `scripts/`, `prompts/`, `schemas/`, `config/tiers.json` and
  `config/pricing.json`. You upgrade one engine and every child repository picks up the change.
- **Context (each child repository):** `engineering.md` (legacy fallback: `CLAUDE.md`), which holds
  the engineering contract (commands, `test_file_regex`, `security_critical_paths`, per-layer bot
  constraints), and `product.md` (legacy fallback: `PRODUCT.md`), which holds the product contract
  (users, North Star, **Strict Non-Goals**, feature flag convention). By default, `onboard-repo.mjs`
  publishes these onto a **remote-only orphan branch (`refs/heads/autopilot-config`)** so `main` and
  local working trees stay 100% free of `CLAUDE.md` / `AGENTS.md` files that could interfere with
  interactive local coding agents.

### Two AIs checking each other

- **Claude Code** (`claude -p`) does read-heavy exploration and writes code. It always runs with
  `--permission-mode dontAsk`, `--no-session-persistence`, `--output-format json`, `--max-turns`,
  `--max-budget-usd` and a minimal `--allowedTools` list. Claude never gets `git` write or commit tools.
- **OpenAI Responses API** (`POST https://api.openai.com/v1/responses`, `gpt-6.1-terra` / `gpt-6.2-sol` /
  `gpt-6.3-astra`, `reasoning: { effort }`, with no sampling parameters) runs the adversarial audit and
  ranks targets. Its output must match the strict JSON schemas in [`schemas/`](schemas/).
- Each AI checks the other's output: Claude explores and OpenAI audits (Layer 1), OpenAI ranks and
  Claude writes tests (Layer 2), Claude fixes and OpenAI re-audits (Layer 4).

### Mechanical gates

AI output never reaches a branch until deterministic checks pass. The workflow itself runs these
checks and does the commit; the AIs never commit. Examples:

- **Layer 2** applies five gates, as defined in `layer2-nightly-tests.yml`:
  - **Gate 1 (test files only):** only files matching `test_file_regex` may change, and nothing may
    be deleted. Legacy spec notes and the child `CLAUDE.md` section heading call this check
    "Gate 2"; it is the same `test_file_regex` allow-list.
  - **Gate 2:** the child's typecheck and full test suite must pass.
  - **Gate 3:** the touched tests must pass 2 consecutive runs (anti-flaky).
  - **Gate 4:** line coverage on the target files must strictly increase, with zero regressions.
  - **Gate 5 (upper-tier semantic test audit):** `scripts/run-publish-gate.mjs --kind tests` runs
    `gpt-6.3-astra` (`high`) on the untainted Job 2 runner to reject tautologies, mock-only checks,
    or weak assertions before a Draft PR can be created (salvaging Gate-5-verified sibling test files
    when standalone per-file coverage proof exists).
- **Layer 3:** deduplicated net-new audit findings pass `run-publish-gate.mjs --kind findings`
  (`gpt-6.3-astra` `high`) before an Issue is opened, and doc-sync changes pass both the mechanical
  doc-only gate and `run-publish-gate.mjs --kind docs` before a Draft PR is opened.
- **Layer 4:** typecheck and tests must pass, no `security_critical_paths` may change, and the
  touched files are hash-bound across the test run. `gpt-6.3-astra` (`publish_gate`) then re-audits
  the change before a Draft PR is opened; retries after rejection automatically escalate Claude to `opus`.
- **Layer 5:** `ux-friction` / `pm-ideation` proposals pass `run-publish-gate.mjs --kind proposals`
  (`gpt-6.3-astra` `high`) before a GitHub Discussion is opened (empty runs are skipped cleanly),
  and `ai-prototype` changes must pass mechanical flag/test gates plus a `gpt-6.3-astra`
  (`publish_gate`) audit before a Draft PR is opened.
- **Importance-based model routing, presets & non-downgradable publication floor:** Models adapt dynamically
  by diff/target importance (`detectDiffImportance`), `deep-audit` label, retry feedback, and
  optional child `engineering.md` overrides (`model_preset: economy | balanced | quality | frontier`,
  `importance`, `claude_model`, `openai_model`, `openai_reasoning_effort`). Child contracts may select
  presets or escalate drafting models, **never** weaken `publish_gate` below Astra (`gpt-6.3-astra` /
  `gpt-6.2-astra` at `high`).

### Workspace isolation

Inside a child repository runner, the engine is fetched (`git fetch --depth 1`, pinned to the
reusable workflow's own commit `job.workflow_sha`, or to `autopilot_ref` when set) **only** into
`/tmp/repo-autopilot`. Every scratch file goes **only** to `/tmp/ai-work`. Nothing from the engine is
ever written inside `$GITHUB_WORKSPACE`, so AI artifacts cannot leak into a commit.

### Runner isolation (child code execution)

#### 2-Job Privilege Separation (Layers 2, 4 and Layer 5 `prototype`)

Layers 2, 4 and the Layer 5 prototype run child-controlled code (`install`, `typecheck`, `test`,
`test_single`, `coverage`). Each of these workflows is split into two jobs:

| Job | Workflow job names | Permissions | Responsibility |
|---|---|---|---|
| **Job 1** (untrusted execution) | `generate-tests` (L2), `prepare-and-test` (L4), `build-prototype` (L5) | `contents: read` only | Runs the AI (Claude / OpenAI) and the child's install/typecheck/test/coverage commands. Every child command goes through `scripts/run-child-cmd.mjs`, which scrubs secrets and neutralizes workflow-command files. Hands its diff to Job 2 as an artifact. |
| **Job 2** (trusted publish) | `verify-and-publish` (all three) | write permissions (`contents: write`, `pull-requests: write`, plus `issues: write` where needed) | Starts on a **fresh, untainted runner**, re-checks the mechanical gates on the handed-off diff, then pushes the branch and opens the Draft PR. |

Child code therefore never shares a runner with a write-scoped token. Inside Job 1, the following
also applies:

- Every child command runs through a clean env wrapper that sets `GITHUB_ENV`, `GITHUB_PATH`,
  `GITHUB_OUTPUT` and `GITHUB_STATE` to `/dev/null`. Child code therefore cannot inject environment
  variables, prepend a `PATH` entry or forge step outputs for the verification and PR steps.
- The wrapper also unsets `GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `COST_WEBHOOK_URL`, `COST_WEBHOOK_TOKEN`, `AUTOPILOT_PAT` and the Actions runtime/OIDC tokens.
  Steps that only run child commands also set the four workflow-command variables to `/dev/null`
  at step level.
- The Claude step needs `ANTHROPIC_API_KEY`, so child tests that Claude runs can still read that
  key. Its step-level workflow-command files are `/dev/null`.

**Residual risk.** Inside Job 1, child code still shares the runner's filesystem and user with the
AI step, and the diff it produces is untrusted input to Job 2. For high-assurance repositories,
also do the following:

- Keep the same-repository fork guards.
- Protect `refs/heads/autopilot-config` (via a GitHub Branch Ruleset restricting updates/deletions to
  repository admins) as well as `CLAUDE.md`, `PRODUCT.md` and `.github/workflows/**` with CODEOWNERS.
- Review every AI Draft PR before you mark it ready.

### Operational notes

1. **Draft PRs opened with `GITHUB_TOKEN` do not auto-run Layer 1 or `push` CI.** Events created
   with the default `GITHUB_TOKEN` do not start `push` workflows, `layer1-pr-review.yml` skips
   Draft PRs (`!github.event.pull_request.draft`), and any `pull_request` workflow runs created by
   `GITHUB_TOKEN` may stay queued for manual approval depending on repository policy. To run full
   CI and Layer 1 review on an AI PR, do one of the following:
   - Mark the Draft PR **Ready for review** (or close and reopen it / approve the workflow run).
   - Configure a fine-grained PAT or a GitHub App token for the publish step if you want `push` and
     non-Draft `pull_request` workflows to start automatically without manual approval.
2. **Public repositories and `ai-fix` / `ai-prototype`.** The Issue body becomes AI input. Always
   review an external Issue's body before you apply the `ai-fix` or `ai-prototype` label. Also
   enable **"Enforce a hard limit"** in OpenAI Billing settings, alongside the Anthropic spend
   caps (see [§5](#5-mandatory-api-console-hard-limit-checklist-billing-accident-prevention)).

---

## 2. 5-Minute Child Repository Onboarding

### Recommended: Automated Multi-Repo Rollout Script (`rollout-repo.mjs` / `Invoke-AutopilotRollout.ps1`)

For end-to-end rollout across one or multiple repositories — **safe-rollout setup → Admin-only Branch Ruleset on `refs/heads/autopilot-config` → masked secret setup → PR merge → 1 manual gate verification run → staggered cron schedule activation** — run [`scripts/Invoke-AutopilotRollout.ps1`](scripts/Invoke-AutopilotRollout.ps1) (PowerShell 7) or [`scripts/rollout-repo.mjs`](scripts/rollout-repo.mjs) (cross-platform Node.js 22):

```bash
# Cross-platform Node.js CLI (runs setup -> merge -> 1 manual verify run -> staggered --active PR):
node scripts/rollout-repo.mjs --repo OWNER/CHILD_REPO --tier A --flagless

# Batch rollout across multiple repositories (staggers cron minutes automatically per repo):
node scripts/rollout-repo.mjs --repos OWNER/REPO_A,OWNER/REPO_B --tier A --flagless

# Or run individual rollout stages step-by-step:
node scripts/rollout-repo.mjs --repo OWNER/CHILD_REPO --phase setup --flagless
node scripts/rollout-repo.mjs --repo OWNER/CHILD_REPO --phase protect-only
node scripts/rollout-repo.mjs --repo OWNER/CHILD_REPO --phase verify --verify-layer nightly-tests
node scripts/rollout-repo.mjs --repo OWNER/CHILD_REPO --phase activate
```

```powershell
# PowerShell 7 wrapper (prompts once with masked SecureString input for any missing API keys,
# registers them via gh secret set, and runs the full 4-stage rollout):
pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo OWNER/CHILD_REPO -Tier A -Flagless
pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo OWNER/REPO_A,OWNER/REPO_B -Tier A -Flagless
```

### Low-Level 1-Command Onboarding (`onboard-repo.mjs`)

Run [`scripts/onboard-repo.mjs`](scripts/onboard-repo.mjs) directly when you only want to generate/update contracts or open an onboarding PR without merging or running smoke workflows:

```bash
# Onboard a new child repository (auto-detects stack, publishes remote `autopilot-config`,
# creates all 7 labels + Discussions + Actions PR permissions, and opens a SHA-pinned workflow PR):
node scripts/onboard-repo.mjs --repo OWNER/CHILD_REPO --tier A --stagger --protect-config

# Export generated `engineering.md`, `product.md`, and workflows locally first (or dry-run):
node scripts/onboard-repo.mjs --repo OWNER/CHILD_REPO --tier A --export-dir /tmp/autopilot-preview --dry-run

# Migrate an existing child repo away from `.github/autopilot/CLAUDE.md` & `PRODUCT.md` on `main`:
node scripts/onboard-repo.mjs --repo OWNER/CHILD_REPO --tier A --migrate-from-repo
```

Why `refs/heads/autopilot-config`? Interactive local agents (Claude Code, Codex, Cursor) recursively scan checkouts for `CLAUDE.md` and `AGENTS.md`. Storing `engineering.md` and `product.md` on the remote-only `autopilot-config` branch keeps `main` and local checkouts completely free of CI contract files while `scripts/fetch-autopilot-config.mjs` loads them securely into `/tmp/ai-work` during GitHub Actions runs.

---

### Manual Alternative — Step 1: Add the context contracts

Copy the templates into the **root** of the child repository:

```bash
cp templates/CLAUDE.md  /path/to/child-repo/CLAUDE.md
cp templates/PRODUCT.md /path/to/child-repo/PRODUCT.md
```

**Preferred placement:** put the contracts at `.github/autopilot/CLAUDE.md` and
`.github/autopilot/PRODUCT.md`. This avoids collisions when the root `CLAUDE.md` is gitignored or holds
interactive local instructions. The root `CLAUDE.md` / `PRODUCT.md` remains a supported fallback;
the `.github/autopilot/` copy wins when both exist.

```bash
mkdir -p /path/to/child-repo/.github/autopilot
cp templates/CLAUDE.md  /path/to/child-repo/.github/autopilot/CLAUDE.md
cp templates/PRODUCT.md /path/to/child-repo/.github/autopilot/PRODUCT.md
```

Then fill in every `TODO`:

- **`CLAUDE.md`:**
  - canonical commands (`install`, `typecheck`, `lint`, `test`, `test_single`, `test_coverage`,
    `coverage_output`)
  - `test_file_regex` (the Layer 2 test-files-only allow-list)
  - `security_critical_paths`
  - runtime and project conventions
- **`PRODUCT.md`:**
  - value proposition, target users and North Star metric
  - **Strict Non-Goals**, which Layer 5 treats as hard exclusions
  - the **Feature Flag Convention** (flag naming pattern and lookup location) that every
    `ai-prototype` change must use, default-off

### Step 2: Add the caller workflows

```bash
mkdir -p /path/to/child-repo/.github/workflows
cp templates/child-workflows/ai-qa-events.yml    /path/to/child-repo/.github/workflows/
cp templates/child-workflows/ai-qa-schedules.yml /path/to/child-repo/.github/workflows/
```

In both files:

1. Replace every `YOUR_ORG_OR_USER` with the GitHub owner that hosts your copy of `repo-autopilot`.
   For production, pin `@main` to an immutable release tag or commit SHA.
2. Set `repo_tier` to `S`, `A` or `B` (see the [Tier Matrix](#6-tier-matrix--customization-reference)).
   Also set `runtime` to `node`, `python` or `go`.
3. Keep the same-repository fork guards and the per-job `concurrency` / minimal `permissions` blocks
   exactly as shipped.
4. Under **Settings → Actions → General → Workflow permissions**, enable
   **"Allow GitHub Actions to create and approve pull requests"**. Layers 2, 3, 4 and 5 open Draft PRs.

### Step 3: Create labels and enable Discussions

Run this from inside the child repository clone (requires the `gh` CLI):

```bash
gh label create deep-audit       --color B60205 --description "Layer 1: re-run PR review with deep-audit models" --force
gh label create ai-nightly-tests --color 0E8A16 --description "Layer 2: AI-generated nightly test PRs" --force
gh label create ai-weekly-audit  --color 5319E7 --description "Layer 3: weekly security/debt audit" --force
gh label create ai-fix           --color D93F0B --description "Layer 4: request a minimal-diff AI fix" --force
gh label create ai-prototype     --color 1D76DB --description "Layer 5: request a feature-flagged MVP Draft PR" --force
gh label create ai-cost-report   --color FBCA04 --description "Monthly AI cost & credit report" --force
gh label create ai-doc-sync      --color C5DEF5 --description "Layer 3: AI documentation-sync Draft PRs" --force
```

That is 7 labels. Layer 3 auto-creates `ai-doc-sync` on its first doc-sync PR, but creating it
up front keeps colors and descriptions consistent.

Layer 5 scheduled runs (`ux-friction`, `pm-ideation`) post to **GitHub Discussions**. Enable it
under **Settings → General → Features → Discussions**. Alternatively:

```bash
gh repo edit --enable-discussions
```

Then add the secrets (section 4). Onboarding is done.

---

## 3. Public vs. Private Repository Operations

### Reusable workflow access

A child repository can call a reusable workflow in another repository only if GitHub allows it:

- **`repo-autopilot` is Public:** any repository can call it. You need no extra settings.
- **`repo-autopilot` is Private or Internal:** in the `repo-autopilot` repository, open
  **Settings → Actions → General → Access** and choose
  **"Accessible from repositories owned by the user"** (personal account) or
  **"Accessible from repositories in the organization"** (organization). Without this setting, the
  child's `uses:` line fails with "workflow was not found".

### When `AUTOPILOT_PAT` is needed

Each reusable workflow fetches the engine source into `/tmp/repo-autopilot` with
`git fetch --depth 1`, using the child repository runner.

- **`repo-autopilot` is Public:** the fetch is anonymous. **Do not create `AUTOPILOT_PAT`.**
  Public does not mean careless: never hardcode secrets, usernames or local paths in the engine or in
  the caller workflows. Everything flows through `secrets.*`.
- **`repo-autopilot` is Private:** the child runner's `GITHUB_TOKEN` cannot read another private
  repository. Create a **fine-grained PAT** with these settings:
  - Resource owner: the owner of `repo-autopilot`
  - Repository access: **only** `repo-autopilot`
  - Permissions: **Contents: Read-only** (Metadata: Read-only is added automatically), nothing else
  - A short expiry that you rotate

  Store it as the `AUTOPILOT_PAT` secret in each child repository, or as an organization secret.
  The workflows send it only as a masked `AUTHORIZATION: basic` extra header during the engine
  fetch. It is never written to disk.

`monthly-cost-report.yml` uses `AUTOPILOT_PAT` when it is set and falls back to `github.token`. So
when it runs inside `repo-autopilot` itself, it needs no PAT.

---

## 4. Organization / Repository Secrets Setup

The caller templates forward secrets explicitly (`secrets:` with the five names below, each as
`${{ secrets.NAME }}`) instead of `secrets: inherit`, so unrelated repository secrets are never handed to
the reusable workflows. You can define them per repository or once as **organization secrets** that are
visible to the selected repositories.

| Secret | Required | Used by | Purpose |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | **Yes** | Layers 1–5 | Claude Code (`claude -p`) authentication. |
| `OPENAI_API_KEY` | **Yes** | Layers 1–5 | OpenAI Responses API authentication. |
| `COST_WEBHOOK_URL` | Optional | Layers 1–5 (cost tracker), `monthly-cost-report.yml` | Credential-free collector ingest URL, for example `COST_WEBHOOK_URL=https://SERVICE_HOST/ingest`. Each run POSTs its cost record to it. The monthly report reads `GET https://SERVICE_HOST/summary?month=YYYY-MM`. Never put a token in the query string. See [`docs/gcp-cost-collector.md`](docs/gcp-cost-collector.md). |
| `COST_WEBHOOK_TOKEN` | Optional | Layers 1–5 (cost tracker), `monthly-cost-report.yml` | Shared collector token. It is sent only as `Authorization: Bearer <token>`, on both the `/ingest` POST and the `/summary` GET. |
| `AUTOPILOT_PAT` | Optional | All reusable workflows | Fine-grained, Contents read-only PAT. Needed **only** when `repo-autopilot` is Private (see section 3). |
| `COST_REPORT_PAT` | Optional | `monthly-cost-report.yml` | Fine-grained, **Actions: Read-only** PAT on tracked child repositories. Enables GCP-free monthly cost aggregation from GitHub Actions job logs when `COST_WEBHOOK_URL` is unset and `AUTOPILOT_TRACKED_REPOS` (or `AUTOPILOT_FLAGSHIP_REPOS`) is configured. |

```bash
# Repository-level (run inside the child repo clone; values are read from stdin, not shell history)
gh secret set ANTHROPIC_API_KEY
gh secret set OPENAI_API_KEY
gh secret set COST_WEBHOOK_URL      # optional
gh secret set COST_WEBHOOK_TOKEN    # optional (every repo that sets COST_WEBHOOK_URL)
gh secret set AUTOPILOT_PAT         # optional (private repo-autopilot only)

# Or organization-level, visible to selected repositories
gh secret set ANTHROPIC_API_KEY --org YOUR_ORG --visibility selected --repos "repo-a,repo-b"
```

The optional repository variable `AUTOPILOT_FLAGSHIP_REPOS` is a comma-separated `owner/repo` list.
It tells the monthly report which flagship repositories to prioritize in its surplus-credit menu.

Cost tracking is best-effort. A missing or failing `COST_WEBHOOK_URL` only produces a `::warning::`
and never fails CI. The webhook URL is treated as a secret and redacted from every log message.
Legacy `?key=` / `?token=` query credentials are stripped before any request. They are sent as a
Bearer header instead, so they never reach Cloud Run request logs. Rotate any token that was
previously deployed in a URL.

Without a collector and without local records, the monthly report marks spend as **unknown**. It
then recommends no surplus runs instead of assuming `$0` was spent.

---

## 5. Mandatory API Console Hard-Limit Checklist (Billing Accident Prevention)

`--max-budget-usd`, `--max-turns` and tier gating cap each run, but **only provider-side hard limits
can stop a runaway bill.** Complete this checklist before enabling any schedule:

- [ ] **Anthropic Console**
  - Create a dedicated workspace for CI.
  - Set a **monthly spend limit** on it.
  - Turn **auto-reload OFF** so the account cannot refill itself.
  - Issue `ANTHROPIC_API_KEY` from that workspace only.
- [ ] **OpenAI Platform**
  - Use a dedicated project.
  - Set a **monthly budget hard limit** under Limits and turn on **"Enforce a hard limit"** in
    Billing settings.
  - Turn **auto-recharge OFF** under Billing.
  - Issue `OPENAI_API_KEY` as a project key restricted to that project.
- [ ] **GitHub Actions**
  - Set a **spending limit** under Billing & plans. Use `$0` if you only want the free minutes.
  - Keep every caller job's `concurrency` group (`cancel-in-progress: true` on event-driven jobs).
  - Keep the fork guard `github.event.pull_request.head.repo.full_name == github.repository`.
  - Never switch to a privileged target-branch PR trigger.
  - Keep `timeout-minutes` on every job.
- [ ] **GCP Billing** (only if you deploy the optional cost collector)
  - Create a **Billing Budget** on the project with alert thresholds at **`$5`** (50%) and **`$10`**
    (100%) per month.
  - Commands are in [`docs/gcp-cost-collector.md`](docs/gcp-cost-collector.md#7-billing-budget-alert-5--10).
- [ ] **Monthly review**
  - Read the `ai-cost-report` Issue opened on the 22nd. To match your real monthly caps, pass
    `anthropic_budget_usd` / `openai_budget_usd` on a manual run. For scheduled runs, set the
    optional Repository or Organization Variables `MONTHLY_ANTHROPIC_BUDGET_USD` /
    `MONTHLY_OPENAI_BUDGET_USD`. Precedence is dispatch input, then variable, then `50`.

---

## 6. Tier Matrix & Customization Reference

The source of truth is [`config/tiers.json`](config/tiers.json). Layers that are disabled for a tier
exit early without spending credits.

### Layer enablement & cadence

| Layer / Tier | S (Flagship / monetized repos) | A (Active development / experimental repos) | B (Maintenance repos) |
|---|---|---|---|
| `layer1` | ✅ pull_request | ✅ pull_request | ✅ pull_request |
| `layer2` | ✅ daily | ✅ 3x_weekly | — |
| `layer3` | ✅ weekly | — | ✅ monthly |
| `layer4` | ✅ on_demand | ✅ on_demand | — |
| `layer5` | ✅ ux: biweekly, pm: monthly | ✅ monthly | — |

### Model & budget caps (per run)

| Tier | Claude default (model / max budget / max turns) | Claude `deep-audit` / `high_importance` | OpenAI default (model / effort) | OpenAI overrides |
|---|---|---|---|---|
| **S** | `sonnet` / $1.5 / 25 turns | `fable` / $3 / 35 turns (`high_importance`: `opus` / $2.5 / 35 turns) | `gpt-6.2-sol` / `high` | publish_gate: `gpt-6.3-astra` / `high`; deep_audit, layer3_audit, layer5_pm: `gpt-6.3-astra` / `xhigh` |
| **A** | `sonnet` / $1 / 20 turns | `opus` / $2 / 30 turns | `gpt-6.2-sol` / `high` | publish_gate, deep_audit: `gpt-6.3-astra` / `high`; layer5_pm: `gpt-6.3-astra` / `xhigh` |
| **B** | `sonnet` / $0.6 / 15 turns | `opus` / $1.2 / 20 turns | `gpt-6.2-sol` / `medium` | publish_gate, deep_audit: `gpt-6.3-astra` / `high` |

OpenAI override precedence (from `resolveTierConfig` in
[`scripts/lib/cost-tracker.mjs`](scripts/lib/cost-tracker.mjs)): `publish_gate` enforces a
non-downgradable `gpt-6.3-astra` (`high`) floor (with automatic `model_not_found` fallback to
`gpt-6.2-astra`) before any PR, Issue, or Discussion is published; otherwise `deep_audit` takes
priority, then layer-specific overrides (`layer3_audit`, `layer5_pm`), then `high` importance
(`publish_gate`), then the tier default and optional `model_preset` (`economy` | `balanced` |
`quality` | `frontier`).

### Pricing used for cost estimates

Source: [`config/pricing.json`](config/pricing.json). Prices are USD per 1M tokens. Update this file
when provider prices change. Unknown models are counted as $0 and flagged with a warning.

| Provider | Model key | Model ID | Input | Cached input | Output | Cache write |
|---|---|---|---|---|---|---|
| OpenAI | `gpt-6.1-terra` | `gpt-6.1-terra` | $1.00 | $0.05 | $5.00 | — |
| OpenAI | `gpt-6.2-sol` | `gpt-6.2-sol` | $2.00 | $0.10 | $10.00 | — |
| OpenAI | `gpt-6.2-astra` | `gpt-6.2-astra` | $8.00 | $0.40 | $40.00 | — |
| OpenAI | `gpt-6.3-astra` | `gpt-6.3-astra` | $8.00 | $0.40 | $40.00 | — |
| Anthropic | `haiku` | `claude-haiku-5-5` | $0.10 | $0.01 | $0.50 | $0.13 |
| Anthropic | `sonnet` | `claude-sonnet-5-5` | $2.00 | $0.10 | $10.00 | $2.50 |
| Anthropic | `opus` | `claude-opus-5-5` | $4.00 | $0.20 | $20.00 | $5.00 |
| Anthropic | `fable` | `claude-fable-5-2` | $8.00 | $0.20 | $40.00 | $10.00 |

Claude cost comes from `total_cost_usd` in the `claude -p --output-format json` result. The pricing
table is the fallback when that field is missing.

### Reusable workflow inputs

| Workflow | Inputs (`workflow_call`) |
|---|---|
| `layer1-pr-review.yml` | `repo_tier`, `runtime`, `fail_on_critical`, `autopilot_ref` |
| `layer2-nightly-tests.yml` | `repo_tier`, `runtime`, `max_targets`, `test_file_regex`, `install_cmd`, `typecheck_cmd`, `test_cmd`, `test_single_cmd`, `coverage_cmd`, `coverage_file`, `node_version`, `autopilot_ref` |
| `layer3-weekly-audit.yml` | `repo_tier`, `runtime`, `autopilot_ref` |
| `layer4-label-fix.yml` | `repo_tier`, `runtime`, `typecheck_cmd`, `test_cmd`, `node_version`, `autopilot_ref` |
| `layer5-product-evolve.yml` | `repo_tier`, `runtime`, `mode`, `discussion_category`, `focus`, `autopilot_ref` |
| `layer5-prototype.yml` | `repo_tier`, `runtime`, `typecheck_cmd`, `test_cmd`, `node_version`, `autopilot_ref` |
| `monthly-cost-report.yml` | `month`, `anthropic_budget_usd`, `openai_budget_usd`, `flagship_repos`, `autopilot_ref` |
| `self-test.yml` | — (not reusable) |

- `repo_tier` (`S` | `A` | `B`) and `runtime` (`node` | `python` | `go`) are required everywhere
  they appear.
- Command inputs such as `test_cmd` or `coverage_cmd` override the canonical commands declared in
  the child's `CLAUDE.md`.
- The child template `ai-qa-schedules.yml` has an optional `max_targets` dispatch input (number,
  default `2`) and forwards it to `layer2-nightly-tests.yml`. Example:
  `gh workflow run ai-qa-schedules.yml -R <owner/repo> -f layer=nightly-tests -f max_targets=5`.
- `monthly-cost-report.yml` budget inputs fall back to the `MONTHLY_ANTHROPIC_BUDGET_USD` /
  `MONTHLY_OPENAI_BUDGET_USD` repository variables, then to `50`.
- **Layer 5 solo-developer capabilities:**
  - *Themed ideation:* the optional `focus` input steers a single run, e.g.
    `gh workflow run ai-qa-schedules.yml -R <owner/repo> -f layer=pm-ideation -f focus="onboarding & first-minute value"`.
    Scheduled monthly runs rotate through the optional `focus_areas` list in `PRODUCT.md`. Strict Non-Goals
    always override a conflicting focus.
  - *Stateful Product Memory:* each Discussion embeds a machine-readable `<!-- ai-product-ledger ... -->`
    comment. Layer 5 reads recent Discussions (honoring repo-owner 👍 / 👎 reactions), `ai-prototype`
    Issues/PRs, and the last 30 days of `git log` so it does not repeat open, shipped, or rejected ideas.
  - *One-tap prototype creation:* each proposal includes a pre-filled `/issues/new?labels=ai-prototype...`
    link (capped at 1,800 characters, no shell snippets) carrying `<!-- ai-prototype-ref ... -->`.
  - *Flagless opt-in:* set `feature_flag_mechanism: none` in `PRODUCT.md` for lightweight CLI, widget, or
    solo repositories; automated behavior tests plus Draft PR review replace permanent runtime flags.
- An empty `autopilot_ref` (the default) pins the engine to the exact commit of the reusable workflow.
- `node_version` (Layers 2, 4 and 5; optional) overrides the child Node.js version when `runtime` is
  `node`. Empty falls back to the `node_version` key in the child contract, then to `22`. The engine and
  config resolution always run on Node 22; only the child's install/typecheck/test steps use the
  resolved version (set up in the read-only first job, never in the publishing job).
- **Contract placement:** each workflow reads `.github/autopilot/CLAUDE.md` first and falls back to the
  root `CLAUDE.md`; likewise `.github/autopilot/PRODUCT.md` before root `PRODUCT.md`. On PR runs the
  trusted copy comes from the base branch.
- **Coverage formats:** Istanbul `coverage/coverage-summary.json` and LCOV (`coverage/lcov.info`) are both
  supported, so native `node:test` works with
  `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage/lcov.info`.
  An optional `coverage_exclude:` list in the contract drops files from target selection.
- **Public Issue protection:** an `issues` event labeled `ai-fix` or `ai-prototype` runs only when the
  issue author's `author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`; other authors never start
  a paid write run.

---

## 7. Local Development & Self-Testing

This repository has **zero dependencies**. You only need Node.js ≥ 22. Every runner script supports
`--dry-run` or injected fixtures, so you can exercise all logic paths offline without
`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`.

```bash
node scripts/validate-repo.mjs   # schemas, workflows, configs & security invariants
node --test tests/*.test.mjs     # full offline test suite (same as `npm test`)
```

`self-test.yml` runs the same two commands on every push and pull request.

Example offline dry runs:

```bash
node scripts/lib/cost-tracker.mjs --layer layer1 --tier S --repository owner/repo --dry-run
node scripts/run-monthly-cost-report.mjs --month 2026-11 --dry-run
```

Repository layout:

| Path | Contents |
|---|---|
| `.github/workflows/` | Reusable layer workflows, monthly cost report, self-test |
| `scripts/`, `scripts/lib/` | Runner scripts and shared libraries (OpenAI client, cost tracker, coverage parser, GitHub comments) |
| `prompts/` | Layer prompts for Claude and OpenAI |
| `schemas/` | Strict JSON Schemas for OpenAI structured outputs |
| `config/` | `tiers.json` and `pricing.json` |
| `templates/` | `CLAUDE.md`, `PRODUCT.md` and `child-workflows/` caller templates for child repositories |
| `docs/` | Operator guides, such as [`docs/gcp-cost-collector.md`](docs/gcp-cost-collector.md) |
| `tests/` | `node:test` suites, including the adversarial suites |
