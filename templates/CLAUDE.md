# CLAUDE.md — Engineering Contract for AI Agents

> **Placement (Zero-Local-Footprint Recommended):** publish this file as `engineering.md` onto the remote-only
> `autopilot-config` branch via `node scripts/onboard-repo.mjs --repo <owner/repo>` so your default branch (`main`)
> and local working tree contain **zero** `CLAUDE.md` / `AGENTS.md` files that could collide with interactive local
> coding agents. Fallback placements on `main` (`.github/autopilot/engineering.md`, `.github/autopilot/CLAUDE.md`,
> or root `CLAUDE.md`) remain supported.

<!-- TODO: Customize for your repository -->
<!--
  This file is read by `repo-autopilot` reusable workflows (Layers 1–5) and by
  `claude -p` running inside them. Keep the machine-readable `key: value` lines
  inside the fenced ```autopilot``` blocks intact; edit only the values.
  Delete these HTML comments once customized.
-->

---

## 1. Tech Stack & Runtime

<!-- TODO: Customize for your repository -->

```autopilot
runtime: node            # node | python | go  (must match the `runtime` input in ai-qa-*.yml)
language: TypeScript     # e.g. TypeScript, JavaScript, Python, Go
framework: TODO          # e.g. Next.js 15, FastAPI, Gin
package_manager: npm     # npm | pnpm | yarn | uv | pip | poetry | go
node_version: 22         # or python_version / go_version
# Optional model preset, importance & drafting overrides (publish_gate always stays >= gpt-6.3-astra at high):
# model_preset: balanced # economy | balanced | quality | frontier
# importance: auto       # auto | standard | high | critical (or importance_layer1 .. importance_layer5)
# claude_model: sonnet   # haiku | sonnet | opus | fable (or claude_model_layer1 .. claude_model_layer5)
# openai_model: gpt-6.2-sol          # gpt-6.1-terra | gpt-6.2-sol | gpt-6.2-astra | gpt-6.3-astra
# openai_reasoning_effort: high      # medium | high | xhigh
```

- Source code lives in: `src/` <!-- TODO -->
- Tests live in: `tests/` and/or colocated `*.test.ts` <!-- TODO -->

---

## 2. Canonical Commands

<!-- TODO: Customize for your repository. Bots run ONLY these commands. -->

```autopilot
install: npm ci
typecheck: npm run typecheck
lint: npm run lint
test: npm test
test_single: npx vitest run <file>
test_coverage: npm run test:coverage
coverage_output: coverage/coverage-summary.json   # Node: istanbul json-summary | Python: coverage.json (coverage json)
```

Coverage formats: Istanbul JSON (`coverage/coverage-summary.json`) and LCOV (`coverage/lcov.info`) are both
supported. Native `node:test` projects can use LCOV, for example
`test_coverage: node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage/lcov.info`
with `coverage_output: coverage/lcov.info`.

Optional: exclude files from Layer 2 coverage-target selection (globs, repo-relative POSIX paths):

```autopilot
coverage_exclude:
  - "**/*.generated.*"
  - src/vendor/**
```

<!--
  Python example:
    install: uv sync
    typecheck: uv run mypy .
    lint: uv run ruff check .
    test: uv run pytest
    test_single: uv run pytest <file>
    test_coverage: uv run pytest --cov --cov-report=json:coverage.json
    coverage_output: coverage.json
  Go example:
    install: go mod download
    typecheck: go vet ./...
    lint: golangci-lint run
    test: go test ./...
    test_single: go test -run <TestName> ./<pkg>
    test_coverage: go test -coverprofile=coverage.out ./...
    coverage_output: coverage.out
-->

---

## 3. Test File Conventions & Gate 1 (Test-Files-Only) Regex

> **Gate numbering:** this test-files-only check is **Gate 1** in `layer2-nightly-tests.yml` and the
> `repo-autopilot` README (Gate 1 test files only → Gate 2 typecheck + full suite → Gate 3 two
> consecutive runs → Gate 4 strict coverage gain). The `repo-autopilot` SPEC §4⑤ calls the same
> check the *test-only gate*. All of these names refer to the `test_file_regex` allow-list; it is
> never the typecheck/full-suite gate (Gate 2).

Layer 2 (Nightly Tests) **Gate 1** (test files only) rejects the entire change if even **one** changed or added file
does not match `test_file_regex` (matched against repo-relative POSIX paths). A workflow input
may override this value.

