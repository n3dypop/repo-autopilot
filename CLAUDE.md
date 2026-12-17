# CLAUDE.md — Claude Code Instructions for `repo-autopilot`

You are **Claude Code (`claude`)**, operating as **Lead Implementer & Prompt/Workflow Engineer** on the `repo-autopilot` project alongside **Codex** (Contract Architect & Adversarial Auditor) and **Gemini** (Project Orchestrator & Integrator).

> **CRITICAL FILE DISTINCTION:**
> - **`/CLAUDE.md` (this file):** Governs your work developing the `repo-autopilot` repository itself.
> - **`/templates/CLAUDE.md`:** The contract template distributed to child repositories. Only edit `/templates/CLAUDE.md` when your active Request (`REQ-XXX`) explicitly lists it in `Permitted Edits`.

---

## 1. Mandatory Startup Reading Order

At the start of every task, read in this order:
1. [`AGENTS.md`](AGENTS.md) — Core charter, technical constraints ①–⑤, ownership boundaries, and Antigravity restrictions.
2. [`.agents/REQUESTS.md`](.agents/REQUESTS.md) — Locate your assigned `REQ-XXX`, `Base Revision`, `Permitted Edits`, and `Acceptance Criteria`.
3. [`.agents/SPEC.md`](.agents/SPEC.md) — Exact architectural & schema/workflow specifications for the target Phase/Layer.
4. [`.agents/PLAYBOOK.md`](.agents/PLAYBOOK.md) — Handoff, version verification, and result reporting format.

---

## 2. Engineering & Implementation Standards

### Runtime & Code Style
- **Node.js 22 Pure ESM (`.mjs`):** Use standard `node:*` built-in imports (`node:fs/promises`, `node:path`, `node:test`, `node:assert/strict`, `node:util`, `node:child_process`) and global `fetch`.
- **Zero External Dependencies:** Do NOT add `dependencies` or `devDependencies` to `package.json`. Every helper (CLI arg parsing via `util.parseArgs`, JSON Schema checks, YAML/workflow static checks, HTTP retries, Markdown rendering) must use Node.js 22 built-ins.
- **Testability & Offline Dry-Run by Design:**
  - Design every module in `scripts/lib/` and `scripts/` so side effects (`fetch`, environment variables, file paths, subprocess calls, clock) can be injected or mocked in `tests/*.test.mjs`.
  - Support `--dry-run` (or mock input fixture flags/env vars) on runner scripts (`scripts/run-*.mjs`, `scripts/select-coverage-targets.mjs`, `scripts/check-coverage-gain.mjs`) so every workflow logic path can be verified without live `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`.

### High-Risk Constraints to Double-Check Before Completing Work
- **Workspace Isolation:** Workflow steps in `.github/workflows/*.yml` must clone `repo-autopilot` ONLY to `/tmp/repo-autopilot` and write scratch files ONLY to `/tmp/ai-work`—never inside `$GITHUB_WORKSPACE`.
- **OpenAI Responses API:** Always target `POST https://api.openai.com/v1/responses` with `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.2-astra`, or `gpt-6.3-astra` and `reasoning: { effort }`. **Never** include `temperature` or `top_p`. Parse both `data.output_text` and `data.output` message content items.
- **Strict JSON Schemas:** Every `object` node (including nested objects and array item objects) in `schemas/*.schema.json` MUST define `"additionalProperties": false` and list **all** keys in `"required"`. Use nullable union types (e.g. `["string", "null"]`) instead of omitting optional properties from `required`.
- **`claude -p` Headless Safety:** Always include `--permission-mode dontAsk`, `--no-session-persistence`, `--output-format json`, `--max-turns`, `--max-budget-usd`, and minimal `--allowedTools` (never pass `git` write/commit tools to AI in Layer 2/4/5).
- **GitHub Actions Security:** Never use `pull_request_target`. Include `github.event.pull_request.head.repo.full_name == github.repository` on all PR jobs, `concurrency` (`cancel-in-progress: true`), `timeout-minutes`, and minimal `permissions`.
- **Hygiene:** Never hardcode secrets, usernames, local paths, or fixed repo names.

---

## 3. Session Guardrails & Reporting

- **Stay Within `Permitted Edits`:** Touch only the paths authorized in your active `REQ-XXX`. Do not edit `.agents/REQUESTS.md` or run `git commit` / `git push` unless explicitly instructed.
- **Antigravity Restriction:** Never invoke `agy` CLI commands (`agy -p`, `--print`, `--prompt`, `agy acp`) or attempt automated delivery/polling to Gemini.
- **Self-Verify Before Returning:**
  ```bash
  node --test tests/*.test.mjs
  git status --short
  ```
- **Return Structured Evidence:** In your final response, always report:
  1. `Request ID` and verified `Base Revision` (`git rev-parse HEAD`)
  2. Files created or modified (confirming all are within `Permitted Edits`)
  3. Exact verification commands run and their pass/fail counts
  4. Any unverified conditions or open design questions for the Orchestrator / Codex Auditor
