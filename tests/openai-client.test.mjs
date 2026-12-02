import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeAndTruncateDiff,
  budgetAndPrioritizeDiff,
  truncateUtf8,
  extractOutputText,
  extractUsage,
  callResponsesApi,
  parseRetryAfter,
  OpenAIRefusalError,
  OpenAIApiError,
  DEFAULT_ENDPOINT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  DEEP_TIMEOUT_MS,
  DEEP_TOTAL_TIMEOUT_MS,
  resolveDefaultTimeouts,
  usageRecordFromError,
} from '../scripts/lib/openai-client.mjs';
import { runLayer1Audit } from '../scripts/run-layer1-audit.mjs';

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: 'boolean' } },
};

function section(file, body = '+hello\n') {
  return `diff --git a/${file} b/${file}\nindex 111..222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}`;
}

function jsonResponse(status, data, headers = {}) {
  return new Response(typeof data === 'string' ? data : JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function mockFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const impl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    const next = queue.shift();
    if (!next) throw new Error('mockFetch: no more responses');
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next() : next;
  };
  return { impl, calls };
}

const okData = (obj = { ok: true }, extra = {}) => ({
  id: 'resp_123',
  model: 'gpt-6.2-sol',
  output_text: JSON.stringify(obj),
  usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 50, total_tokens: 1050 },
  ...extra,
});

const baseOpts = (fetchImpl, extra = {}) => ({
  apiKey: 'test-key',
  model: 'gpt-6.2-sol',
  reasoningEffort: 'high',
  instructions: 'You are an auditor.',
  input: 'diff here',
  schema: SCHEMA,
  schemaName: 'layer1_audit',
  fetchImpl,
  sleepImpl: async () => {},
  ...extra,
});

describe('sanitizeAndTruncateDiff', () => {
  test('strips lockfiles, dist/, build/, *.min.js, *.map sections and keeps source', () => {
    const diff = [
      section('src/app.js', '+const a = 1;\n'),
      section('package-lock.json'),
      section('pnpm-lock.yaml'),
      section('yarn.lock'),
      section('bun.lockb'),
      section('dist/bundle.js'),
      section('packages/web/build/index.js'),
      section('public/vendor.min.js'),
      section('public/site.min.css'),
      section('src/app.js.map'),
      section('tests/app.test.js', '+test();\n'),
    ].join('');
    const r = sanitizeAndTruncateDiff(diff);
    assert.match(r.text, /src\/app\.js/);
    assert.match(r.text, /tests\/app\.test\.js/);
    for (const f of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'dist/bundle.js', 'vendor.min.js', 'site.min.css', 'app.js.map', 'build/index.js']) {
      assert.ok(!r.text.includes(f), `${f} should be stripped`);
    }
    assert.deepEqual(r.excludedFiles.sort(), [
      'bun.lockb', 'dist/bundle.js', 'package-lock.json', 'packages/web/build/index.js',
      'pnpm-lock.yaml', 'public/site.min.css', 'public/vendor.min.js', 'src/app.js.map', 'yarn.lock',
    ]);
    assert.equal(r.truncated, false);
    assert.equal(r.finalBytes, Buffer.byteLength(r.text));
    assert.equal(r.originalBytes, Buffer.byteLength(diff));
  });

  test('does not strip look-alike source paths (distribution.js, rebuild/)', () => {
    const diff = section('src/distribution.js') + section('src/rebuild/x.js') + section('src/lockable.js');
    const r = sanitizeAndTruncateDiff(diff);
    assert.deepEqual(r.excludedFiles, []);
    assert.equal(r.text, diff);
  });

  test('a rename out of build/ into src/ is not hidden', () => {
    const diff = 'diff --git a/build/x.js b/src/x.js\nsimilarity index 90%\nrename from build/x.js\nrename to src/x.js\n';
    const r = sanitizeAndTruncateDiff(diff);
    assert.deepEqual(r.excludedFiles, []);
    assert.match(r.text, /rename to src\/x\.js/);
  });

  test('deleted lockfile (+++ /dev/null) is still excluded', () => {
    const diff = 'diff --git a/yarn.lock b/yarn.lock\ndeleted file mode 100644\n--- a/yarn.lock\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    assert.deepEqual(sanitizeAndTruncateDiff(diff).excludedFiles, ['yarn.lock']);
  });

  test('caps at 60 KB with truncation notice on a UTF-8 boundary', () => {
    const big = section('src/i18n.js', `+${'日本語テキスト🎉'.repeat(5000)}\n`);
    assert.ok(Buffer.byteLength(big) > 61440);
    const r = sanitizeAndTruncateDiff(big);
    assert.equal(r.truncated, true);
    assert.ok(r.finalBytes <= 61440, `finalBytes ${r.finalBytes}`);
    assert.ok(r.text.endsWith('\n...[TRUNCATED_TO_60KB]'));
    assert.ok(!r.text.includes('�'), 'no replacement chars from split multibyte sequences');
    assert.equal(Buffer.from(r.text, 'utf8').toString('utf8'), r.text, 'round-trips as valid UTF-8');
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.text), 'no lone high surrogate');
  });

  test('custom maxBytes and exact-boundary input is not truncated', () => {
    const text = 'a'.repeat(100);
    assert.equal(sanitizeAndTruncateDiff(text, { maxBytes: 100 }).truncated, false);
    const r = sanitizeAndTruncateDiff(text, { maxBytes: 50 });
    assert.equal(r.truncated, true);
    assert.ok(r.finalBytes <= 50);
  });

  test('truncateUtf8 never splits a 4-byte emoji', () => {
    const s = 'ab🎉';
    assert.equal(truncateUtf8(s, 3), 'ab');
    assert.equal(truncateUtf8(s, 5), 'ab');
    assert.equal(truncateUtf8(s, 6), 'ab🎉');
  });

  test('handles null / empty input', () => {
    const r = sanitizeAndTruncateDiff(null);
    assert.deepEqual(r, { text: '', truncated: false, excludedFiles: [], originalBytes: 0, finalBytes: 0 });
  });
});

describe('extractOutputText', () => {
  test('prefers top-level output_text', () => {
    assert.equal(extractOutputText({ output_text: '{"a":1}', output: [] }), '{"a":1}');
  });

  test('falls back to output[].content[] output_text parts (skipping reasoning items)', () => {
    const data = {
      output_text: '   ',
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: '{"a":' }, { type: 'output_text', text: '1}' }] },
      ],
    };
    assert.equal(extractOutputText(data), '{"a":1}');
  });

  test('throws OpenAIRefusalError on refusal content', () => {
    const data = { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help' }] }] };
    assert.throws(() => extractOutputText(data), (err) => err instanceof OpenAIRefusalError && /I cannot help/.test(err.message));
  });

  test('throws descriptive error when no text exists', () => {
    assert.throws(() => extractOutputText({ output: [] }), /no output_text/);
    assert.throws(() => extractOutputText(null), /no output_text/);
    assert.throws(
      () => extractOutputText({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }),
      /incomplete.*max_output_tokens/,
    );
  });
});

describe('max_output_tokens and response status (REQ-019)', () => {
  test('defaults to 16384, can be overridden, disabled with null, and extraBody wins', async () => {
    assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 16384);
    let m = mockFetch([jsonResponse(200, okData())]);
    await callResponsesApi(baseOpts(m.impl));
    assert.equal(m.calls[0].body.max_output_tokens, 16384);
    m = mockFetch([jsonResponse(200, okData())]);
    await callResponsesApi(baseOpts(m.impl, { maxOutputTokens: 500 }));
    assert.equal(m.calls[0].body.max_output_tokens, 500);
    m = mockFetch([jsonResponse(200, okData())]);
    await callResponsesApi(baseOpts(m.impl, { maxOutputTokens: null }));
    assert.equal('max_output_tokens' in m.calls[0].body, false);
    m = mockFetch([jsonResponse(200, okData())]);
    await callResponsesApi(baseOpts(m.impl, { extraBody: { max_output_tokens: 7 } }));
    assert.equal(m.calls[0].body.max_output_tokens, 7);
  });

  test('rejects invalid maxOutputTokens', async () => {
    const { impl } = mockFetch([]);
    for (const bad of [0, -1, 1.5, '10', NaN]) {
      await assert.rejects(callResponsesApi(baseOpts(impl, { maxOutputTokens: bad })), /maxOutputTokens/);
    }
  });

  test('status "incomplete" throws OpenAIApiError with usage attached; completed and omitted status succeed', async () => {
    const { impl } = mockFetch([jsonResponse(200, okData({}, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: '{"ok":' }))]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), (err) => {
      assert.ok(err instanceof OpenAIApiError);
      assert.equal(err.retryable, false);
      assert.match(err.message, /status is "incomplete" \(reason: max_output_tokens\)/);
      assert.equal(err.usage.output_tokens, 50);
      assert.equal(err.model, 'gpt-6.2-sol');
      return true;
    });
    const done = mockFetch([jsonResponse(200, okData({ ok: true }, { status: 'completed' }))]);
    assert.deepEqual((await callResponsesApi(baseOpts(done.impl))).parsed, { ok: true });
    const none = mockFetch([jsonResponse(200, okData())]);
    assert.deepEqual((await callResponsesApi(baseOpts(none.impl))).parsed, { ok: true });
  });

  test('refusal in a non-completed response still throws OpenAIRefusalError', async () => {
    const data = { status: 'incomplete', usage: okData().usage, output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] };
    const { impl } = mockFetch([jsonResponse(200, data)]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), (err) => err instanceof OpenAIRefusalError && err.usage?.output_tokens === 50);
  });
});