```autopilot
test_file_regex: ^(tests?/.*|.*\.(test|spec)\.[cm]?[jt]sx?)$
```

<!--
  Python example:  test_file_regex: ^(tests/.*|.*/test_[^/]*\.py|.*_test\.py|conftest\.py)$
  Go example:      test_file_regex: ^.*_test\.go$
  Include fixture/snapshot directories only if bots may legitimately create them,
  e.g. ^(tests?/.*|.*\.(test|spec)\.[cm]?[jt]sx?|.*/__snapshots__/.*)$
-->

- Naming: `<module>.test.ts` next to the module, or `tests/<module>.test.ts`. <!-- TODO -->
- Test framework: `vitest` / `jest` / `node:test` / `pytest` / `go test`. <!-- TODO -->
- Shared helpers & fixtures: `tests/fixtures/`, `tests/helpers/`. <!-- TODO -->

---

## 4. Mocking & Determinism Policy

- **No live external network** in unit tests (HTTP APIs, databases, third-party SDKs, LLM APIs). Mock at the module or HTTP boundary.
- Fixtures live under `tests/fixtures/` and must contain **no real secrets or personal data**.
- Freeze time and randomness (fake timers, seeded RNG, injected clocks); never depend on wall-clock, timezone, or test ordering.
- No `sleep`-based waits; use deterministic hooks or fake timers.
- New tests must pass **2 consecutive runs** (Layer 2 Gate 3 anti-flaky check).
- Approved mocking tools: <!-- TODO: e.g. vi.mock, msw, nock, unittest.mock, httptest -->

---

## 5. Security-Critical Paths & High-Scrutiny Areas

Layer 1 (PR Review) and Layer 3 (Weekly Audit) apply maximum scrutiny here; Layers 2, 4 and 5 must
**not modify** these paths without explicit human review.

<!-- TODO: Customize for your repository -->

```autopilot
security_critical_paths:
  - src/auth/**
  - src/billing/**
  - src/payments/**
  - migrations/**
  - db/schema/**
  - .github/workflows/**
  - "**/*.env*"
  - config/secrets/**
```

- Authentication / authorization & session handling
- Billing, payments, entitlements & pricing logic
- Database migrations & schema changes
- Secrets, credentials, tokens & environment configuration
- CI/CD workflows & deployment configuration
- PII handling, logging of user data, data export/deletion

---

## 6. Per-Layer Bot Constraints

### Layer 1 — PR Review (`ai-dual-review`)
- Read-only. Never edit files, push commits, or approve/merge PRs.

### Layer 2 — Nightly Tests (`ai-nightly-tests`)
- **Test files ONLY.** Every changed file must match `test_file_regex`.
- **Never modify production code**, configuration, lockfiles, or CI.
- **Never weaken assertions** (no deleting/loosening existing tests, no `.skip`/`.only`/`xfail`, no snapshot blind-updates, no lowering coverage thresholds).
- If a test reveals a real bug, leave the failing case out and describe it in the PR body instead of "fixing" production code.

### Layer 3 — Weekly Audit
- Doc-sync PRs may edit documentation only (`README.md`, `docs/**`). Findings are reported as Issues.

### Layer 4 — Label Fix (`ai-fix`)
- **Minimal diff**: change only what the Issue/PR requires; no drive-by refactors, renames, or formatting churn.
- Add or update a test that reproduces the bug before/with the fix.
- **Never touch** migrations, auth, billing, secrets, or `security_critical_paths` without explicit human review — stop and explain in a comment instead.
- Never add new runtime dependencies without human approval.

### Layer 5 — Product Prototype (`ai-prototype`)
- All new UI/logic **must be guarded behind a default-off feature flag** (see `PRODUCT.md` → Feature Flag Convention).
- Must respect `PRODUCT.md` **Strict Non-Goals** as hard exclusions.
- Prototypes open as **Draft PRs** only and must not change existing default behavior when the flag is off.

### All Layers
- Bots never run `git` write commands; the workflow commits only after mechanical gates pass.
- Never print, log, or commit secrets.

---

## 7. Project Conventions

<!-- TODO: Customize for your repository -->
- Code style / formatter:
- Error handling conventions:
- Logging conventions:
- Directory / module boundaries:
