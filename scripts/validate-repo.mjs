#!/usr/bin/env node
// Zero-dependency static validator for the repo-autopilot repository.
// Usage: node scripts/validate-repo.mjs [rootDir]
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REQUIRED_TIERS = ['S', 'A', 'B'];
export const REQUIRED_LAYERS = ['layer1', 'layer2', 'layer3', 'layer4', 'layer5'];
export const VALID_REASONING_EFFORTS = ['medium', 'high', 'xhigh'];
export const REQUIRED_OPENAI_MODELS = ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'];
export const REQUIRED_ANTHROPIC_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
export const DEFAULT_PRICING_STALE_DAYS = 180;
export const FORK_GUARD = 'github.event.pull_request.head.repo.full_name == github.repository';
const FORBIDDEN_SAMPLING_KEYS = ['temperature', 'top_p'];
const DEP_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies'];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Strict JSON Schema (OpenAI Structured Outputs `strict: true`) checks
// ---------------------------------------------------------------------------

function isObjectSchema(node) {
  if (!isPlainObject(node)) return false;
  if (node.type === 'object') return true;
  if (Array.isArray(node.type) && node.type.includes('object')) return true;
  return isPlainObject(node.properties);
}

/**
 * Recursively verify that every object schema has `additionalProperties: false`
 * and a `required` array listing exactly the keys of `properties`.
 * @returns {string[]} error messages (empty when compliant)
 */
export function validateStrictJsonSchema(schema, label = 'schema') {
  const errors = [];
  const walk = (node, ptr) => {
    if (!isPlainObject(node)) return;
    if ('properties' in node && !isPlainObject(node.properties)) {
      errors.push(`${label}: ${ptr} "properties" must be a JSON object`);
    }
    if (isObjectSchema(node)) {
      if (node.additionalProperties !== false) {
        errors.push(`${label}: ${ptr} object schema must set "additionalProperties": false`);
      }
      const props = isPlainObject(node.properties) ? Object.keys(node.properties) : [];
      if (!Array.isArray(node.required)) {
        errors.push(`${label}: ${ptr} object schema must define a "required" array`);
      } else {
        const seen = new Set();
        for (const key of node.required) {
          if (seen.has(key)) errors.push(`${label}: ${ptr} "required" lists duplicate property "${key}"`);
          seen.add(key);
        }
        for (const key of props) {
          if (!node.required.includes(key)) errors.push(`${label}: ${ptr} property "${key}" missing from "required"`);
        }
        for (const key of node.required) {
          if (!props.includes(key)) errors.push(`${label}: ${ptr} "required" lists nonexistent property "${key}"`);
        }
      }
    }
    if (isPlainObject(node.properties)) {
      for (const [k, v] of Object.entries(node.properties)) walk(v, `${ptr}/properties/${k}`);
    }
    if (Array.isArray(node.items)) node.items.forEach((v, i) => walk(v, `${ptr}/items/${i}`));
    else walk(node.items, `${ptr}/items`);
    if (Array.isArray(node.prefixItems)) node.prefixItems.forEach((v, i) => walk(v, `${ptr}/prefixItems/${i}`));
    for (const kw of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[kw])) node[kw].forEach((v, i) => walk(v, `${ptr}/${kw}/${i}`));
    }
    for (const kw of ['$defs', 'definitions']) {
      if (isPlainObject(node[kw])) for (const [k, v] of Object.entries(node[kw])) walk(v, `${ptr}/${kw}/${k}`);
    }
    walk(node.not, `${ptr}/not`);
  };
  if (!isPlainObject(schema)) return [`${label}: schema root must be a JSON object`];
  walk(schema, '#');
  return errors;
}

// ---------------------------------------------------------------------------
// GitHub Actions workflow static checks (minimal indentation-aware YAML reader)
// ---------------------------------------------------------------------------

const FORK_GUARD_RE = /github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository(?![\w.])/;
const PR_EVENT_RE = /^pull_request(?:_review|_review_comment)?$/;
const ENGINE_DEST = '/tmp/repo-autopilot';
const ENGINE_DEST_RE = /\/tmp\/repo-autopilot(?![\w.-])/;
const WS_ENGINE_RE = /(\$\{?GITHUB_WORKSPACE\}?|\$\{\{\s*github\.workspace\s*\}\})\/[^\s'"]*repo-autopilot/;
const BLOCK_SCALAR_RE = /^[|>][-+0-9]*$/;
// `git clone` options that consume the following token as their argument.
const CLONE_OPTS_WITH_ARG = new Set([
  '-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--filter', '--reference',
  '--reference-if-able', '--separate-git-dir', '-j', '--jobs', '-u', '--upload-pack', '--template',
  '--shallow-since', '--shallow-exclude', '--server-option', '--bundle-uri',
]);

/**
 * Remove a YAML inline comment: `#` outside single/double quotes that starts the
 * line or follows whitespace. `foo#bar` and `"a # b"` are preserved.
 */
export function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === '"') {
      if (c === '\\') i++;
      else if (c === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (c === "'" && line[i + 1] === "'") i++; // `''` escape
      else if (c === "'") quote = null;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '');
    if ((c === '"' || c === "'") && (i === 0 || /[\s[{,:-]/.test(line[i - 1]))) quote = c;
  }
  return line.replace(/\s+$/, '');
}

function unquote(s) {
  const t = String(s ?? '').trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) return t.slice(1, -1);
  return t;
}