describe('extractUsage', () => {
  test('reads input_tokens_details.cached_tokens', () => {
    assert.deepEqual(extractUsage(okData()), { input_tokens: 1000, cached_tokens: 400, output_tokens: 50, total_tokens: 1050 });
  });
  test('falls back to usage.cached_tokens and defaults to 0', () => {
    assert.deepEqual(extractUsage({ usage: { input_tokens: 10, cached_tokens: 3, output_tokens: 2 } }), { input_tokens: 10, cached_tokens: 3, output_tokens: 2, total_tokens: 12 });
    assert.deepEqual(extractUsage({}), { input_tokens: 0, cached_tokens: 0, output_tokens: 0, total_tokens: 0 });
  });
});

describe('callResponsesApi billed-usage preservation & total deadline (REQ-016)', () => {
  const USAGE = { input_tokens: 1000, cached_tokens: 400, output_tokens: 50, total_tokens: 1050 };

  test('refusal errors carry usage and model', async () => {
    const refusal = {
      id: 'resp_r', model: 'gpt-6.2-sol-2026-11-01', usage: okData().usage,
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'nope' }] }],
    };
    const { impl } = mockFetch([jsonResponse(200, refusal)]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), (err) => {
      assert.ok(err instanceof OpenAIRefusalError);
      assert.deepEqual(err.usage, USAGE);
      assert.equal(err.model, 'gpt-6.2-sol-2026-11-01');
      return true;
    });
  });

  test('empty output and invalid JSON output carry usage (model falls back to the request model)', async () => {
    const { impl } = mockFetch([jsonResponse(200, { usage: okData().usage, output: [] })]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), (err) => err.usage?.output_tokens === 50 && err.model === 'gpt-6.2-sol');
    const { impl: bad } = mockFetch([jsonResponse(200, okData({}, { output_text: '{not json' }))]);
    await assert.rejects(callResponsesApi(baseOpts(bad)), (err) => {
      assert.ok(err instanceof OpenAIApiError);
      assert.match(err.message, /not valid JSON/);
      assert.deepEqual(err.usage, USAGE);
      return true;
    });
  });

  test('HTTP / network failures carry no usage', async () => {
    const { impl } = mockFetch([jsonResponse(400, { error: 'bad' })]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), (err) => err.usage === undefined && usageRecordFromError(err) === null);
  });

  test('usageRecordFromError builds the cost-tracker record', () => {
    const err = Object.assign(new Error('x'), { usage: USAGE, model: 'gpt-6.2-astra' });
    assert.deepEqual(usageRecordFromError(err, 'gpt-6.2-sol'), { model: 'gpt-6.2-astra', ...USAGE });
    assert.deepEqual(usageRecordFromError(Object.assign(new Error('y'), { usage: USAGE }), 'gpt-6.2-sol'), { model: 'gpt-6.2-sol', ...USAGE });
    assert.equal(usageRecordFromError(null), null);
    assert.equal(usageRecordFromError(new Error('z')), null);
  });

  test('defaults: 180 s per attempt / 300 s total for standard; 480 s / 720 s for astra or xhigh', async () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_TOTAL_TIMEOUT_MS, 300_000);
    assert.equal(DEEP_TIMEOUT_MS, 480_000);
    assert.equal(DEEP_TOTAL_TIMEOUT_MS, 720_000);
    assert.deepEqual(resolveDefaultTimeouts({ model: 'gpt-6.2-sol', reasoningEffort: 'high' }), { timeoutMs: 180_000, totalTimeoutMs: 300_000 });
    assert.deepEqual(resolveDefaultTimeouts({ model: 'gpt-6.2-astra', reasoningEffort: 'high' }), { timeoutMs: 480_000, totalTimeoutMs: 720_000 });
    assert.deepEqual(resolveDefaultTimeouts({ model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }), { timeoutMs: 480_000, totalTimeoutMs: 720_000 });
    // Verify actual per-attempt timeout passed into AbortSignal.timeout is 180s for sol/high and 480s for astra/xhigh.
    const seenSignals = [];
    const timeoutSignalImpl = (ms) => { seenSignals.push(ms); return AbortSignal.timeout(ms); };
    await callResponsesApi(baseOpts(mockFetch([jsonResponse(200, okData())]).impl, { model: 'gpt-6.2-sol', reasoningEffort: 'high', timeoutSignalImpl }));
    await callResponsesApi(baseOpts(mockFetch([jsonResponse(200, okData())]).impl, { model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', timeoutSignalImpl }));
    assert.deepEqual(seenSignals, [180_000, 480_000]);
  });

  test('retries stop at totalTimeoutMs and backoff sleeps are capped by the remaining budget', async () => {
    let clock = 0;
    const sleeps = [];
    const { impl, calls } = mockFetch([jsonResponse(500, 'e1'), jsonResponse(500, 'e2'), jsonResponse(500, 'e3'), jsonResponse(200, okData())]);
    await assert.rejects(
      callResponsesApi(baseOpts(impl, {
        now: () => clock,
        sleepImpl: async (ms) => { sleeps.push(ms); clock += ms; },
        baseDelayMs: 1000,
        maxRetries: 3,
        totalTimeoutMs: 2500,
      })),
      (err) => {
        assert.ok(err instanceof OpenAIApiError);
        assert.match(err.message, /total deadline of 2500 ms/);
        assert.match(err.message, /HTTP 500/);
        return true;
      },
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [1000, 1500]);
  });

  test('a slow attempt that exhausts the budget is not retried', async () => {
    let clock = 0;
    const { impl, calls } = mockFetch([() => { clock += 5000; throw new Error('aborted'); }, jsonResponse(200, okData())]);
    await assert.rejects(
      callResponsesApi(baseOpts(impl, { now: () => clock, totalTimeoutMs: 5000, timeoutMs: 10_000 })),
      /total deadline/,
    );
    assert.equal(calls.length, 1);
    assert.ok(calls[0].init.signal instanceof AbortSignal);
  });

  test('rejects non-positive timeouts', async () => {
    const { impl } = mockFetch([]);
    await assert.rejects(callResponsesApi(baseOpts(impl, { totalTimeoutMs: 0 })), /totalTimeoutMs/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { timeoutMs: -1 })), /timeoutMs/);
  });
});

