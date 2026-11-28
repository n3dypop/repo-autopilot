// OpenAI Responses API client for repo-autopilot (zero dependencies, Node.js 22).
// - POST https://api.openai.com/v1/responses with Structured Outputs (strict json_schema)
// - Never sends `temperature` / `top_p`
// - Dual output parser (`output_text` + `output[].content[]`), usage normalization
// - Diff sanitizer: strips lockfiles / build artifacts and caps payloads at 60 KB (UTF-8 safe)

export const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/responses';
export const ALLOWED_MODELS = Object.freeze(['gpt-6.2-sol', 'gpt-6.2-astra']);
export const VALID_REASONING_EFFORTS = Object.freeze(['medium', 'high', 'xhigh']);
export const FORBIDDEN_SAMPLING_KEYS = Object.freeze(['temperature', 'top_p']);
export const DEFAULT_MAX_DIFF_BYTES = 61440;
export const TRUNCATION_NOTICE = '\n...[TRUNCATED_TO_60KB]';
/** Per-attempt HTTP timeout for standard calls (3 minutes). */
export const DEFAULT_TIMEOUT_MS = 180_000;
/** Total deadline across all attempts and backoff sleeps for standard calls (5 minutes). */
export const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;
/** Per-attempt HTTP timeout for deep-reasoning calls (`gpt-6.2-astra` or `reasoningEffort: "xhigh"`, 8 minutes). */
export const DEEP_TIMEOUT_MS = 480_000;
/** Total deadline across attempts and backoff sleeps for deep-reasoning calls (12 minutes). */
export const DEEP_TOTAL_TIMEOUT_MS = 720_000;

/** Resolve default per-attempt and total deadlines based on model and reasoning effort. */
export function resolveDefaultTimeouts({ model = null, reasoningEffort = null } = {}) {
  if (model === 'gpt-6.2-astra' || reasoningEffort === 'xhigh') {
    return { timeoutMs: DEEP_TIMEOUT_MS, totalTimeoutMs: DEEP_TOTAL_TIMEOUT_MS };
  }
  return { timeoutMs: DEFAULT_TIMEOUT_MS, totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS };
}

const FILE_HEADER = 'diff --git ';

// ---------------------------------------------------------------------------
// Diff sanitization
// ---------------------------------------------------------------------------

/** Default lockfile / build-artifact exclusion patterns (tested against repo-relative paths). */
export const DEFAULT_EXCLUDE_PATTERNS = Object.freeze([
  /\.lock$/i, // yarn.lock, Cargo.lock, poetry.lock, Gemfile.lock, ...
  /\.lockb$/i, // bun.lockb
  /(^|\/)[^/]*-lock\.json$/i, // package-lock.json, *-lock.json
  /(^|\/)npm-shrinkwrap\.json$/i,
  /(^|\/)pnpm-lock\.ya?ml$/i,
  /(^|\/)dist\//, // dist/**
  /(^|\/)build\//, // build/**
  /\.min\.js$/i,
  /\.min\.css$/i,
  /\.map$/i,
]);

function unquoteGitPath(p) {
  const t = String(p ?? '').trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return t;
}

