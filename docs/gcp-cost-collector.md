# Optional GCP Cost Collector (Cloud Run + Firestore)

This guide deploys a small HTTP endpoint that stores the per-run cost records sent by
[`scripts/lib/cost-tracker.mjs`](../scripts/lib/cost-tracker.mjs). The monthly aggregate it serves is
read by [`scripts/run-monthly-cost-report.mjs`](../scripts/run-monthly-cost-report.mjs).

- **The collector is optional.** Without `COST_WEBHOOK_URL`, each run still writes its cost table to
  the GitHub step summary, and the monthly report states that collector data is missing.
- **Budget:** about `$0.00–$0.50/mo` for personal or team CI volume. That is well inside a **`$10/mo`**
  envelope, which the [billing budget](#7-billing-budget-alert-5--10) enforces with alerts.
- **Stack:**
  - Node.js 22 on Cloud Run: `min-instances=0` (scales to zero), at most 2 instances
  - Firestore in Native mode
  - One shared secret in Secret Manager

---

## 1. API Contract (must match the engine exactly)

`COST_WEBHOOK_URL` is the **ingest URL with no credentials in it**. The shared token is a separate
secret, `COST_WEBHOOK_TOKEN`, and always travels in the `Authorization: Bearer` header. Store both as
GitHub secrets.

```text
COST_WEBHOOK_URL   = https://SERVICE_HOST/ingest
COST_WEBHOOK_TOKEN = COLLECTOR_TOKEN
```

Cloud Run records each request URL, including its query string, in Cloud Logging. A token in the
URL would therefore be readable by anyone with log access. The engine never sends one:
`cost-tracker.mjs` and `run-monthly-cost-report.mjs` both strip `?key=` / `?token=` query
parameters before sending, and the collector ignores them.

The engine makes two kinds of request.

**1. Ingest.** `cost-tracker.mjs` POSTs to `COST_WEBHOOK_URL` (`POST /ingest`; `POST /` is also accepted).
- Headers: `Content-Type: application/json` and `Authorization: Bearer <COST_WEBHOOK_TOKEN>`.
- The request times out after 10 s. Any failure is a non-fatal `::warning::`, and the token is
  redacted from the warning.

**2. Summary.** `run-monthly-cost-report.mjs` sends `GET /summary?month=YYYY-MM`.
- `buildSummaryUrl` replaces a trailing `/ingest` with `/summary` (or appends `/summary`), drops
  credential query parameters, and sets `month`.
- It authenticates only with `Authorization: Bearer <COST_WEBHOOK_TOKEN>`.

The collector accepts the token **only** from the `Authorization: Bearer` header and compares it in
constant time. If you previously deployed a `?key=` URL, rotate the token (section 8): it is
already in your request logs.

### 1.1 Ingest payload (`schema_version: 1`)

This is the exact body that `recordWorkflowCost()` sends:

<!-- ingest-payload-example -->
```json
{
  "schema_version": 1,
  "timestamp": "2026-11-26T03:14:15.926Z",
  "repository": "owner/repo",
  "layer": "layer1",
  "tier": "S",
  "run_id": "1234567890",
  "run_attempt": "1",
  "claude": { "model": "sonnet", "usd": 0.4213 },
  "openai": [
    {
      "model": "gpt-6.2-sol",
      "input_tokens": 52000,
      "cached_tokens": 12000,
      "output_tokens": 4100,
      "usd": 0.1222
    }
  ],
  "openai_usd": 0.1222,
  "total_usd": 0.5435
}
```

The OpenAI amount follows `config/pricing.json` (`gpt-6.2-sol`: uncached input `$2.00/1M`, cached
input `$0.10/1M`, output `$10.00/1M`; `gpt-6.2-astra`: uncached input `$8.00/1M`, cached input
`$0.40/1M`, output `$40.00/1M`):

```text
uncached input  (52,000 − 12,000) × $2.00 / 1M  = $0.0800
cached input     12,000           × $0.10 / 1M  = $0.0012
output            4,100           × $10.00 / 1M = $0.0410
openai_usd                                       = $0.1222
total_usd        0.4213 + 0.1222                 = $0.5435
```

| Field | Type | Notes |
|---|---|---|
| `schema_version` | number | Always `1`. The collector rejects anything else. |
| `timestamp` | string | ISO-8601 UTC. Its `YYYY-MM` prefix becomes the stored `month`. |
| `repository` | string | `GITHUB_REPOSITORY` (`owner/repo`). Required; the collector rejects `null`. |
| `layer` | string | `layer1` … `layer5`. Required; the collector rejects `null`. |
| `tier` | string \| null | `S`, `A` or `B`. `null` is accepted. |
| `run_id` | string | `GITHUB_RUN_ID`. Required for idempotent storage; the collector rejects `null`. |
| `run_attempt` | string | `GITHUB_RUN_ATTEMPT`, default `"1"`. Each re-run attempt is stored separately. |
| `claude` | object | `{ model: string \| null, usd: number }`. `model` is `null` when Claude did not run. |
| `openai` | array | One `{ model, input_tokens, cached_tokens, output_tokens, usd }` per Responses API call. May be `[]`. |
| `openai_usd` | number | Sum of `openai[].usd`. |
| `total_usd` | number | `claude.usd + openai_usd`. |

**Idempotency:** each record is stored under this document ID:

```js
`${repoSlug}_${run_id}_${attempt}_${layer}`   // repoSlug = repository.replace('/', '__'), attempt = run_attempt ?? '1'
```

Writes use `set()` (overwrite). A webhook delivery retry of the same attempt therefore replaces the
earlier record instead of counting it twice. A GitHub "Re-run jobs" has a new `run_attempt`, is
billed again, and is stored as a separate record.

### 1.2 Summary response (`GET /summary?month=YYYY-MM`)

The collector returns pre-aggregated totals. `normalizeWebhookSummary()` reads this shape directly:

<!-- summary-response-example -->
```json
{
  "month": "2026-11",
  "anthropic_usd": 12.5,
  "openai_usd": 4.25,
  "total_usd": 16.75,
  "record_count": 3,
  "by_repo": {
    "owner/repo": { "anthropic_usd": 10, "openai_usd": 4, "total_usd": 14 },
    "owner/other-repo": { "anthropic_usd": 2.5, "openai_usd": 0.25, "total_usd": 2.75 }
  },
  "by_layer": {
    "layer1": { "anthropic_usd": 8, "openai_usd": 3, "total_usd": 11 },
    "layer2": { "anthropic_usd": 4.5, "openai_usd": 1.25, "total_usd": 5.75 }
  }
}
```

- `month` must equal the requested month. The report rejects a mismatch.
- `anthropic_usd` is the sum of every record's `claude.usd`. `openai_usd` is the sum of `openai_usd`.
- `total_usd` equals `anthropic_usd + openai_usd`. Any amount above that sum would be reported as
  "unattributed".
- `by_repo` and `by_layer` map a key to `{ anthropic_usd, openai_usd, total_usd }`.
- `record_count` is informational. The report ignores it.
- Error responses: `400` (bad month or payload), `401` (bad or missing token), `404`, `413`
  (body > 64 KiB), `500`.

---

## 2. Prerequisites

- A GCP project with billing enabled, plus the `gcloud` CLI (authenticated) and `openssl`.
- An organization policy that allows `allUsers` invokers on Cloud Run (Domain Restricted Sharing
  must not block it). GitHub-hosted runners have no GCP identity. The service therefore relies on
  its own shared-token check, not on Cloud Run IAM.

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"            # pick a region close to you
export SERVICE="autopilot-cost-collector"
export SA_NAME="autopilot-cost-collector"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT_ID"
gcloud services enable \
  run.googleapis.com \
  firestore.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com
```

---

## 3. Firestore (Native mode) & Service Account

```bash
# One (default) database per project. Native mode is required; Datastore mode will not work.
gcloud firestore databases create --location="$REGION" --type=firestore-native

# Least-privilege runtime identity: Firestore read/write only.
gcloud iam service-accounts create "$SA_NAME" --display-name="repo-autopilot cost collector"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/datastore.user"
```

The summary query is a single-field equality filter (`month == "YYYY-MM"`). Firestore indexes single
fields automatically, so **no composite index is needed**.

---

## 4. Shared Token (Secret Manager)

```bash
COLLECTOR_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$COLLECTOR_TOKEN" | gcloud secrets create autopilot-cost-collector-token \
  --replication-policy=automatic --data-file=-
gcloud secrets add-iam-policy-binding autopilot-cost-collector-token \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/secretmanager.secretAccessor"
```

The service **refuses to start** if `COLLECTOR_TOKEN` is empty. An unauthenticated collector would
let anyone inflate or read your cost data.

---

## 5. Service Source

Create a new, empty directory **outside** any child repository, for example `cost-collector/`, with
the two files below. The `@google-cloud/firestore` dependency belongs to this standalone service
only. `repo-autopilot` itself remains zero-dependency.

### `package.json`

```json
{
  "name": "autopilot-cost-collector",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "main": "index.mjs",
  "engines": { "node": "22" },
  "scripts": { "start": "node index.mjs" },
  "dependencies": { "@google-cloud/firestore": "^7.11.0" }
}
```

### `index.mjs`

<!-- collector-source -->
```js
// repo-autopilot cost collector: Cloud Run + Firestore (Node.js 22, ESM).
// POST / | POST /ingest            store one cost-tracker record (schema_version 1), idempotent
// GET  [/...]/summary?month=YYYY-MM  aggregate totals for run-monthly-cost-report.mjs
// GET  /healthz                    liveness (no auth, no data)
import http from 'node:http';
import crypto from 'node:crypto';
import { Firestore, FieldValue } from '@google-cloud/firestore';

const PORT = Number(process.env.PORT) || 8080;
const TOKEN = process.env.COLLECTOR_TOKEN || '';
const COLLECTION = process.env.COLLECTION || 'autopilot_costs';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_USD = 10000;
const LAYERS = new Set(['layer1', 'layer2', 'layer3', 'layer4', 'layer5']);
const TIERS = new Set(['S', 'A', 'B']);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_RE = /^\d{4}-(0[1-9]|1[0-2])-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ATTEMPT_RE = /^[1-9]\d{0,5}$/;

if (!TOKEN) {
  console.error('COLLECTOR_TOKEN is required; refusing to start an unauthenticated collector.');
  process.exit(1);
}

const db = new Firestore();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest();

/** Constant-time check of `Authorization: Bearer <t>` (equal-length digests). Query strings are never read. */
function isAuthorized(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  const presented = header.slice(7).trim();
  return presented.length > 0 && crypto.timingSafeEqual(sha256(presented), sha256(TOKEN));
}

const roundUsd = (n) => Math.round(n * 1e6) / 1e6;

function usd(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_USD) {
    throw new HttpError(400, `${field} must be a number in [0, ${MAX_USD}]`);
  }
  return roundUsd(value);
}

function count(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `${field} must be a non-negative integer`);
  return value;
}

function optionalModel(value, field) {
  if (value === null) return null;
  if (typeof value === 'string' && value.length > 0 && value.length <= 100) return value;
  throw new HttpError(400, `${field} must be a short string or null`);
}

/** Validate a cost-tracker schema_version 1 payload into the stored document. */
function toRecord(p) {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new HttpError(400, 'body must be a JSON object');
  if (p.schema_version !== 1) throw new HttpError(400, 'unsupported schema_version (expected 1)');
  if (typeof p.timestamp !== 'string' || !ISO_RE.test(p.timestamp)) throw new HttpError(400, 'timestamp must be ISO-8601 UTC');
  if (typeof p.repository !== 'string' || !REPO_RE.test(p.repository)) throw new HttpError(400, 'repository must be owner/repo');
  if (!LAYERS.has(p.layer)) throw new HttpError(400, 'layer must be layer1..layer5');
  if (p.tier !== null && !TIERS.has(p.tier)) throw new HttpError(400, 'tier must be S, A, B or null');
  const runId = p.run_id === null || p.run_id === undefined ? '' : String(p.run_id);
  if (!RUN_ID_RE.test(runId)) throw new HttpError(400, 'run_id is required for idempotent storage');
  const attempt = p.run_attempt === null || p.run_attempt === undefined ? '1' : String(p.run_attempt);
  if (!ATTEMPT_RE.test(attempt)) throw new HttpError(400, 'run_attempt must be a positive integer');
  if (p.claude === null || typeof p.claude !== 'object') throw new HttpError(400, 'claude must be an object');
  if (!Array.isArray(p.openai) || p.openai.length > 50) throw new HttpError(400, 'openai must be an array (<= 50 calls)');

  const openai = p.openai.map((c, i) => {
    if (c === null || typeof c !== 'object') throw new HttpError(400, `openai[${i}] must be an object`);
    return {
      model: optionalModel(c.model, `openai[${i}].model`),
      input_tokens: count(c.input_tokens, `openai[${i}].input_tokens`),
      cached_tokens: count(c.cached_tokens, `openai[${i}].cached_tokens`),
      output_tokens: count(c.output_tokens, `openai[${i}].output_tokens`),
      usd: usd(c.usd, `openai[${i}].usd`),
    };
  });
  const claudeUsd = usd(p.claude.usd, 'claude.usd');
  const openaiUsd = usd(p.openai_usd, 'openai_usd');
  const repoSlug = p.repository.replace('/', '__');
  return {
    id: `${repoSlug}_${runId}_${attempt}_${p.layer}`,
    doc: {
      schema_version: 1,
      timestamp: p.timestamp,
      month: p.timestamp.slice(0, 7),
      repository: p.repository,
      layer: p.layer,
      tier: p.tier,
      run_id: runId,
      run_attempt: attempt,
      claude: { model: optionalModel(p.claude.model, 'claude.model'), usd: claudeUsd },
      openai,
      openai_usd: openaiUsd,
      total_usd: usd(p.total_usd, 'total_usd'),
      received_at: FieldValue.serverTimestamp(),
    },
  };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

/** Aggregate one month into the shape run-monthly-cost-report.mjs#normalizeWebhookSummary expects. */
async function summarize(month) {
  const snap = await db.collection(COLLECTION).where('month', '==', month).get();
  const byRepo = new Map();
  const byLayer = new Map();
  let anthropic = 0;
  let openai = 0;
  const add = (map, key, a, o) => {
    const t = map.get(key) ?? { anthropic_usd: 0, openai_usd: 0 };
    t.anthropic_usd += a;
    t.openai_usd += o;
    map.set(key, t);
  };
  snap.forEach((d) => {
    const r = d.data();
    const a = Number(r.claude?.usd) || 0;
    const o = Number(r.openai_usd) || 0;
    anthropic += a;
    openai += o;
    add(byRepo, r.repository, a, o);
    add(byLayer, r.layer, a, o);
  });
  const finish = (map) =>
    Object.fromEntries([...map].map(([k, t]) => {
      const a = roundUsd(t.anthropic_usd);
      const o = roundUsd(t.openai_usd);
      return [k, { anthropic_usd: a, openai_usd: o, total_usd: a + o }];
    }));
  const a = roundUsd(anthropic);
  const o = roundUsd(openai);
  return { month, anthropic_usd: a, openai_usd: o, total_usd: a + o, record_count: snap.size, by_repo: finish(byRepo), by_layer: finish(byLayer) };
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (!isAuthorized(req)) throw new HttpError(401, 'unauthorized');

    if (req.method === 'POST' && (url.pathname === '/' || url.pathname === '/ingest')) {
      const { id, doc } = toRecord(await readJson(req));
      await db.collection(COLLECTION).doc(id).set(doc);
      return send(res, 200, { ok: true, id });
    }
    if (req.method === 'GET' && /\/summary\/?$/.test(url.pathname)) {
      const month = url.searchParams.get('month') ?? '';
      if (!MONTH_RE.test(month)) throw new HttpError(400, 'month must be YYYY-MM');
      return send(res, 200, await summarize(month));
    }
    throw new HttpError(404, 'not found');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err); // never log request URLs or headers
    return send(res, status, { error: status === 500 ? 'internal error' : err.message });
  }
});