function parseKey(text) {
  const m = text.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s"'[{#,][^:]*?))\s*:(?:\s+(.*))?$/);
  if (!m) return null;
  return { key: (m[1] ?? m[2] ?? m[3]).trim(), value: (m[4] ?? '').trim() };
}

/** Split the inside of a YAML flow collection on top-level commas. */
function splitFlow(inner) {
  const out = [];
  let depth = 0, quote = null, cur = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) {
      if (c === '\\' && quote === '"') { cur += c + (inner[++i] ?? ''); continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const isFlowSeq = (v) => /^\[.*\]$/s.test(v);
const isFlowMap = (v) => /^\{.*\}$/s.test(v);

function flowMap(v) {
  const map = new Map();
  for (const part of splitFlow(v.slice(1, -1))) {
    const kv = parseKey(part);
    if (kv) map.set(kv.key, kv.value);
    else if (part) map.set(unquote(part), '');
  }
  return map;
}

/**
 * Parse YAML text into an indentation tree of nodes:
 * { indent, item, key, value, text, line, children, block }.
 * Block scalar (`|`, `>`) content is kept raw in `block`; comments are stripped.
 */
export function parseYamlTree(content) {
  const raw = String(content).replace(/\r\n?/g, '\n').split('\n');
  const root = { indent: -1, item: false, key: null, value: '', text: '', line: 0, children: [], block: null };
  const stack = [root];
  let block = null;
  raw.forEach((rawLine, i) => {
    const line = stripYamlComment(rawLine.replace(/\t/g, '  '));
    if (!line.trim()) {
      if (block) block.node.block.push('');
      return;
    }
    const indent = line.match(/^ */)[0].length;
    if (block) {
      if (indent > block.indent) {
        block.contentIndent ??= indent;
        block.node.block.push(line.slice(Math.min(indent, block.contentIndent)));
        return;
      }
      block = null;
    }
    let text = line.slice(indent);
    const item = /^-(\s|$)/.test(text);
    if (item) text = text.slice(1).trim();
    const kv = parseKey(text);
    const node = { indent, item, key: kv?.key ?? null, value: kv ? kv.value : text, text, line: i + 1, children: [], block: null };
    // Pop to the parent; a compact sequence (`key:\n- x` at the same indent) nests under `key`.
    while (stack.length > 1) {
      const top = stack.at(-1);
      if (top.indent < indent) break;
      if (top.indent === indent && item && !top.item && top.key !== null && top.value === '') break;
      stack.pop();
    }
    stack.at(-1).children.push(node);
    stack.push(node);
    if (kv && BLOCK_SCALAR_RE.test(kv.value)) {
      node.block = [];
      node.blockStyle = kv.value[0];
      block = { indent, node, contentIndent: undefined };
    }
  });
  return root;
}

/** Direct non-item children with keys, first occurrence wins. */
function childMap(node) {
  const map = new Map();
  for (const c of node?.children ?? []) if (!c.item && c.key !== null && !map.has(c.key)) map.set(c.key, c);
  return map;
}

/** Mapping view of a sequence item (`- key: v` plus its sibling keys). */
function itemMap(node) {
  const map = childMap(node);
  if (node.key !== null && !map.has(node.key)) map.set(node.key, node);
  return map;
}

/** Scalar value of a key node including block scalars and folded continuation lines. */
function scalarText(node, sep = ' ') {
  if (!node) return '';
  const parts = [];
  if (node.block) parts.push(...node.block);
  else if (node.value) parts.push(node.value);
  for (const c of node.children) if (!c.item && c.key === null) parts.push(c.text);
  return parts.join(node.block ? '\n' : sep).trim();
}

/**
 * Shell text of a `run:` value as the runner receives it: literal (`|`) blocks keep
 * newlines; folded (`>`) blocks join consecutive non-blank, non-more-indented lines with
 * spaces; multiline plain scalars fold with spaces.
 */
function runScriptText(node) {
  if (!node.block) return scalarText(node, ' ');
  if (node.blockStyle !== '>') return scalarText(node, '\n');
  let out = '';
  let prevFoldable = false;
  for (const line of node.block) {
    if (line === '') { out += '\n'; prevFoldable = false; continue; }
    const moreIndented = /^\s/.test(line);
    if (out && !out.endsWith('\n')) out += prevFoldable && !moreIndented ? ' ' : '\n';
    out += line;
    prevFoldable = !moreIndented;
  }
  return out.trim();
}

function subtreeText(node) {
  if (!node) return '';
  const parts = [node.value, ...(node.block ?? [])];
  for (const c of node.children) parts.push(c.text, subtreeText(c));
  return parts.join('\n');
}

function descendantTexts(node) {
  const out = [];
  for (const c of node.children) out.push(c.item ? `- ${c.text}` : c.text, ...descendantTexts(c));
  return out;
}

function walkNodes(node, fn) {
  for (const c of node.children) {
    fn(c);
    walkNodes(c, fn);
  }
}

/** Event names listed under the top-level `on:` key (scalar, flow/block sequence, or mapping). */
export function getTriggers(contentOrTree) {
  const tree = typeof contentOrTree === 'string' ? parseYamlTree(contentOrTree) : contentOrTree;
  const on = childMap(tree).get('on');
  if (!on) return [];
  let v = on.value;
  // Multiline flow collection (`on: [push,\n  pull_request]`): re-join continuation lines.
  if (/^[[{]/.test(v) && !isFlowSeq(v) && !isFlowMap(v)) v = [v, ...descendantTexts(on)].join(' ');
  if (v && !BLOCK_SCALAR_RE.test(v)) {
    if (isFlowSeq(v)) return splitFlow(v.slice(1, -1)).map(unquote).filter(Boolean);
    if (isFlowMap(v)) return [...flowMap(v).keys()];
    return [unquote(v)];
  }
  const out = [];
  for (const c of on.children) {
    if (c.item) out.push(c.key ?? unquote(c.text));
    else if (c.key !== null) out.push(c.key);
  }
  return out.filter(Boolean);
}

export function isPrTriggered(content, filename = '') {
  if (path.basename(filename) === 'layer1-pr-review.yml') return true;
  return getTriggers(content).some((t) => PR_EVENT_RE.test(t));
}

/**
 * A job is PR-unreachable only when its `if:` is a pure conjunction pinning
 * `github.event_name` to non-PR events (e.g. `github.event_name == 'issues'`).
 */
function isPrReachable(cond) {
  if (!cond || /\|\||!/.test(cond)) return true;
  const pinned = [...cond.matchAll(/github\.event_name\s*==\s*['"]([\w-]+)['"]/g)].map((m) => m[1]);
  return pinned.length === 0 || pinned.some((e) => PR_EVENT_RE.test(e) || e === 'pull_request_target');
}

/** Split an Actions expression on a top-level binary operator (outside quotes / parentheses). */
function splitTopLevel(expr, op) {
  const out = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) {
      if (c === quote) {
        if (expr[i + 1] === quote) i++; // `''` escape
        else quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (depth === 0 && expr.startsWith(op, i)) {
      out.push(expr.slice(start, i));
      start = i + op.length;
      i += op.length - 1;
    }
  }
  out.push(expr.slice(start));
  return out.map((s) => s.trim());
}

/** Strip `${{ }}` and redundant parentheses that wrap the whole expression. */
function stripExprWrapper(expr) {
  let e = expr.trim();
  const wrapped = e.match(/^\$\{\{([\s\S]*)\}\}$/);
  if (wrapped) e = wrapped[1].trim();
  while (e.startsWith('(') && e.endsWith(')')) {
    let depth = 0, closesAtEnd = true, quote = null;
    for (let i = 0; i < e.length; i++) {
      const c = e[i];
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0 && i < e.length - 1) { closesAtEnd = false; break; }
    }
    if (!closesAtEnd) break;
    e = e.slice(1, -1).trim();
  }
  return e;
}

/**
 * True when an atomic comparison proves the event is not a PR event of this workflow:
 * `github.event_name == '<non-PR event>'`, or `github.event_name != '<X>'` when X is the
 * workflow's only PR trigger.
 */
function excludesPrEvents(atom, prTriggers) {
  const eq = atom.match(/^github\.event_name\s*==\s*['"]([\w-]+)['"]$/) ?? atom.match(/^['"]([\w-]+)['"]\s*==\s*github\.event_name$/);
  if (eq) return !PR_EVENT_RE.test(eq[1]) && eq[1] !== 'pull_request_target';
  const ne = atom.match(/^github\.event_name\s*!=\s*['"]([\w-]+)['"]$/) ?? atom.match(/^['"]([\w-]+)['"]\s*!=\s*github\.event_name$/);
  if (ne) return prTriggers.length > 0 && prTriggers.every((t) => t === ne[1]);
  return false;
}

/**
 * The job-level `if:` guarantees that every PR-event evaluation path requires FORK_GUARD:
 * every top-level `||` branch must itself be guarded or strictly exclude PR events, and a
 * `&&` chain is guarded when any conjunct is. Negations and unknown atoms are unguarded.
 */
export function isForkGuarded(cond, prTriggers = ['pull_request']) {
  const e = stripExprWrapper(String(cond ?? ''));
  if (!e) return false;
  const disjuncts = splitTopLevel(e, '||');
  if (disjuncts.length > 1) return disjuncts.every((d) => isForkGuarded(d, prTriggers));
  const conjuncts = splitTopLevel(e, '&&');
  if (conjuncts.length > 1) return conjuncts.some((c) => isForkGuarded(c, prTriggers));
  const atom = e.replace(/\s+/g, ' ');
  if (new RegExp(`^${FORK_GUARD_RE.source}$`).test(atom)) return true;
  return excludesPrEvents(atom, prTriggers);
}

/** A `concurrency:` node must name a non-empty group (scalar form or mapping `group:`). */
function concurrencyHasGroup(node) {
  const v = node.value;
  if (isFlowMap(v)) return !!unquote(flowMap(v).get('group') ?? '');
  if (v && !BLOCK_SCALAR_RE.test(v)) return !!unquote(v);
  const g = childMap(node).get('group');
  return !!g && !!unquote(scalarText(g));
}

function concurrencyCancels(node) {
  if (!node) return false;
  const v = node.value;
  if (isFlowMap(v)) return unquote(flowMap(v).get('cancel-in-progress') ?? '') === 'true';
  const cip = childMap(node).get('cancel-in-progress');
  return !!cip && unquote(scalarText(cip)) === 'true';
}

function shellTokens(cmd) {
  const collapsed = cmd.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => `\${{${e.replace(/\s+/g, '')}}}`);
  return [...collapsed.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

// A token that names the repo-autopilot engine: its repo name, or an ENGINE_* / AUTOPILOT_* shell variable
// (the reusable workflows resolve the engine repo/ref from `job.workflow_repository` / `job.workflow_sha`).
const ENGINE_TOKEN_RE = /repo-autopilot|\$\{?(?:ENGINE|AUTOPILOT)_[A-Z0-9_]*\}?/;
// git global options that consume the following token.
const GIT_GLOBAL_OPTS_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const GIT_ENGINE_SUBCOMMANDS = new Set(['init', 'remote', 'fetch', 'pull', 'checkout', 'switch', 'reset']);

/** Split `git [global opts] <sub> args...` into `{ dirs, gitDir, sub, args }` (null when no subcommand). */
function parseGitCommand(tokens, gitIdx) {
  const dirs = [];
  let gitDir = null;
  let i = gitIdx + 1;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '-C') { dirs.push(tokens[++i] ?? ''); continue; }
    if (t === '--git-dir' || t === '--work-tree') { gitDir = tokens[++i] ?? ''; continue; }
    if (/^--(?:git-dir|work-tree)=/.test(t)) { gitDir = t.slice(t.indexOf('=') + 1); continue; }
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(t)) { i++; continue; }
    if (t.startsWith('-')) continue;
    break;
  }
  if (i >= tokens.length) return null;
  return { dirs, gitDir, sub: tokens[i], args: tokens.slice(i + 1) };
}

const isEngineDest = (dir) => String(dir ?? '').replace(/\/+$/, '') === ENGINE_DEST;

/**
 * Check every way a run script materializes repo-autopilot lands in exactly /tmp/repo-autopilot:
 *   - `git clone <engine-url> <dest>`
 *   - `git init <dir>` + `git -C <dir> remote add|fetch|checkout ...` (pinned-SHA fetch pattern)
 * Any `-C`/`--git-dir`/`init` directory that names repo-autopilot, and any init/remote/fetch/pull that
 * references the engine, must use /tmp/repo-autopilot (never $GITHUB_WORKSPACE or a look-alike path).
 */
function checkRunScript(script, where, errors) {
  const joined = script.replace(/\\\r?\n[ \t]*/g, ' ');
  const push = (msg) => { if (!errors.includes(msg)) errors.push(msg); };
  for (const cmd of joined.split(/\n|&&|\|\||;|\|/)) {
    const tokens = shellTokens(cmd);
    const gitIdx = tokens.findIndex((t) => t === 'git' || t.endsWith('/git'));
    if (gitIdx < 0) continue;
    const git = parseGitCommand(tokens, gitIdx);
    if (!git) continue;
    const dirs = [...git.dirs, ...(git.gitDir !== null ? [git.gitDir] : [])];
    if (git.sub === 'init') {
      const target = git.args.find((t) => !t.startsWith('-'));
      if (target !== undefined) dirs.push(target);
    }
    if (GIT_ENGINE_SUBCOMMANDS.has(git.sub)) {
      const touchesEngine = dirs.some((d) => /repo-autopilot/.test(d))
        || (git.sub !== 'checkout' && git.sub !== 'switch' && git.sub !== 'reset' && git.args.some((t) => ENGINE_TOKEN_RE.test(t)));
      if (touchesEngine) {
        const bad = dirs.length === 0 ? null : dirs.find((d) => !isEngineDest(d));
        if (dirs.length === 0 || bad !== undefined) {
          push(`${where}: repo-autopilot must be fetched only into ${ENGINE_DEST} (never $GITHUB_WORKSPACE); \`git ${git.sub}\` targets ${bad ? `"${bad}"` : 'the current directory'}`);
        }
      }
      continue;
    }
    if (git.sub !== 'clone') continue;
    const cloneIdx = tokens.indexOf('clone', gitIdx + 1);
    const positional = [];
    let endOfOpts = false;
    for (let i = cloneIdx + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!endOfOpts && t === '--') { endOfOpts = true; continue; }
      if (!endOfOpts && t.startsWith('-')) {
        if (CLONE_OPTS_WITH_ARG.has(t)) i++;
        continue;
      }
      positional.push(t);
    }
    if (!ENGINE_TOKEN_RE.test(positional[0] ?? '')) continue;
    const dest = (positional[1] ?? '').replace(/\/+$/, '');
    if (dest !== ENGINE_DEST || git.dirs.length) {
      push(`${where}: repo-autopilot must be cloned only into ${ENGINE_DEST} (never $GITHUB_WORKSPACE); got ${dest ? `"${dest}"` : 'no destination'}`);
    }
  }
}

/**
 * @returns {string[]} error messages (empty when compliant)
 */
export function validateWorkflowYaml(content, filename = 'workflow.yml') {
  const errors = [];
  const base = path.basename(filename);
  const tree = parseYamlTree(content);
  const lines = String(content).replace(/\r\n?/g, '\n').split('\n').map(stripYamlComment);
  const text = lines.join('\n');
  const top = childMap(tree);
  const triggers = getTriggers(tree);

  if (/pull_request_target/.test(text) || triggers.includes('pull_request_target')) {
    errors.push(`${base}: "pull_request_target" trigger is forbidden`);
  }

  const jobs = [...childMap(top.get('jobs')).entries()].map(([id, node]) => ({ id, node, props: childMap(node) }));
  if (jobs.length === 0) errors.push(`${base}: missing "jobs:" with at least one job`);

  // permissions: top-level or on every job; never write-all.
  const permNodes = [top.get('permissions'), ...jobs.map((j) => j.props.get('permissions'))].filter(Boolean);
  for (const p of permNodes) {
    if (/\bwrite-all\b/.test(subtreeText(p))) errors.push(`${base}:${p.line}: "permissions: write-all" is forbidden`);
  }
  if (!top.has('permissions')) {
    const missing = jobs.filter((j) => !j.props.has('permissions')).map((j) => j.id);
    if (missing.length || jobs.length === 0) {
      errors.push(`${base}: missing "permissions:" block (top-level or on every job; missing on: ${missing.join(', ') || 'workflow'})`);
    }
  }

  // timeout-minutes on every runner job (reusable-workflow callers cannot set it).
  for (const j of jobs) {
    if (!j.props.has('runs-on')) continue;
    const t = j.props.get('timeout-minutes');
    if (!t) errors.push(`${base}: job "${j.id}" missing "timeout-minutes:"`);
    else if (!/^[1-9]\d*$/.test(unquote(scalarText(t)))) errors.push(`${base}: job "${j.id}" "timeout-minutes:" must be a positive integer`);
  }

  // Reusable-workflow callers (`uses:` without `runs-on:`) cannot set timeout-minutes.
  for (const j of jobs) {
    if (j.props.has('uses') && !j.props.has('runs-on') && j.props.has('timeout-minutes')) {
      errors.push(`${base}: job "${j.id}" is a reusable-workflow caller ("uses:") and must not set "timeout-minutes:" (GitHub Actions rejects it)`);
    }
  }

  // Every concurrency block must name a non-empty group.
  for (const [owner, node] of [['workflow', top.get('concurrency')], ...jobs.map((j) => [`job "${j.id}"`, j.props.get('concurrency')])]) {
    if (node && !concurrencyHasGroup(node)) errors.push(`${base}:${node.line}: ${owner} "concurrency:" must define a non-empty "group:"`);
  }

  if (isPrTriggered(tree, base)) {
    const topCancels = concurrencyCancels(top.get('concurrency'));
    const prTriggers = triggers.filter((t) => PR_EVENT_RE.test(t));
    if (prTriggers.length === 0) prTriggers.push('pull_request'); // filename-forced PR workflows
    for (const j of jobs) {
      const cond = scalarText(j.props.get('if')).replace(/\s+/g, ' ');
      if (!isPrReachable(cond)) continue;
      if (!isForkGuarded(cond, prTriggers)) {
        errors.push(`${base}: PR-reachable job "${j.id}" missing fork guard "${FORK_GUARD}" in its job-level "if:"`);
      }
      if (!topCancels && !concurrencyCancels(j.props.get('concurrency'))) {
        errors.push(`${base}: PR-reachable job "${j.id}" not covered by a "concurrency:" block with "cancel-in-progress: true"`);
      }
    }
  }

  // Workspace isolation: repo-autopilot must live only in /tmp/repo-autopilot.
  walkNodes(tree, (node) => {
    if (node.key === 'run') {
      const where = `${base}:${node.line}`;
      checkRunScript(runScriptText(node), where, errors);
      // Defense in depth: also inspect the line-preserving view of the same script.
      if (node.block || node.children.length) {
        const extra = [];
        checkRunScript(scalarText(node, '\n'), where, extra);
        for (const e of extra) if (!errors.includes(e)) errors.push(e);
      }
    }
    if (!node.item) return;
    const step = itemMap(node);
    const uses = unquote(scalarText(step.get('uses')));
    if (!/^actions\/checkout(@|$)/.test(uses)) return;
    const withNode = step.get('with');
    const repo = withNode && isFlowMap(withNode.value)
      ? flowMap(withNode.value).get('repository')
      : scalarText(childMap(withNode).get('repository'));
    if (/(^|\/)repo-autopilot(\.git)?$/.test(unquote(repo ?? ''))) {
      errors.push(`${base}:${node.line}: actions/checkout of repo-autopilot places it in $GITHUB_WORKSPACE; git clone to ${ENGINE_DEST} instead`);
    }
  });
  lines.forEach((line, i) => {
    if (WS_ENGINE_RE.test(line)) errors.push(`${base}:${i + 1}: repo-autopilot must not be placed inside $GITHUB_WORKSPACE`);
  });
  const isReusableLayer = /^layer.*\.ya?ml$/.test(base) || base === 'monthly-cost-report.yml';
  if (isReusableLayer && /repo-autopilot/.test(text) && !ENGINE_DEST_RE.test(text)) {
    errors.push(`${base}: references repo-autopilot but never uses ${ENGINE_DEST}`);
  }

  // Secret leaks & forbidden sampling params.
  lines.forEach((line, i) => {
    if (/(sk-proj-|sk-ant-|ghp_)[A-Za-z0-9_-]{6,}/.test(line)) errors.push(`${base}:${i + 1}: possible leaked secret token`);
    if (/["']?\b(temperature|top_p)\b["']?\s*:/.test(line)) errors.push(`${base}:${i + 1}: "temperature"/"top_p" must never be sent to the OpenAI API`);
  });
  return errors;
}

// ---------------------------------------------------------------------------
// Config validators
// ---------------------------------------------------------------------------

function findForbiddenKeys(value, ptr, out) {
  if (Array.isArray(value)) value.forEach((v, i) => findForbiddenKeys(v, `${ptr}[${i}]`, out));
  else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SAMPLING_KEYS.includes(k)) out.push(`${ptr}.${k}`);
      findForbiddenKeys(v, `${ptr}.${k}`, out);
    }
  }
  return out;
}

/**
 * Lowest Node.js major version admitted by a semver range such as ">=22.0.0",
 * "^22 || >=24", or ">=22 <25". Returns null when no lower bound can be derived
 * (e.g. "*", "<24", "") so callers treat it as non-compliant.
 */
const SEMVER_COMPARATOR_RE = /^(>=|<=|>|<|\^|~|=)?v?(\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SEMVER_VERSION_RE = /^v?(\d+)(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function minNodeMajor(range) {
  if (typeof range !== 'string' || !range.trim()) return null;
  let min = Infinity;
  for (const alt of range.split('||')) {
    // Glue operators to their versions (`>= 22` -> `>=22`), then validate every token.
    const tokens = alt.trim().replace(/(>=|<=|>|<|\^|~|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    let lower = null;
    if (tokens.length === 3 && tokens[1] === '-') {
      // Hyphen range `A - B`.
      const a = tokens[0].match(SEMVER_VERSION_RE);
      if (!a || !SEMVER_VERSION_RE.test(tokens[2])) return null;
      lower = Number(a[1]);
    } else {
      for (const tok of tokens) {
        const m = tok.match(SEMVER_COMPARATOR_RE);
        if (!m) return null; // unrecognized garbage invalidates the whole range
        const op = m[1] ?? '';
        if (op === '<' || op === '<=' || !/^\d+$/.test(m[2])) continue; // upper bound / wildcard major
        lower = Math.max(lower ?? 0, Number(m[2]));
      }
    }
    if (lower === null) return null; // an alternative without a lower bound admits any Node.js
    min = Math.min(min, lower);
  }
  return Number.isFinite(min) ? min : null;
}

export function validatePackageJson(pkg) {
  const errors = [];
  if (!isPlainObject(pkg)) return ['package.json: must be a JSON object'];
  if (pkg.type !== 'module') errors.push('package.json: "type" must be "module"');
  if (pkg.name !== 'repo-autopilot') errors.push('package.json: "name" must be "repo-autopilot"');
  const minMajor = minNodeMajor(pkg.engines?.node);
  if (minMajor === null || minMajor < 22) errors.push('package.json: "engines.node" must require Node.js >=22');
  for (const key of DEP_KEYS) {
    const v = pkg[key];
    if (v !== undefined && !(isPlainObject(v) && Object.keys(v).length === 0) && !(Array.isArray(v) && v.length === 0)) {
      errors.push(`package.json: "${key}" must be absent or empty (zero external dependencies)`);
    }
  }
  return errors;
}

export function checkPricingFreshness(pricing, { now = new Date(), maxAgeDays = DEFAULT_PRICING_STALE_DAYS } = {}) {
  const raw = typeof pricing?.updated_at === 'string' ? pricing.updated_at.trim() : '';
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { validDate: false, stale: false, ageDays: null };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return { validDate: false, stale: false, ageDays: null };
  }
  const ref = now instanceof Date ? now : new Date(now);
  const ageDays = Math.floor((ref.getTime() - dt.getTime()) / 86_400_000);
  return { validDate: true, stale: Number.isFinite(maxAgeDays) && ageDays > maxAgeDays, ageDays };
}

export function validatePricing(pricing, options = {}) {
  const errors = [];
  if (!isPlainObject(pricing)) return ['config/pricing.json: must be a JSON object'];
  if (pricing.currency !== 'USD') errors.push('config/pricing.json: "currency" must be "USD"');
  if (typeof pricing.updated_at !== 'string' || !pricing.updated_at) {
    errors.push('config/pricing.json: "updated_at" is required');
  } else {
    const freshness = checkPricingFreshness(pricing, {
      now: options.now ?? new Date(),
      maxAgeDays: options.maxAgeDays ?? Infinity,
    });
    if (!freshness.validDate) {
      errors.push('config/pricing.json: "updated_at" must be a valid YYYY-MM-DD calendar date');
    } else if (Number.isFinite(options.maxAgeDays) && freshness.stale) {
      errors.push(`config/pricing.json: "updated_at" (${pricing.updated_at}) is ${freshness.ageDays} days old (exceeds ${options.maxAgeDays} days)`);
    }
  }
  const checkRateObj = (obj, prefix) => {
    for (const rate of ['input_per_1m', 'cached_input_per_1m', 'output_per_1m']) {
      if (typeof obj[rate] !== 'number' || !Number.isFinite(obj[rate]) || obj[rate] < 0) {
        errors.push(`config/pricing.json: ${prefix}.${rate} must be a non-negative number`);
      }
    }
    if (obj.cache_write_per_1m !== undefined) {
      if (typeof obj.cache_write_per_1m !== 'number' || !Number.isFinite(obj.cache_write_per_1m) || obj.cache_write_per_1m < 0) {
        errors.push(`config/pricing.json: ${prefix}.cache_write_per_1m must be a non-negative number`);
      }
    }
  };
  const check = (provider, names) => {
    for (const name of names) {
      const entry = pricing[provider]?.[name];
      if (!isPlainObject(entry)) { errors.push(`config/pricing.json: missing ${provider}.${name}`); continue; }
      checkRateObj(entry, `${provider}.${name}`);
      const hasThreshold = entry.long_context_threshold_tokens !== undefined;
      const hasLongObj = entry.long_context !== undefined;
      if (hasThreshold || hasLongObj) {
        if (typeof entry.long_context_threshold_tokens !== 'number' || !Number.isFinite(entry.long_context_threshold_tokens) || entry.long_context_threshold_tokens <= 0) {
          errors.push(`config/pricing.json: ${provider}.${name}.long_context_threshold_tokens must be a positive number`);
        }
        if (!isPlainObject(entry.long_context)) {
          errors.push(`config/pricing.json: ${provider}.${name}.long_context must be an object`);
        } else {
          checkRateObj(entry.long_context, `${provider}.${name}.long_context`);
        }
      }
    }
  };
  check('openai', REQUIRED_OPENAI_MODELS);
  check('anthropic', REQUIRED_ANTHROPIC_MODELS);
  return errors;
}

export function validateTiers(tiers, pricing = {}, options = {}) {
  const errors = [];
  const F = 'config/tiers.json';
  if (!isPlainObject(tiers)) return [`${F}: must be a JSON object`];
  const openaiModels = Object.keys(pricing?.openai ?? {}).length ? Object.keys(pricing.openai) : REQUIRED_OPENAI_MODELS;
  const claudeModels = Object.keys(pricing?.anthropic ?? {}).length ? Object.keys(pricing.anthropic) : REQUIRED_ANTHROPIC_MODELS;
  const hasAnySubProfiles = REQUIRED_TIERS.some((id) =>
    (isPlainObject(tiers[id]?.claude) && Object.keys(tiers[id].claude).some((k) => !['model', 'max_budget_usd', 'max_turns'].includes(k))) ||
    (isPlainObject(tiers[id]?.openai) && Object.keys(tiers[id].openai).some((k) => !['model', 'reasoning_effort'].includes(k))),
  );
  const enforcePresetProfiles = Boolean(options.requirePresetProfiles) || hasAnySubProfiles;

  const checkClaude = (c, p) => {
    if (!isPlainObject(c)) return errors.push(`${F}: ${p} must be an object`);
    if (!claudeModels.includes(c.model)) errors.push(`${F}: ${p}.model "${c.model}" is not a known Claude model`);
    if (!Number.isFinite(c.max_budget_usd) || !(c.max_budget_usd > 0)) errors.push(`${F}: ${p}.max_budget_usd must be a positive number`);
    if (!Number.isInteger(c.max_turns) || c.max_turns <= 0) errors.push(`${F}: ${p}.max_turns must be a positive integer`);
  };
  const checkOpenai = (o, p) => {
    if (!isPlainObject(o)) return errors.push(`${F}: ${p} must be an object`);
    if (!openaiModels.includes(o.model)) errors.push(`${F}: ${p}.model "${o.model}" is not a known OpenAI model`);
    if (!VALID_REASONING_EFFORTS.includes(o.reasoning_effort)) {
      errors.push(`${F}: ${p}.reasoning_effort must be one of ${VALID_REASONING_EFFORTS.join('|')}`);
    }
  };

  for (const id of REQUIRED_TIERS) {
    const t = tiers[id];
    if (!isPlainObject(t)) { errors.push(`${F}: missing tier "${id}"`); continue; }
    for (const layer of REQUIRED_LAYERS) {
      if (typeof t.layers?.[layer]?.enabled !== 'boolean') errors.push(`${F}: ${id}.layers.${layer}.enabled must be boolean`);
    }
    checkClaude(t.claude, `${id}.claude`);
    if (isPlainObject(t.claude)) {
      for (const [k, v] of Object.entries(t.claude)) {
        if (['model', 'max_budget_usd', 'max_turns'].includes(k)) continue;
        checkClaude(v, `${id}.claude.${k}`);
      }
    }
    if (enforcePresetProfiles) {
      if (id === 'S' && t.claude?.deep_audit?.model !== 'fable') {
        errors.push(`${F}: S.claude.deep_audit must configure model "fable"`);
      }
      if ((id === 'A' || id === 'B') && t.claude?.frontier?.model !== 'fable') {
        errors.push(`${F}: ${id}.claude.frontier must configure model "fable"`);
      }
    }
    checkOpenai(t.openai, `${id}.openai`);
    if (isPlainObject(t.openai)) {
      for (const [k, v] of Object.entries(t.openai)) {
        if (['model', 'reasoning_effort'].includes(k)) continue;
        checkOpenai(v, `${id}.openai.${k}`);
      }
    }
    if (enforcePresetProfiles) {
      if (!['gpt-6.3-astra', 'gpt-6.2-astra'].includes(t.openai?.publish_gate?.model) || !['high', 'xhigh'].includes(t.openai?.publish_gate?.reasoning_effort)) {
        errors.push(`${F}: ${id}.openai.publish_gate must enforce an Astra model at high or xhigh reasoning_effort`);
      }
    }
  }
  for (const p of findForbiddenKeys(tiers, 'tiers', [])) errors.push(`${F}: forbidden sampling parameter at ${p}`);
  return errors;
}

// ---------------------------------------------------------------------------
// Repository-level entry point
// ---------------------------------------------------------------------------

async function readJson(file, errors, label) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    errors.push(`${label}: ${err.code === 'ENOENT' ? 'file not found' : `invalid JSON (${err.message})`}`);
    return undefined;
  }
}

async function listDir(dir) {
  try {
    return (await readdir(dir)).sort();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** SPEC §1 release inventory: every file the shipped engine must contain (repo-relative, POSIX). */
export const REQUIRED_RELEASE_FILES = Object.freeze([
  '.github/workflows/layer1-pr-review.yml',
  '.github/workflows/layer2-nightly-tests.yml',
  '.github/workflows/layer3-weekly-audit.yml',
  '.github/workflows/layer4-label-fix.yml',
  '.github/workflows/layer5-product-evolve.yml',
  '.github/workflows/layer5-prototype.yml',
  '.github/workflows/monthly-cost-report.yml',
  '.github/workflows/self-test.yml',
  'config/pricing.json',
  'config/tiers.json',
  'prompts/layer1-claude-explore.md',
  'prompts/layer1-openai-audit.md',
  'prompts/layer2-openai-select.md',
  'prompts/layer2-claude-test.md',
  'prompts/layer3-openai-audit.md',
  'prompts/layer3-claude-sync.md',
  'prompts/layer4-claude-fix.md',
  'prompts/layer4-openai-verify.md',
  'prompts/layer5-ux-friction.md',
  'prompts/layer5-pm-ideation.md',
  'prompts/layer5-prototype.md',
  'prompts/publish-gate.md',
  'schemas/layer1-claude-review.schema.json',
  'schemas/layer1-openai-audit.schema.json',
  'schemas/layer2-coverage-targets.schema.json',
  'schemas/layer3-weekly-audit.schema.json',
  'schemas/layer4-verify.schema.json',
  'schemas/layer5-product-proposals.schema.json',
  'schemas/publish-gate.schema.json',
  'scripts/lib/openai-client.mjs',
  'scripts/lib/cost-tracker.mjs',
  'scripts/lib/coverage-parser.mjs',
  'scripts/lib/github-comment.mjs',
  'scripts/lib/backlog-guard.mjs',
  'scripts/fetch-autopilot-config.mjs',
  'scripts/onboard-repo.mjs',
  'scripts/rollout-repo.mjs',
  'scripts/Invoke-AutopilotRollout.ps1',
  'scripts/run-publish-gate.mjs',
  'scripts/run-layer1-audit.mjs',
  'scripts/select-coverage-targets.mjs',
  'scripts/check-coverage-gain.mjs',
  'scripts/run-layer3-audit.mjs',
  'scripts/run-layer4-verify.mjs',
  'scripts/run-layer5-product.mjs',
  'scripts/run-monthly-cost-report.mjs',
  'scripts/validate-repo.mjs',
  'templates/CLAUDE.md',
  'templates/PRODUCT.md',
  'templates/child-workflows/ai-qa-events.yml',
  'templates/child-workflows/ai-qa-schedules.yml',
  'README.md',
  'docs/gcp-cost-collector.md',
]);

/** Report every missing release file. `statImpl` is injectable for tests. */
export async function checkReleaseInventory(rootDir, { files = REQUIRED_RELEASE_FILES, statImpl = stat } = {}) {
  const errors = [];
  for (const rel of files) {
    try {
      const st = await statImpl(path.join(rootDir, ...rel.split('/')));
      if (!st.isFile()) errors.push(`release inventory: ${rel} is not a regular file`);
    } catch {
      errors.push(`release inventory: missing required file ${rel}`);
    }
  }
  return errors;
}

/**
 * @returns {Promise<{ok: boolean, errors: string[]}>}
 */
export async function validateRepo(rootDir) {
  const errors = [];
  // Only the real repository root carries .agents/SPEC.md; synthetic temp-dir fixtures skip the inventory.
  let isRealRoot = false;
  try {
    isRealRoot = (await stat(path.join(rootDir, '.agents', 'SPEC.md'))).isFile();
  } catch {
    isRealRoot = false;
  }
  if (isRealRoot) errors.push(...(await checkReleaseInventory(rootDir)));
  const pkg = await readJson(path.join(rootDir, 'package.json'), errors, 'package.json');
  if (pkg !== undefined) errors.push(...validatePackageJson(pkg));
  const pricing = await readJson(path.join(rootDir, 'config', 'pricing.json'), errors, 'config/pricing.json');
  if (pricing !== undefined) errors.push(...validatePricing(pricing));
  const tiers = await readJson(path.join(rootDir, 'config', 'tiers.json'), errors, 'config/tiers.json');
  if (tiers !== undefined) errors.push(...validateTiers(tiers, pricing, { requirePresetProfiles: isRealRoot }));

  const schemaDir = path.join(rootDir, 'schemas');
  for (const name of (await listDir(schemaDir)) ?? []) {
    if (!name.endsWith('.schema.json')) continue;
    const label = `schemas/${name}`;
    const schema = await readJson(path.join(schemaDir, name), errors, label);
    if (schema !== undefined) errors.push(...validateStrictJsonSchema(schema, label));
  }

  const wfDir = path.join(rootDir, '.github', 'workflows');
  for (const name of (await listDir(wfDir)) ?? []) {
    if (!/\.ya?ml$/.test(name)) continue;
    errors.push(...validateWorkflowYaml(await readFile(path.join(wfDir, name), 'utf8'), name));
  }
  return { ok: errors.length === 0, errors };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const { ok, errors } = await validateRepo(root);
  if (ok) {
    console.log(`validate-repo: OK (${root})`);
  } else {
    console.error(`validate-repo: ${errors.length} error(s)`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exitCode = 1;
  }
}