function stripPrefix(p) {
  return p.replace(/^[ab]\//, '');
}

/** Extract the repo-relative path(s) touched by one `diff --git` section. */
export function getDiffSectionPaths(section) {
  const lines = section.split('\n');
  const paths = new Set();
  for (const line of lines) {
    const m = line.match(/^(?:\+\+\+|---) (.+?)\s*$/);
    if (m) {
      const p = unquoteGitPath(m[1].split('\t')[0]);
      if (p !== '/dev/null') paths.add(stripPrefix(p));
      continue;
    }
    const r = line.match(/^rename (?:from|to) (.+)$/) ?? line.match(/^copy (?:from|to) (.+)$/);
    if (r) paths.add(unquoteGitPath(r[1]));
    if (line.startsWith('@@')) break; // hunks started: headers are done
  }
  if (paths.size === 0) {
    const rest = lines[0].slice(FILE_HEADER.length).replace(/\r$/, '');
    // Unambiguous symmetric form: `a/<P> b/<P>` (handles paths containing spaces).
    if ((rest.length - 5) % 2 === 0 && rest.startsWith('a/')) {
      const p = (rest.length - 5) / 2;
      const left = rest.slice(2, 2 + p);
      const right = rest.slice(2 + p + 3);
      if (rest.slice(2 + p, 2 + p + 3) === ' b/' && left === right) paths.add(left);
    }
    if (paths.size === 0) {
      const m = rest.match(/^"?a\/(.+?)"? "?b\/(.+?)"?$/);
      if (m) {
        paths.add(m[1]);
        paths.add(m[2]);
      }
    }
  }
  return [...paths];
}

/**
 * Truncate a string so its UTF-8 encoding is at most `maxBytes`, never splitting
 * a multi-byte character (the result is always valid UTF-8).
 */
export function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = Math.max(0, maxBytes);
  // Back up while `end` points at a UTF-8 continuation byte (0b10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Remove lockfile / build-artifact sections from a unified diff and cap it at
 * `maxBytes` (default 60 KB) on a UTF-8 character boundary.
 * @returns {{ text: string, truncated: boolean, excludedFiles: string[], originalBytes: number, finalBytes: number }}
 */
export function sanitizeAndTruncateDiff(diffText, options = {}) {
  const {
    maxBytes = DEFAULT_MAX_DIFF_BYTES,
    excludePatterns = DEFAULT_EXCLUDE_PATTERNS,
    truncationNotice = TRUNCATION_NOTICE,
  } = options;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes must be a positive integer');
  // Round-trip through UTF-8 so lone surrogates become U+FFFD (valid UTF-8 everywhere).
  const input = Buffer.from(String(diffText ?? ''), 'utf8').toString('utf8');
  const originalBytes = Buffer.byteLength(input, 'utf8');

  const sections = input.split(/^(?=diff --git )/m);
  const kept = [];
  const excludedFiles = [];
  for (const section of sections) {
    if (!section.startsWith(FILE_HEADER)) {
      kept.push(section); // preamble (e.g. `git format-patch` header)
      continue;
    }
    const paths = getDiffSectionPaths(section);
    // Every touched path must be an artifact: a rename `build/x.js -> src/x.js` stays visible.
    const excluded = paths.length > 0 && paths.every((p) => excludePatterns.some((re) => re.test(p)));
    if (excluded) excludedFiles.push(...paths.filter((p) => !excludedFiles.includes(p)));
    else kept.push(section);
  }

  let text = kept.join('');
  let truncated = false;
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    truncated = true;
    const noticeBytes = Buffer.byteLength(truncationNotice, 'utf8');
    text = truncateUtf8(text, Math.max(0, maxBytes - noticeBytes)) + truncationNotice;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) text = truncateUtf8(text, maxBytes);
  }
  return { text, truncated, excludedFiles, originalBytes, finalBytes: Buffer.byteLength(text, 'utf8') };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

export class OpenAIRefusalError extends Error {
  constructor(refusal) {
    super(`OpenAI model refused the request: ${refusal || '(no refusal message)'}`);
    this.name = 'OpenAIRefusalError';
    this.refusal = refusal ?? '';
  }
}

export const DEFAULT_MAX_OUTPUT_TOKENS = 16384;

export class OpenAIApiError extends Error {
  constructor(message, { status = null, retryable = false, body = '', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'OpenAIApiError';
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

/** Throw OpenAIRefusalError when any assistant message part is a refusal (checked before any output_text). */
function throwIfRefusal(responseData) {
  for (const item of Array.isArray(responseData?.output) ? responseData.output : []) {
    if (!item || typeof item !== 'object' || ('type' in item && item.type !== 'message')) continue;
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      if (part?.type === 'refusal') throw new OpenAIRefusalError(part.refusal ?? part.text);
    }
  }
}

/**
 * Extract the model's text output from a Responses API payload.
 * Primary: `data.output_text`; fallback: concatenate `output[].content[]` parts
 * of type `output_text`. Throws on refusal or when no text is present.
 */
export function extractOutputText(responseData) {
  throwIfRefusal(responseData); // a nested refusal is never masked by a top-level output_text
  if (typeof responseData?.output_text === 'string' && responseData.output_text.trim() !== '') {
    return responseData.output_text;
  }
  const chunks = [];
  const output = Array.isArray(responseData?.output) ? responseData.output : [];
  for (const item of output) {
    // Only assistant `message` items carry answer text; skip `reasoning`, tool calls, etc.
    // Untyped items are tolerated as legacy message shapes; any present `type` must be 'message'.
    if (!item || typeof item !== 'object' || ('type' in item && item.type !== 'message')) continue;
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (part?.type === 'refusal') throw new OpenAIRefusalError(part.refusal ?? part.text);
      if (part?.type === 'output_text' && typeof part.text === 'string') chunks.push(part.text);
    }
  }
  const text = chunks.join('');
  if (text.trim() !== '') return text;
  const status = responseData?.status ? ` (status: ${responseData.status}` : '';
  const reason = responseData?.incomplete_details?.reason ? `, reason: ${responseData.incomplete_details.reason}` : '';
  throw new Error(`OpenAI response contained no output_text${status}${status ? `${reason})` : ''}`);
}