describe('Layer 1 runner records billed usage on refusal (REQ-016)', () => {
  test('writes { model, ...usage } to --openai-usage-out before rethrowing', async () => {
    const writes = new Map();
    const refusalErr = Object.assign(new OpenAIRefusalError('nope'), {
      usage: { input_tokens: 900, cached_tokens: 0, output_tokens: 12, total_tokens: 912 },
      model: 'gpt-6.2-sol',
    });
    await assert.rejects(
      runLayer1Audit({
        tier: 'S',
        diffText: 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n+x\n',
        claudeRaw: '',
        claudeMd: '',
        openaiUsageOut: '/tmp/ai-work/openai-usage.json',
        env: { OPENAI_API_KEY: 'k' },
        readFileImpl: async (p) => (String(p).endsWith('.json') ? '{"type":"object"}' : 'prompt'),
        writeFileImpl: async (p, data) => { writes.set(String(p), data); },
        mkdirImpl: async () => {},
        callResponsesApiImpl: async () => { throw refusalErr; },
        logger: { log() {}, warn() {}, error() {} },
      }),
      OpenAIRefusalError,
    );
    const [written] = [...writes.values()];
    assert.deepEqual(JSON.parse(written), { model: 'gpt-6.2-sol', input_tokens: 900, cached_tokens: 0, output_tokens: 12, total_tokens: 912 });
  });
});