server.listen(PORT, () => console.log(`cost collector listening on :${PORT}`));
```

Design notes:

- **Constant-time auth.** Both the presented token and the expected token are SHA-256 hashed before
  `crypto.timingSafeEqual`. This keeps the buffers the same length, so the comparison leaks neither
  the token's content nor its length.
- **Idempotency.** The document ID is `${repoSlug}_${run_id}_${attempt}_${layer}`, written with
  `set()`. Delivery retries of one attempt overwrite; re-run attempts are stored separately.
- **Strict validation.** Payloads are checked for `schema_version: 1`, `owner/repo` format, known
  layers and tiers, a positive `run_attempt`, finite non-negative USD values, a 64 KiB body cap,
  and at most 50 OpenAI calls.
- **No secrets in logs.** The token is accepted only in the `Authorization` header. Cloud Run's
  request logs record the full URL, but never request headers, so the token never reaches Cloud
  Logging. The service itself never logs URLs or headers.

---

## 6. Deploy

From the `cost-collector/` directory. This uses a buildpack source deploy, so you do not need a
Dockerfile:

```bash
gcloud run deploy "$SERVICE" \
  --source . \
  --region="$REGION" \
  --service-account="$SA_EMAIL" \
  --allow-unauthenticated \
  --min-instances=0 --max-instances=2 --memory=256Mi --cpu=1 --concurrency=20 \
  --timeout=30s \
  --set-secrets="COLLECTOR_TOKEN=autopilot-cost-collector-token:latest"

