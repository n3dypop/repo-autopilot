# PRODUCT.md — Product Strategy Contract for AI Agents

<!-- TODO: Customize for your repository -->
<!--
  Read by `repo-autopilot` Layer 5 (UX friction audit, PM ideation, `ai-prototype`).
  Be concrete and honest: the AI prioritizes proposals against this file.
  "Strict Non-Goals" are HARD exclusions — Layer 5 must never propose or prototype them.
  Placement (Zero-Local-Footprint Recommended): publish this file as `product.md` onto the remote-only
  `autopilot-config` branch via `node scripts/onboard-repo.mjs --repo <owner/repo>` so `main` and local checkouts
  stay completely clean. Fallback placements on `main` (`.github/autopilot/product.md`,
  `.github/autopilot/PRODUCT.md`, or root `PRODUCT.md`) remain supported.
  Delete these HTML comments once customized.
-->

---

## 1. One-Liner & Value Proposition

<!-- TODO: Customize for your repository -->
- **One-liner:** `<Product> helps <target user> <achieve outcome> by <unique approach>.`
- **Value proposition:**

---

## 2. Target Users & Core Jobs-to-be-Done

<!-- TODO: Customize for your repository -->
| Persona | Context | Core Job-to-be-Done | Current Alternative |
|---|---|---|---|
| TODO | TODO | When I ..., I want to ..., so I can ... | TODO |

---

## 3. Differentiators

<!-- TODO: Customize for your repository -->
- 
- 

---

## 4. Current Stage & Monetization Model

<!-- TODO: Customize for your repository -->

```autopilot
stage: pre-pmf            # side-project | pre-release | pre-pmf | growth | maintenance
monetization: freemium    # none | freemium | subscription | usage-based | one-time | ads
```

- **Pricing tiers:** e.g. Free / Pro ($X/mo) / Team ($Y/seat/mo)
- **Revenue constraints:**

---

## 5. Current #1 Bottleneck & North Star Metric

<!-- TODO: Customize for your repository -->

```autopilot
bottleneck: activation    # activation | retention | conversion | onboarding | acquisition | performance
north_star_metric: TODO   # e.g. weekly active projects with >= 1 completed workflow
focus_areas:              # optional; placeholder TODO entries are ignored until customized
  - TODO # e.g. "surface unused local data in widgets", "first-minute onboarding & doctor CLI"
```

Scheduled monthly runs rotate through `focus_areas` when `--focus` is not passed (manual runs can pass the
`focus` workflow input instead).

- **Evidence for the bottleneck:** (funnel data, support tickets, analytics)
- **Current baseline → target:**

---

## 6. Strict Non-Goals (NEVER Propose or Prototype)

> Layer 5 AI MUST treat every bullet below as a **hard exclusion**. Proposals or prototypes that touch
> any of these are rejected automatically.

<!-- TODO: Customize for your repository -->
- Never add features that require collecting additional personal data.
- Never change pricing, billing, or payment flows.
- Never add dark patterns (forced continuity, confirm-shaming, hidden cancellation).
- Never introduce new third-party trackers, ads, or analytics SDKs.
- Never remove or degrade existing accessibility support.
- TODO: product directions explicitly out of scope (e.g. "no native mobile app", "no enterprise SSO")

Optional: list exact words/phrases that must never appear in a Layer 5 proposal or prototype title/sketch.
Entries that are still `TODO` placeholders are ignored.

```autopilot
forbidden_terms:
  - TODO                # e.g. "dark mode", "native app"
```

---

## 7. User Feedback & Competitor Notes

<!-- TODO: Customize for your repository -->
### Recurring user feedback
- 

### Competitors
| Competitor | Strength | Weakness / Gap we exploit |
|---|---|---|
| TODO | TODO | TODO |

---

## 8. `ai-prototype` Acceptance Criteria & Feature Flag Convention

### Feature Flag Convention

<!-- TODO: Customize for your repository -->

```autopilot
feature_flag_mechanism: env      # env | config-file | flag-service | none
feature_flag_pattern: FEATURE_AI_<SNAKE_CASE_NAME>
feature_flag_default: off
```

Lightweight solo-developer patterns:

1. **Lightweight CLI flag / single-file constant:** `--experimental-<name>` or `FEATURE_AI_<SNAKE_CASE_NAME>`
   in one file — no flag service required.
2. **Explicit flagless MVP opt-in (`feature_flag_mechanism: none`):** for small CLI tools, Scriptable widgets,
   or single-user apps where permanent flag plumbing is unwanted. Requires automated test additions covering
   the changed behavior, and the prototype opens as a Draft PR marked with a flagless warning banner.

- Flag lookup location: e.g. `src/config/flags.ts` <!-- TODO -->
- With the flag **off**, behavior must be byte-for-byte identical to `main`.

### Acceptance Criteria (every `ai-prototype` Draft PR)
- [ ] New UI/logic is guarded behind a **default-off** feature flag following the convention above.
- [ ] Does not touch any **Strict Non-Goals** or `CLAUDE.md` security-critical paths.
- [ ] Typecheck, lint, and the full test suite pass; new behavior has tests with the flag on and off.
- [ ] PR body states the hypothesis, the targeted bottleneck/North Star metric, and how to measure success.
- [ ] Scope is a minimal MVP (prefer < 300 changed lines); opened as a **Draft PR** for human review.