const toCount = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);

/** Normalize Responses API `.usage` into `{ input_tokens, cached_tokens, output_tokens, total_tokens }`. */
export function extractUsage(responseData) {
  const usage = responseData?.usage ?? {};
  const input_tokens = toCount(usage.input_tokens);
  const cached_tokens = toCount(usage.input_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0);
  const output_tokens = toCount(usage.output_tokens);
  const total_tokens = usage.total_tokens !== undefined ? toCount(usage.total_tokens) : input_tokens + output_tokens;
  return { input_tokens, cached_tokens, output_tokens, total_tokens };
}

/**
 * Usage record (`{ model, input_tokens, cached_tokens, output_tokens, total_tokens }`) for an
 * error thrown by `callResponsesApi` after a billed HTTP 200 (refusal / invalid JSON output),
 * or null when the error carries no usage (network / HTTP failures are not billed).
 */
export function usageRecordFromError(err, fallbackModel = null) {
  if (!err || typeof err !== 'object' || !err.usage || typeof err.usage !== 'object') return null;
  return { model: err.model ?? fallbackModel ?? null, ...err.usage };
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse a `Retry-After` header (delta-seconds or HTTP-date) into milliseconds, or null. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const date = Date.parse(s);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);

function assertNoSamplingParams(obj, where) {
  if (obj && typeof obj === 'object') {
    for (const key of FORBIDDEN_SAMPLING_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new TypeError(`"${key}" must never be sent to the OpenAI Responses API (found in ${where})`);
      }
    }
  }
}

/**
 * Call the OpenAI Responses API with Structured Outputs and retry/backoff.
 * @returns {Promise<{ parsed: any, rawText: string, usage: object, model: string, responseId: string|null }>}
 */