SERVICE_URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
```

If you prefer a container image, use this `Dockerfile` with
`gcloud run deploy ... --source .`; the same flags apply:

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY index.mjs ./
USER node
CMD ["node", "index.mjs"]
```

### Smoke test

```bash
curl -sS "${SERVICE_URL}/healthz"
curl -sS -X POST "${SERVICE_URL}/ingest" -H "Authorization: Bearer ${COLLECTOR_TOKEN}" -H 'Content-Type: application/json' \
  -d '{"schema_version":1,"timestamp":"2026-11-26T00:00:00.000Z","repository":"owner/smoke-test","layer":"layer1","tier":"S","run_id":"1","run_attempt":"1","claude":{"model":"sonnet","usd":0.01},"openai":[],"openai_usd":0,"total_usd":0.01}'
curl -sS -H "Authorization: Bearer ${COLLECTOR_TOKEN}" "${SERVICE_URL}/summary?month=2026-11"
curl -sS -o /dev/null -w '%{http_code}\n' "${SERVICE_URL}/summary?month=2026-11"   # expect 401
```

Running the POST twice must leave `record_count` unchanged, because the write is idempotent.
Afterwards, delete the smoke-test document `owner__smoke-test_1_1_layer1` in the Firestore console.

### Register the GitHub secrets