describe('callResponsesApi', () => {
  test('sends the Responses API contract and returns parsed output', async () => {
    const { impl, calls } = mockFetch([jsonResponse(200, okData({ ok: true }))]);
    const r = await callResponsesApi(baseOpts(impl, { extraBody: { store: false } }));
    assert.deepEqual(r.parsed, { ok: true });
    assert.equal(r.rawText, '{"ok":true}');
    assert.equal(r.model, 'gpt-6.2-sol');
    assert.equal(r.responseId, 'resp_123');
    assert.deepEqual(r.usage, { input_tokens: 1000, cached_tokens: 400, output_tokens: 50, total_tokens: 1050 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, DEFAULT_ENDPOINT);
    assert.equal(DEFAULT_ENDPOINT, 'https://api.openai.com/v1/responses');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
    const body = calls[0].body;
    assert.equal(body.model, 'gpt-6.2-sol');
    assert.deepEqual(body.reasoning, { effort: 'high' });
    assert.equal(body.instructions, 'You are an auditor.');
    assert.equal(body.input, 'diff here');
    assert.equal(body.store, false);
    assert.deepEqual(body.text, { format: { type: 'json_schema', name: 'layer1_audit', strict: true, schema: SCHEMA } });
    assert.ok(!('temperature' in body) && !('top_p' in body));
  });

  test('parses output[] fallback when output_text is absent', async () => {
    const data = { id: 'r', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":false}' }] }] };
    const { impl } = mockFetch([jsonResponse(200, data)]);
    const r = await callResponsesApi(baseOpts(impl, { model: 'gpt-6.2-astra', reasoningEffort: 'xhigh' }));
    assert.deepEqual(r.parsed, { ok: false });
    assert.equal(r.model, 'gpt-6.2-astra');
  });

  test('rejects temperature / top_p in options or extraBody without calling fetch', async () => {
    const { impl, calls } = mockFetch([]);
    await assert.rejects(callResponsesApi(baseOpts(impl, { temperature: 0.2 })), /temperature/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { top_p: 1 })), /top_p/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { extraBody: { temperature: 0 } })), /temperature/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { extraBody: { top_p: 0.9 } })), /top_p/);
    assert.equal(calls.length, 0);
  });

  test('validates model, reasoningEffort, schema and api key', async () => {
    const { impl, calls } = mockFetch([]);
    await assert.rejects(callResponsesApi(baseOpts(impl, { model: 'gpt-4o' })), /model must be one of/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { reasoningEffort: 'low' })), /reasoningEffort/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { schema: null })), /schema/);
    await assert.rejects(callResponsesApi(baseOpts(impl, { apiKey: '', env: {} })), /OPENAI_API_KEY/);
    assert.equal(calls.length, 0);
  });

  test('retries 429 honoring Retry-After, then succeeds', async () => {
    const sleeps = [];
    const { impl, calls } = mockFetch([
      jsonResponse(429, { error: 'rate' }, { 'retry-after': '7' }),
      jsonResponse(200, okData()),
    ]);
    const r = await callResponsesApi(baseOpts(impl, { sleepImpl: async (ms) => sleeps.push(ms) }));
    assert.deepEqual(r.parsed, { ok: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [7000]);
  });

  test('retries 5xx and network errors with exponential backoff', async () => {
    const sleeps = [];
    const { impl, calls } = mockFetch([
      jsonResponse(500, 'oops'),
      new TypeError('fetch failed'),
      jsonResponse(503, 'unavailable'),
      jsonResponse(200, okData()),
    ]);
    const r = await callResponsesApi(baseOpts(impl, { sleepImpl: async (ms) => sleeps.push(ms), baseDelayMs: 100 }));
    assert.deepEqual(r.parsed, { ok: true });
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [100, 200, 400]);
  });

  test('gives up after maxRetries and surfaces last error', async () => {
    const { impl, calls } = mockFetch([jsonResponse(502, 'a'), jsonResponse(502, 'b'), jsonResponse(502, 'c')]);
    await assert.rejects(
      callResponsesApi(baseOpts(impl, { maxRetries: 2 })),
      (err) => err instanceof OpenAIApiError && err.status === 502 && err.retryable === true,
    );
    assert.equal(calls.length, 3);
  });

  for (const status of [400, 401, 403]) {
    test(`does not retry HTTP ${status}`, async () => {
      const sleeps = [];
      const { impl, calls } = mockFetch([jsonResponse(status, { error: { code: 'PERMISSION_DENIED' } }), jsonResponse(200, okData())]);
      await assert.rejects(
        callResponsesApi(baseOpts(impl, { sleepImpl: async (ms) => sleeps.push(ms) })),
        (err) => err instanceof OpenAIApiError && err.status === status && err.retryable === false,
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(sleeps, []);
    });
  }

  test('refusal is surfaced and not retried', async () => {
    const data = { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] };
    const { impl, calls } = mockFetch([jsonResponse(200, data)]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), OpenAIRefusalError);
    assert.equal(calls.length, 1);
  });

  test('invalid JSON output_text throws a descriptive error', async () => {
    const { impl } = mockFetch([jsonResponse(200, { output_text: 'not json' })]);
    await assert.rejects(callResponsesApi(baseOpts(impl)), /not valid JSON/);
  });

  test('reads API key from injected env', async () => {
    const { impl, calls } = mockFetch([jsonResponse(200, okData())]);
    await callResponsesApi(baseOpts(impl, { apiKey: undefined, env: { OPENAI_API_KEY: 'env-key' } }));
    assert.equal(calls[0].init.headers.Authorization, 'Bearer env-key');
  });
});