export async function callResponsesApi(options = {}) {
  assertNoSamplingParams(options, 'options');
  assertNoSamplingParams(options.extraBody, 'extraBody');
  const defaultTimeouts = resolveDefaultTimeouts({ model: options.model, reasoningEffort: options.reasoningEffort });
  const {
    model,
    reasoningEffort,
    instructions,
    input,
    schema,
    schemaName,
    extraBody = {},
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    endpoint = DEFAULT_ENDPOINT,
    env = process.env,
    apiKey = env?.OPENAI_API_KEY,
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 60000,
    timeoutMs = defaultTimeouts.timeoutMs,
    totalTimeoutMs = defaultTimeouts.totalTimeoutMs,
    timeoutSignalImpl = (ms) => AbortSignal.timeout(ms),
    now = Date.now,
  } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive number');
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) throw new TypeError('totalTimeoutMs must be a positive number');

  if (!ALLOWED_MODELS.includes(model)) {
    throw new TypeError(`model must be one of ${ALLOWED_MODELS.join(', ')} (got ${JSON.stringify(model)})`);
  }
  if (!VALID_REASONING_EFFORTS.includes(reasoningEffort)) {
    throw new TypeError(`reasoningEffort must be one of ${VALID_REASONING_EFFORTS.join(', ')} (got ${JSON.stringify(reasoningEffort)})`);
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new TypeError('schema must be a JSON Schema object');
  if (typeof schemaName !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(schemaName)) {
    throw new TypeError('schemaName must match /^[A-Za-z0-9_-]{1,64}$/');
  }
  if (typeof input !== 'string' && !Array.isArray(input)) throw new TypeError('input must be a string or an array');
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new TypeError('maxRetries must be a non-negative integer');

  if (maxOutputTokens !== null && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0)) {
    throw new TypeError('maxOutputTokens must be a positive integer or null');
  }
  const body = {
    ...(maxOutputTokens !== null && !('max_output_tokens' in (extraBody ?? {})) ? { max_output_tokens: maxOutputTokens } : {}),
    ...(extraBody ?? {}),
    model,
    reasoning: { effort: reasoningEffort },
    ...(instructions !== undefined && instructions !== null ? { instructions } : {}),
    input,
    text: { format: { type: 'json_schema', name: schemaName, strict: true, schema } },
  };
  for (const key of FORBIDDEN_SAMPLING_KEYS) delete body[key];
  const payload = JSON.stringify(body);

  // Total deadline across every attempt and backoff so retries never outlive the workflow job.
  const deadline = now() + totalTimeoutMs;
  const remaining = () => deadline - now();
  const deadlineError = () =>
    new OpenAIApiError(
      `OpenAI request exceeded total deadline of ${totalTimeoutMs} ms${lastError ? ` (last error: ${lastError.message})` : ''}`,
      { status: lastError?.status ?? null, retryable: false, cause: lastError },
    );
  /** Sleep before a retry, capped at the remaining budget; false when no budget is left. */
  const backoffSleep = async (ms) => {
    const left = remaining();
    if (left <= 0) return false;
    await sleepImpl(Math.min(ms, left));
    return remaining() > 0;
  };

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    const left = remaining();
    if (left <= 0) throw deadlineError();
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: payload,
        signal: timeoutSignalImpl(Math.max(1, Math.min(timeoutMs, left))),
      });
    } catch (err) {
      lastError = new OpenAIApiError(`OpenAI request failed: ${err?.message ?? err}`, { retryable: true, cause: err });
      if (attempt < maxRetries && !(await backoffSleep(backoff))) throw deadlineError();
      continue;
    }

    const rawBody = await res.text().catch(() => '');
    if (!res.ok) {
      const retryable = isRetryableStatus(res.status);
      lastError = new OpenAIApiError(
        `OpenAI API returned HTTP ${res.status}: ${rawBody.slice(0, 500)}`,
        { status: res.status, retryable, body: rawBody.slice(0, 2000) },
      );
      if (!retryable) throw lastError;
      if (attempt < maxRetries) {
        const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'), now());
        if (!(await backoffSleep(Math.min(maxDelayMs, retryAfter ?? backoff)))) throw deadlineError();
      }
      continue;
    }

    let data;
    try {
      data = JSON.parse(rawBody);
    } catch (err) {
      throw new OpenAIApiError(`OpenAI API returned non-JSON body: ${err.message}`, { status: res.status, body: rawBody.slice(0, 2000) });
    }
    // HTTP 200 JSON is billed: capture usage before anything that can throw so callers can
    // still record refusal / parse-failure tokens (`err.usage`, `err.model`).
    const usage = extractUsage(data);
    const billedModel = data?.model ?? model;
    const attachUsage = (err) => {
      if (err && typeof err === 'object') {
        err.usage = usage;
        err.model = billedModel;
      }
      return err;
    };
    // Refusals keep their dedicated error type regardless of status.
    try {
      throwIfRefusal(data);
    } catch (err) {
      throw attachUsage(err);
    }
    // Any present `status` must be exactly "completed" (null / numbers / "incomplete" / "failed" are rejected).
    if (data && typeof data === 'object' && 'status' in data && data.status !== 'completed') {
      const reason = data?.incomplete_details?.reason ? ` (reason: ${data.incomplete_details.reason})` : '';
      throw attachUsage(new OpenAIApiError(`OpenAI response status is ${JSON.stringify(data.status)}${reason}`, {
        status: res.status, retryable: false, body: rawBody.slice(0, 2000),
      }));
    }
    let rawText;
    try {
      rawText = extractOutputText(data);
    } catch (err) {
      throw attachUsage(err);
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw attachUsage(new OpenAIApiError(`OpenAI output_text is not valid JSON: ${err.message}`, { status: res.status, body: rawText.slice(0, 2000) }));
    }
    return { parsed, rawText, usage, model: billedModel, responseId: data?.id ?? null };
  }
  throw lastError;
}
