// Unresponded PR / Issue / Discussion backlog guard for scheduled repo-autopilot runs (zero dependencies, Node.js 22).
// Prevents AI PRs, Audit Issues, and Product Discussions from piling up on unattended repositories:
//   - Only gates `schedule` events (`workflow_dispatch` and `pull_request` / `issues` always run).
//   - Skips scheduled runs whenever >= 1 open AI PR or AI Issue has zero maintainer response
//     (no trusted human comment, review, or reaction), or when the latest Layer 5 Discussion is unresponded.
//   - Fails closed (`skip: true`) if the backlog query fails during a `schedule` run.

export const DEFAULT_GRAPHQL_URL = 'https://api.github.com/graphql';
export const TRUSTED_HUMAN_ASSOCIATIONS = Object.freeze(['OWNER', 'MEMBER', 'COLLABORATOR']);
export const AUTOPILOT_PR_LABELS = Object.freeze(['ai-nightly-tests', 'ai-doc-sync', 'ai-prototype', 'ai-fix']);
export const AUTOPILOT_ISSUE_LABELS = Object.freeze(['ai-weekly-audit']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const AUTOPILOT_HEAD_PREFIXES = Object.freeze(['ai/nightly-tests-', 'ai/doc-sync-', 'ai/fix-', 'ai/prototype-']);

export function isBotActor(actor) {
  if (!isPlainObject(actor)) return false;
  const login = String(actor.login ?? '').trim().toLowerCase();
  if (!login) return false;
  return actor.__typename === 'Bot' || actor.type === 'Bot' || login.endsWith('[bot]') || login === 'github-actions';
}

export function isAutopilotBotActor(actor) {
  if (!isPlainObject(actor)) return false;
  const login = String(actor.login ?? '').trim().toLowerCase();
  return login === 'github-actions[bot]' || login === 'github-actions' || login === 'app/github-actions';
}

function getLabelNames(node) {
  const raw = Array.isArray(node?.labels?.nodes)
    ? node.labels.nodes
    : Array.isArray(node?.labels)
      ? node.labels
      : [];
  return raw.map((l) => String(typeof l === 'string' ? l : (l?.name ?? '')).trim().toLowerCase()).filter(Boolean);
}

export function isAutopilotPr(pr) {
  if (!isPlainObject(pr)) return false;
  if (pr.isCrossRepository === true) return false;
  if (!isAutopilotBotActor(pr.author)) return false;
  const labels = getLabelNames(pr);
  if (AUTOPILOT_PR_LABELS.some((l) => labels.includes(l))) return true;
  const head = String(pr.headRefName ?? '').trim();
  if (!head) return true;
  return head.startsWith('ai/') || AUTOPILOT_HEAD_PREFIXES.some((p) => head.startsWith(p));
}

export function isAutopilotIssue(issue) {
  if (!isPlainObject(issue)) return false;
  const labels = getLabelNames(issue);
  if (labels.includes('ai-cost-report')) return false;
  if (AUTOPILOT_ISSUE_LABELS.some((l) => labels.includes(l))) return true;
  const body = String(issue.body ?? '');
  if (isAutopilotBotActor(issue.author) && body.includes('<!-- ai-weekly-audit')) return true;
  return false;
}

function buildTrustedLoginSet(repoOwner = '', trustedLogins = []) {
  const out = new Set();
  const owner = String(repoOwner ?? '').trim().toLowerCase();
  if (owner) out.add(owner);
  for (const l of Array.isArray(trustedLogins) ? trustedLogins : []) {
    const clean = String(l ?? '').trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return out;
}

export function isTrustedHumanInteraction(entry, repoOwner = '', trustedLogins = []) {
  if (!isPlainObject(entry)) return false;
  const actor = entry.author ?? entry.user ?? null;
  if (!isPlainObject(actor) || isBotActor(actor)) return false;
  const login = String(actor.login ?? '').trim().toLowerCase();
  if (!login) return false;
  const trustedSet = buildTrustedLoginSet(repoOwner, trustedLogins);
  if (trustedSet.has(login)) return true;
  const assoc = String(entry.authorAssociation ?? '').trim().toUpperCase();
  return TRUSTED_HUMAN_ASSOCIATIONS.includes(assoc);
}

export function hasMaintainerResponse(item, { repoOwner = '', trustedLogins = [] } = {}) {
  if (!isPlainObject(item)) return false;
  const comments = Array.isArray(item.comments?.nodes) ? item.comments.nodes : [];
  if (comments.some((c) => isTrustedHumanInteraction(c, repoOwner, trustedLogins))) return true;
  const reviews = Array.isArray(item.reviews?.nodes) ? item.reviews.nodes : [];
  if (reviews.some((r) => isTrustedHumanInteraction(r, repoOwner, trustedLogins))) return true;
  const reactions = Array.isArray(item.reactions?.nodes) ? item.reactions.nodes : [];
  const trustedSet = buildTrustedLoginSet(repoOwner, trustedLogins);
  if (trustedSet.size > 0 && reactions.some((r) => !isBotActor(r?.user) && trustedSet.has(String(r?.user?.login ?? '').trim().toLowerCase()))) {
    return true;
  }
  return false;
}

function extractLedgerProposalSlugs(body) {
  const m = String(body ?? '').match(/<!--\s*ai-product-ledger\s+(\{(?:(?!<!--|-->)[^\r\n])*\})\s*-->/);
  if (!m) return [];
  try {
    const parsed = JSON.parse(m[1]);
    return (Array.isArray(parsed?.proposals) ? parsed.proposals : [])
      .map((p) => String(p?.slug ?? '').trim().toLowerCase())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function extractRefSlug(body) {
  const m = String(body ?? '').match(/<!--\s*ai-prototype-ref\s+([^>]*?)\s*-->/);
  if (!m) return '';
  const sm = m[1].match(/\bslug=([^\s>]+)/);
  return sm ? sm[1].trim().toLowerCase() : '';
}

function isTrustedPrototypeRefIssue(issue, repoOwner = '', trustedLogins = [], { fromLabeledQuery = false } = {}) {
  if (!isPlainObject(issue)) return false;
  if (getLabelNames(issue).includes('ai-prototype')) return true;
  if (isAutopilotBotActor(issue.author) || isTrustedHumanInteraction(issue, repoOwner, trustedLogins)) return true;
  if (fromLabeledQuery && !issue.author) return true;
  return false;
}

function dedupeByNumber(...lists) {
  const byNum = new Map();
  for (const list of lists) {
    for (const node of Array.isArray(list) ? list : []) {
      if (isPlainObject(node) && Number.isInteger(node.number) && !byNum.has(node.number)) {
        byNum.set(node.number, node);
      }
    }
  }
  return [...byNum.values()];
}

/**
 * Pure evaluator over fetched repository nodes.
 * @param {{ pullRequests?: object[], issues?: object[], discussions?: object[], prototypeRefs?: object[], trustedLogins?: string[] }} snapshot
 * @param {{ layer?: string, eventName?: string, repoOwner?: string, trustedLogins?: string[] }} options
 */
export function evaluateScheduledBacklog(snapshot = {}, { layer = 'layer2', eventName = 'schedule', repoOwner = '', trustedLogins = [] } = {}) {
  if (eventName !== 'schedule') {
    return { skip: false, reason: null, unrespondedPrs: [], unrespondedIssues: [], unrespondedDiscussions: [] };
  }

  const prs = Array.isArray(snapshot.pullRequests) ? snapshot.pullRequests : [];
  const issues = Array.isArray(snapshot.issues) ? snapshot.issues : [];
  const discussions = Array.isArray(snapshot.discussions) ? snapshot.discussions : [];
  const protoRefs = Array.isArray(snapshot.prototypeRefs) ? snapshot.prototypeRefs : [];
  const effectiveTrusted = [...(Array.isArray(snapshot.trustedLogins) ? snapshot.trustedLogins : []), ...(Array.isArray(trustedLogins) ? trustedLogins : [])];

  const aiPrs = prs.filter(isAutopilotPr);
  const unrespondedPrs = aiPrs.filter((pr) => !hasMaintainerResponse(pr, { repoOwner, trustedLogins: effectiveTrusted })).map((pr) => pr.number);

  const aiIssues = issues.filter(isAutopilotIssue);
  const unrespondedIssues = aiIssues.filter((iss) => !hasMaintainerResponse(iss, { repoOwner, trustedLogins: effectiveTrusted })).map((iss) => iss.number);

  const reasons = [];
  if (unrespondedPrs.length > 0) {
    reasons.push(`${unrespondedPrs.length} unresponded AI PR(s) open (${unrespondedPrs.map((n) => `#${n}`).join(', ')})`);
  }
  if (unrespondedIssues.length > 0) {
    reasons.push(`${unrespondedIssues.length} unresponded AI Issue(s) open (${unrespondedIssues.map((n) => `#${n}`).join(', ')})`);
  }

  // Layer-specific open item caps on schedule even when commented:
  if (layer === 'layer2') {
    const openNightly = aiPrs.filter((pr) => getLabelNames(pr).includes('ai-nightly-tests') || String(pr.headRefName ?? '').startsWith('ai/nightly-tests-'));
    if (openNightly.length >= 2 && reasons.length === 0) {
      reasons.push(`${openNightly.length} open ai-nightly-tests PR(s) awaiting merge/close`);
    }
  } else if (layer === 'layer3') {
    const openDocSync = aiPrs.filter((pr) => getLabelNames(pr).includes('ai-doc-sync') || String(pr.headRefName ?? '').startsWith('ai/doc-sync-'));
    if (openDocSync.length >= 1 && reasons.length === 0) {
      reasons.push(`open ai-doc-sync PR (#${openDocSync[0].number}) awaiting merge/close`);
    }
    if (aiIssues.length >= 2 && reasons.length === 0) {
      reasons.push(`${aiIssues.length} open ai-weekly-audit Issues awaiting triage/close`);
    }
  }

  const unrespondedDiscussions = [];
  if (layer === 'layer5') {
    const botDiscs = discussions
      .filter((d) => isPlainObject(d) && isAutopilotBotActor(d.author) && String(d.body ?? '').includes('<!-- ai-product-evolve -->'));
    if (botDiscs.length > 0) {
      const latest = botDiscs[0];
      const actedSlugs = new Set([
        ...issues.filter((i) => isTrustedPrototypeRefIssue(i, repoOwner, effectiveTrusted)).map((i) => extractRefSlug(i.body)),
        ...protoRefs.filter((i) => isTrustedPrototypeRefIssue(i, repoOwner, effectiveTrusted, { fromLabeledQuery: true })).map((i) => extractRefSlug(i.body)),
      ].filter(Boolean));
      const discSlugs = extractLedgerProposalSlugs(latest.body);
      const convertedToIssue = discSlugs.some((s) => actedSlugs.has(s));
      if (!convertedToIssue && !hasMaintainerResponse(latest, { repoOwner, trustedLogins: effectiveTrusted })) {
        unrespondedDiscussions.push(latest.number);
        reasons.push(`latest AI Product Discussion (#${latest.number}) has no maintainer reaction, reply, or prototype Issue yet`);
      }
    }
  }

  return {
    skip: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
    unrespondedPrs,
    unrespondedIssues,
    unrespondedDiscussions,
  };
}

const PR_NODE_FIELDS = `
        number
        title
        headRefName
        isDraft
        isCrossRepository
        author { login __typename }
        labels(first: 10) { nodes { name } }
        comments(last: 50) { nodes { author { login __typename } authorAssociation } }
        reviews(last: 50) { nodes { author { login __typename } authorAssociation state } }
        reactions(first: 50) { nodes { user { login __typename } } }
`;

const BACKLOG_PR_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    labeledPrs: pullRequests(first: 50, states: [OPEN], labels: ["ai-nightly-tests", "ai-doc-sync", "ai-prototype", "ai-fix"], orderBy: { field: CREATED_AT, direction: ASC }) {
      nodes {${PR_NODE_FIELDS}}
    }
    recentPrs: pullRequests(first: 25, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {${PR_NODE_FIELDS}}
    }
  }
}`;

const ISSUE_NODE_FIELDS = `
        number
        title
        body
        author { login __typename }
        authorAssociation
        labels(first: 10) { nodes { name } }
        comments(last: 50) { nodes { author { login __typename } authorAssociation } }
        reactions(first: 50) { nodes { user { login __typename } } }
`;

const BACKLOG_ISSUE_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: 100) {
      pageInfo { hasNextPage endCursor }
      nodes { login }
    }
    labeledIssues: issues(first: 50, states: [OPEN], labels: ["ai-weekly-audit"], orderBy: { field: CREATED_AT, direction: ASC }) {
      nodes {${ISSUE_NODE_FIELDS}}
    }
    recentIssues: issues(first: 25, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {${ISSUE_NODE_FIELDS}}
    }
  }
}`;

const BACKLOG_ASSIGNABLE_PAGE_QUERY = `
query($owner: String!, $name: String!, $after: String!) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { login }
    }
  }
}`;

const BACKLOG_DISCUSSION_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    discussions(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number
        title
        body
        author { login __typename }
        comments(last: 50) { nodes { author { login __typename } authorAssociation } }
        reactions(first: 50) { nodes { user { login __typename } } }
      }
    }
    prototypeIssues: issues(first: 30, labels: ["ai-prototype"], orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes { number body author { login __typename } authorAssociation labels(first: 5) { nodes { name } } }
    }
  }
}`;

async function runGraphql(query, variables, { token, fetchImpl = globalThis.fetch, graphqlUrl = DEFAULT_GRAPHQL_URL }) {
  const res = await fetchImpl(graphqlUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/vnd.github+json',
      'User-Agent': 'repo-autopilot',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`GitHub GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e?.message ?? 'unknown').join('; ').slice(0, 240)}`);
  }
  return json.data;
}

/**
 * Live scheduled-run backlog check.
 * Fails closed (`skip: true`) when `eventName === 'schedule'` and GitHub cannot be queried.
 */
export async function checkScheduledBacklog({
  repo,
  layer = 'layer2',
  eventName = 'schedule',
  token = '',
  fetchImpl = globalThis.fetch,
  graphqlUrl = DEFAULT_GRAPHQL_URL,
  logger = console,
} = {}) {
  if (eventName !== 'schedule') {
    return { skip: false, reason: null, unrespondedPrs: [], unrespondedIssues: [], unrespondedDiscussions: [] };
  }
  const [owner, name, ...rest] = String(repo ?? '').trim().split('/');
  if (!owner || !name || rest.length > 0 || !token) {
    const reason = 'missing repository slug or GitHub token for scheduled backlog guard (fail-closed)';
    logger?.warn?.(`::warning::backlog-guard (${layer}): ${reason}`);
    return { skip: true, reason, unrespondedPrs: [], unrespondedIssues: [], unrespondedDiscussions: [] };
  }

  try {
    const prData = await runGraphql(BACKLOG_PR_QUERY, { owner, name }, { token, fetchImpl, graphqlUrl });
    const repoNode = prData?.repository ?? {};
    const snapshot = {
      pullRequests: dedupeByNumber(repoNode.labeledPrs?.nodes, repoNode.recentPrs?.nodes, repoNode.pullRequests?.nodes),
      issues: [],
      discussions: [],
      prototypeRefs: [],
      trustedLogins: (Array.isArray(repoNode.assignableUsers?.nodes) ? repoNode.assignableUsers.nodes : [])
        .map((u) => u?.login)
        .filter(Boolean),
    };
    try {
      const issData = await runGraphql(BACKLOG_ISSUE_QUERY, { owner, name }, { token, fetchImpl, graphqlUrl });
      const issRepo = issData?.repository ?? {};
      snapshot.issues = dedupeByNumber(issRepo.labeledIssues?.nodes, issRepo.recentIssues?.nodes, issRepo.issues?.nodes);
      const issAssignees = [
        ...(Array.isArray(issRepo.assignableUsers?.nodes) ? issRepo.assignableUsers.nodes : []).map((u) => u?.login),
      ].filter(Boolean);
      let pageInfo = issRepo.assignableUsers?.pageInfo;
      let pagesFetched = 1;
      while (pageInfo?.hasNextPage && pageInfo?.endCursor && pagesFetched < 5) {
        const nextAssign = await runGraphql(BACKLOG_ASSIGNABLE_PAGE_QUERY, { owner, name, after: pageInfo.endCursor }, { token, fetchImpl, graphqlUrl });
        const conn = nextAssign?.repository?.assignableUsers;
        for (const u of Array.isArray(conn?.nodes) ? conn.nodes : []) {
          if (u?.login) issAssignees.push(u.login);
        }
        pageInfo = conn?.pageInfo;
        pagesFetched += 1;
      }
      if (issAssignees.length) snapshot.trustedLogins = [...new Set([...snapshot.trustedLogins, ...issAssignees])];
    } catch (issErr) {
      const msg = String(issErr?.message ?? issErr);
      if (/FORBIDDEN|Resource not accessible/i.test(msg)) {
        logger?.warn?.(`::warning::backlog-guard (${layer}): issues scope not granted; evaluating PR backlog only.`);
      } else {
        throw issErr;
      }
    }
    if (layer === 'layer5') {
      try {
        const discData = await runGraphql(BACKLOG_DISCUSSION_QUERY, { owner, name }, { token, fetchImpl, graphqlUrl });
        snapshot.discussions = discData?.repository?.discussions?.nodes ?? [];
        snapshot.prototypeRefs = discData?.repository?.prototypeIssues?.nodes ?? [];
      } catch (discErr) {
        const msg = String(discErr?.message ?? discErr);
        if (/disabled|not enabled|FORBIDDEN|Resource not accessible|Could not resolve to a Discussion/i.test(msg)) {
          logger?.warn?.(`::warning::backlog-guard (layer5): discussion backlog check unavailable (${msg.slice(0, 160)})`);
        } else {
          throw discErr;
        }
      }
    }
    return evaluateScheduledBacklog(snapshot, { layer, eventName, repoOwner: owner });
  } catch (err) {
    const reason = `scheduled backlog query failed (fail-closed): ${String(err?.message ?? err).slice(0, 220)}`;
    logger?.warn?.(`::warning::backlog-guard (${layer}): ${reason}`);
    return { skip: true, reason, unrespondedPrs: [], unrespondedIssues: [], unrespondedDiscussions: [] };
  }
}