Set these in each child repository, or once as organization secrets. Also set them in the
repository that runs `monthly-cost-report.yml`:

```bash
gh secret set COST_WEBHOOK_URL   --body "${SERVICE_URL}/ingest"
gh secret set COST_WEBHOOK_TOKEN --body "${COLLECTOR_TOKEN}"
```

`run-monthly-cost-report.mjs` resolves the summary URL to `${SERVICE_URL}/summary?month=YYYY-MM`.
Both requests carry the token only in `Authorization: Bearer`.

---

## 7. Billing Budget Alert ($5 / $10)

```bash
BILLING_ACCOUNT="$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingAccountName)' | sed 's|billingAccounts/||')"
gcloud billing budgets create \
  --billing-account="$BILLING_ACCOUNT" \
  --display-name="repo-autopilot cost collector" \
  --budget-amount=10USD \
  --filter-projects="projects/${PROJECT_ID}" \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=1.0
```

This sends email alerts to billing admins at **$5** (50%) and **$10** (100%) of monthly spend.

Budgets only alert; they do not stop spending. The hard ceiling here is architectural:
- `--max-instances=2`
- `--concurrency=20`
- a 30 s request timeout
- a 64 KiB body cap

---

## 8. Monthly Cost Estimate

Assume **heavy team usage: 10 repositories × ~60 runs/month ≈ 600 POSTs**, plus 1 summary GET per
repository that runs the report.

| Resource | Usage at this volume | Always-free tier (per billing account / project) | Estimated cost |
|---|---|---|---|
| Cloud Run requests | ~600 | 2M requests/month | $0.00 |
| Cloud Run compute | ~600 × ~0.2 s × 1 vCPU / 0.25 GiB | 180k vCPU-s, 360k GiB-s/month | $0.00 |
| Firestore writes | ~600 | 20k/day | $0.00 |
| Firestore reads | ~600 per summary GET | 50k/day | $0.00 |
| Firestore storage | < 1 MiB (~1 KiB/record) | 1 GiB | $0.00 |
| Secret Manager | 1 secret, 1 version; accessed at instance start | 6 active versions, 10k accesses/month | $0.00 |
| Cloud Build (source deploy) | a few builds/month | Free build-minutes quota | $0.00 |
| Artifact Registry (image) | ~100–200 MiB | 0.5 GB | $0.00–$0.05 |
| Network egress | KBs | 1 GB/month (North America) | $0.00 |
| **Total** | | | **≈ $0.00–$0.50/mo** |

Free-tier quotas change over time, so check the current GCP pricing pages. Even at 100× this volume,
the collector stays far below the `$10/mo` budget. To keep Artifact Registry near zero, delete old
`cloud-run-source-deploy` images.

### Token rotation

Add a new secret version, redeploy so the service picks up `:latest`, then update both GitHub
secrets:

```bash
COLLECTOR_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$COLLECTOR_TOKEN" | gcloud secrets versions add autopilot-cost-collector-token --data-file=-
gcloud run services update "$SERVICE" --region="$REGION" \
  --set-secrets="COLLECTOR_TOKEN=autopilot-cost-collector-token:latest"
gh secret set COST_WEBHOOK_URL   --body "${SERVICE_URL}/ingest"
gh secret set COST_WEBHOOK_TOKEN --body "${COLLECTOR_TOKEN}"
```

Afterwards, disable the old version with `gcloud secrets versions disable`.