test('parseRetryAfter handles seconds, HTTP dates and garbage', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  assert.equal(parseRetryAfter('1.5'), 1500);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', now), 10000);
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(parseRetryAfter(null), null);
});

describe('REQ-039: budgetAndPrioritizeDiff risk-ordered water-filling budgeter', () => {
  test('prevents a 70 KB tests/parity.json fixture and 50 KB source file from starving tail source & packaging files', () => {
    const diff = [
      section('clients/windows/src/notifier.rs', `+${'let state = check();\n'.repeat(3200)}`),
      section('clients/windows/tests/parity.json', `+${'  {"case": "fixture-row-padding-data"},\n'.repeat(2000)}`),
      section('packages/scriptable/Headroom.js', '+export function selectAlerts(v) { return v; }\n'),
      section('scripts/package-desktop-windows.ps1', '+Write-FileHash -Path "standalone.exe"\n'),
      section('release-signing.pub.pem', '+-----BEGIN PUBLIC KEY-----\n'),
    ].join('');
    assert.ok(Buffer.byteLength(diff, 'utf8') > 120_000);

    const r = budgetAndPrioritizeDiff(diff);
    assert.equal(r.truncated, true);
    assert.ok(r.finalBytes <= 61440, `finalBytes=${r.finalBytes}`);
    assert.ok(r.includedFiles.includes('release-signing.pub.pem'));
    assert.ok(r.includedFiles.includes('packages/scriptable/Headroom.js'));
    assert.ok(r.includedFiles.includes('scripts/package-desktop-windows.ps1'));
    assert.ok(r.truncatedFiles.includes('clients/windows/tests/parity.json'));
    assert.ok(r.truncatedFiles.includes('clients/windows/src/notifier.rs'));
    assert.deepEqual(r.omittedFiles, []);
    assert.match(r.text, /selectAlerts/);
    assert.match(r.text, /Write-FileHash/);
    assert.ok(r.text.endsWith('\n...[TRUNCATED_TO_60KB]'));
  });

  test('REQ-040: tiered water-fill prioritizes P0 security code over P3 tests and supports parent-dir & brace globs', () => {
    // 48 KB critical security file + 48 KB unit test > 60 KB total: P0 security file must be included 100% in full!
    const secBody = `+${'verify_signature(payload);\n'.repeat(1800)}`; // ~48.6 KB
    const testBody = `+${'assert_eq!(1, 1);\n'.repeat(2700)}`; // ~48.6 KB
    const diff = section('src/custom-sec/handler.ts', secBody) + section('tests/handler.test.ts', testBody);
    const r = budgetAndPrioritizeDiff(diff, { criticalGlobs: ['src/{custom-sec,billing}/'] });
    assert.equal(r.truncated, true);
    assert.ok(r.finalBytes <= 61440);
    assert.ok(r.includedFiles.includes('src/custom-sec/handler.ts'), 'P0 security file must be included in full before P3 test');
    assert.ok(r.truncatedFiles.includes('tests/handler.test.ts'));
    assert.deepEqual(r.truncatedSourceFiles, []);
    assert.deepEqual(r.omittedSourceFiles, []);
  });
});
