// SpecGuard ECN — Forge backend.
//
// Plain JavaScript on purpose: the deterministic engine lives in
// src/engine/*.ts, is compiled to dist/ by `npm run build:engine`, and is
// imported here. Keeping resolvers in JS avoids the known UI Kit
// TypeScript resolver issue and keeps the bundle predictable.
//
// Hard rules for this file:
//  - No Forge LLM calls anywhere (zero free quota; a stray call bills the
//    developer and can get the app suspended during judging).
//  - No external fetch / egress. All reasoning is the local engine + Rovo.
//  - Nothing here may throw across a Forge boundary. Every entry point
//    returns a structured result (or a structured error) so the UI, the
//    workflow validator and Rovo always get an explicit answer instead of
//    a bare 500 / infinite loading state.

import ResolverImport from '@forge/resolver';
import api, { route, getAppContext } from '@forge/api';
import { kvs } from '@forge/kvs';

import { analyzeImpact, sanitizeChanges } from '../dist/engine/bom-graph.js';
import { evaluateCompliance, PROFILES } from '../dist/engine/compliance.js';
import { generateDownstreamTasks } from '../dist/engine/tasks.js';
import { DEMO_BOM, DEMO_CHANGE_CAN_SWAP, DEMO_CHANGE_LDO_SECOND_SOURCE } from '../dist/engine/seed-data.js';

// @forge/resolver ships CJS with `exports.default = Resolver`. Under ESM /
// webpack interop the default import can arrive as the module namespace
// object (or module.exports) instead of the class, which made
// `new Resolver()` throw "out_namespaceObject is not a constructor" and
// took down every function in this file. Unwrap defensively.
const Resolver = [ResolverImport, ResolverImport?.default, ResolverImport?.default?.default]
  .find((candidate) => typeof candidate === 'function');
if (!Resolver) {
  throw new Error('SpecGuard: could not resolve the @forge/resolver Resolver class');
}

const resolver = new Resolver();

const ecnKey = (issueKey) => `ecn:${issueKey}`;
const auditKey = (issueKey) => `audit:${issueKey}`;

// ECN records live on the Jira issue itself (issue properties) as the
// source of truth, with KVS as a same-partition cache/legacy fallback.
//
// Why: Forge KVS is partitioned by app installation context. The issue
// panel and workflow validator run in the Jira-site installation context,
// but Rovo actions invoked from Rovo surfaces can land in a different
// context whose KVS partition is empty — the 2026-12-09 demo-site retest
// showed the panel at Risk 100/100 while the agent read hasChangeData
// false for the same issue, even right after Apply demo wrote the record.
// Jira REST calls resolve the site correctly in every context, and issue
// properties travel with the issue, so panel, validator and Rovo actions
// all read the same bytes. KVS-only records from earlier versions are
// migrated onto the issue on first read.
const ECN_PROPERTY_KEY = 'specguard-ecn';
const AUDIT_PROPERTY_KEY = 'specguard-audit';
const AUDIT_CAP = 50;
// Jira issue-property values are capped at 32KB; stay safely under it.
const PROPERTY_MAX_BYTES = 30000;

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Structured action log line (visible via `forge logs`). Round 4
 * (2026-12-09): the XXX-999 retest failed with no way to tell which
 * branch the action took, because the app never logged and the Forge
 * logs API returned totalLogs 0. Every Rovo action invocation now
 * logs its requested key, lookup classification and result branch,
 * and echoes the same facts in a `diagnostics` field so a retest can
 * read the evidence straight from the payload.
 */
/**
 * Build marker echoed in every action payload's `diagnostics` and in
 * every structured log line. Round 5 (2026-12-09): the round-4
 * retest payload carried no diagnostics at all, which proved the
 * demo site was being served by a stale development installation
 * (v2.3.0) while production already had v2.4.0. The build tag lets
 * any future retest prove from the payload alone which code served
 * the answer. Bump this on every Rovo-affecting change.
 */
export const BUILD_TAG = 'r5-2026-12-09';

function logAction(action, fields) {
  try {
    console.log(JSON.stringify({ specguard: action, build: BUILD_TAG, ...fields }));
  } catch {
    // Logging must never break an action.
  }
}

/**
 * Read one issue property via the app identity.
 * Returns { status: 'found', value } | { status: 'missing' } |
 * { status: 'unavailable', error } — never throws.
 */
async function jiraGetIssueProperty(issueKey, propertyKey) {
  try {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`,
      { headers: { Accept: 'application/json' } },
    );
    if (res.status === 404) return { status: 'missing' };
    const body = await res.json().catch(() => null);
    if (res.ok && body && 'value' in body) return { status: 'found', value: body.value };
    return { status: 'unavailable', error: jiraErrorText(body) };
  } catch (err) {
    return { status: 'unavailable', error: errText(err) };
  }
}

/** Write one issue property via the app identity. Never throws. */
async function jiraSetIssueProperty(issueKey, propertyKey, value) {
  try {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      },
    );
    if (res.ok) return { status: 'ok' };
    const body = await res.json().catch(() => null);
    return { status: 'unavailable', error: jiraErrorText(body) };
  } catch (err) {
    return { status: 'unavailable', error: errText(err) };
  }
}

async function kvsGetSafe(key) {
  try {
    const value = await kvs.get(key);
    return value === undefined ? { status: 'missing' } : { status: 'found', value };
  } catch (err) {
    return { status: 'unavailable', error: errText(err) };
  }
}

async function kvsSetSafe(key, value) {
  try {
    await kvs.set(key, value);
    return { status: 'ok' };
  } catch (err) {
    return { status: 'unavailable', error: errText(err) };
  }
}

const defaultStorageDeps = {
  propertyGet: jiraGetIssueProperty,
  propertySet: jiraSetIssueProperty,
  kvsGet: kvsGetSafe,
  kvsSet: kvsSetSafe,
};

function storageDeps(deps) {
  return { ...defaultStorageDeps, ...(deps ?? {}) };
}

function defaultEcn() {
  return { bom: DEMO_BOM, changes: [], profile: 'automotive', confirmedManualIds: [] };
}

/**
 * Normalise whatever is in KVS into a shape the engine can always evaluate.
 * Missing/partial/malformed records fall back to the demo BOM with no
 * changes, so an issue without seeded component data still gets an explicit
 * "no change data" assessment instead of a 500.
 */
function normalizeEcn(stored) {
  const base = defaultEcn();
  if (!stored || typeof stored !== 'object') return { ecn: base, droppedChangeIds: [] };
  const bom =
    stored.bom && Array.isArray(stored.bom.components) && Array.isArray(stored.bom.bomLines)
      ? stored.bom
      : base.bom;
  const { changes, droppedIds } = sanitizeChanges(bom, stored.changes);
  const profile = Object.hasOwn(PROFILES, stored.profile) ? stored.profile : base.profile;
  const confirmedManualIds = Array.isArray(stored.confirmedManualIds)
    ? stored.confirmedManualIds.filter((id) => typeof id === 'string')
    : [];
  return { ecn: { bom, changes, profile, confirmedManualIds }, droppedChangeIds: droppedIds };
}

/**
 * Load an issue's ECN record. Read order: issue property (source of
 * truth, visible from every invocation context) → KVS (legacy records
 * and same-partition cache; a KVS hit is migrated onto the issue so
 * other contexts can read it) → demo default with no changes.
 *
 * Returns { ecn, droppedChangeIds, source, storageErrors } where source
 * is 'issue-property' | 'kvs' | 'default'. Storage failures are recorded
 * in storageErrors instead of being silently swallowed — a silent miss
 * is exactly how the panel/agent data split hid during the retest.
 * `deps` is injectable for regression tests.
 */
export async function loadEcn(issueKey, deps = {}) {
  const d = storageDeps(deps);
  const storageErrors = [];
  if (!issueKey) {
    return { ecn: defaultEcn(), droppedChangeIds: [], source: 'default', storageErrors };
  }

  const prop = await d
    .propertyGet(issueKey, ECN_PROPERTY_KEY)
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  if (prop.status === 'found') {
    const { ecn, droppedChangeIds } = normalizeEcn(prop.value);
    return { ecn, droppedChangeIds, source: 'issue-property', storageErrors };
  }
  if (prop.status === 'unavailable') {
    storageErrors.push(`issue-property read failed: ${prop.error}`);
  }

  const kv = await d
    .kvsGet(ecnKey(issueKey))
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  if (kv.status === 'found') {
    const { ecn, droppedChangeIds } = normalizeEcn(kv.value);
    const migrated = await d
      .propertySet(issueKey, ECN_PROPERTY_KEY, ecn)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (migrated.status !== 'ok') {
      storageErrors.push(`issue-property migration failed: ${migrated.error}`);
    }
    return { ecn, droppedChangeIds, source: 'kvs', storageErrors };
  }
  if (kv.status === 'unavailable') {
    storageErrors.push(`kvs read failed: ${kv.error}`);
  }

  return { ecn: defaultEcn(), droppedChangeIds: [], source: 'default', storageErrors };
}

/**
 * Persist an ECN record to the issue property and to KVS. Returns
 * { propertyOk, kvsOk, errors } so callers can fail loudly when neither
 * store accepted the write instead of showing a phantom assessment.
 */
export async function saveEcn(issueKey, ecn, deps = {}) {
  const d = storageDeps(deps);
  const errors = [];

  let propertyOk = false;
  const approxBytes = JSON.stringify(ecn)?.length ?? 0;
  if (approxBytes > PROPERTY_MAX_BYTES) {
    errors.push(
      `issue-property write skipped: record is ~${approxBytes} bytes, over the ${PROPERTY_MAX_BYTES}-byte budget`,
    );
  } else {
    const prop = await d
      .propertySet(issueKey, ECN_PROPERTY_KEY, ecn)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    propertyOk = prop.status === 'ok';
    if (!propertyOk) errors.push(`issue-property write failed: ${prop.error}`);
  }

  const kv = await d
    .kvsSet(ecnKey(issueKey), ecn)
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  const kvsOk = kv.status === 'ok';
  if (!kvsOk) errors.push(`kvs write failed: ${kv.error}`);

  return { propertyOk, kvsOk, errors };
}

function storageFailureError(saveResult) {
  return {
    error:
      'SpecGuard could not persist the ECN record (' +
      saveResult.errors.join('; ') +
      '). The change was not saved; retry, and if it persists check the app logs (forge logs).',
  };
}

function storageWarning(saveResult) {
  return saveResult.errors.length > 0
    ? `Saved with a storage warning: ${saveResult.errors.join('; ')}`
    : undefined;
}

async function loadAudit(issueKey, deps = {}) {
  const d = storageDeps(deps);
  const prop = await d
    .propertyGet(issueKey, AUDIT_PROPERTY_KEY)
    .catch(() => ({ status: 'unavailable' }));
  if (prop.status === 'found' && Array.isArray(prop.value)) return prop.value;
  const kv = await d.kvsGet(auditKey(issueKey)).catch(() => ({ status: 'unavailable' }));
  return kv.status === 'found' && Array.isArray(kv.value) ? kv.value : [];
}

async function appendAudit(issueKey, entry, deps = {}) {
  try {
    const d = storageDeps(deps);
    const log = await loadAudit(issueKey, d);
    log.push({ ...entry, at: new Date().toISOString() });
    const capped = log.slice(-AUDIT_CAP);
    await d.propertySet(issueKey, AUDIT_PROPERTY_KEY, capped).catch(() => null);
    await d.kvsSet(auditKey(issueKey), capped).catch(() => null);
  } catch {
    // Audit is best-effort; never fail the user action over it.
  }
}

function assess(ecn) {
  const impact = analyzeImpact(ecn.bom, ecn.changes);
  const compliance = evaluateCompliance(ecn.bom, ecn.changes, ecn.profile, ecn.confirmedManualIds);
  return { impact, compliance, hasChangeData: ecn.changes.length > 0 };
}

/** Run an assessment, converting any unexpected failure into a payload. */
export async function assessIssue(issueKey, deps = {}) {
  const { ecn, droppedChangeIds, source, storageErrors } = await loadEcn(issueKey, deps);
  const { impact, compliance, hasChangeData } = assess(ecn);
  return { ecn, impact, compliance, hasChangeData, droppedChangeIds, source, storageErrors };
}

function errorPayload(err) {
  return {
    error: err instanceof Error ? err.message : String(err),
    diagnostics: { build: BUILD_TAG, branch: 'action-error' },
  };
}

// ---------------------------------------------------------------------------
// Jira issue creation helpers
// ---------------------------------------------------------------------------

function jiraErrorText(body) {
  if (!body || typeof body !== 'object') return 'Jira returned an unreadable response';
  const parts = [];
  if (Array.isArray(body.errorMessages)) parts.push(...body.errorMessages);
  if (body.errors && typeof body.errors === 'object') {
    for (const [field, message] of Object.entries(body.errors)) parts.push(`${field}: ${message}`);
  }
  return parts.length > 0 ? parts.join('; ') : `Jira rejected the request (${JSON.stringify(body).slice(0, 200)})`;
}

/**
 * Create a Jira issue, preferring the invoking user (correct attribution in
 * UI flows) and falling back to the app identity (Rovo action context may
 * not carry a user). Returns { key } or { error } — never throws.
 */
async function createJiraIssue(fields) {
  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  };
  let lastError = 'issue creation failed';
  for (const identity of ['asUser', 'asApp']) {
    try {
      const res = await api[identity]().requestJira(route`/rest/api/3/issue`, request);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.key) return { key: body.key };
      lastError = jiraErrorText(body);
      // A validation error (400) will fail identically as the app; stop early.
      if (res.status === 400) break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { error: lastError };
}

function adfParagraphs(lines) {
  return {
    type: 'doc',
    version: 1,
    content: lines.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  };
}

// ---------------------------------------------------------------------------
// UI resolvers
// ---------------------------------------------------------------------------

resolver.define('getAssessment', async ({ context }) => {
  try {
    const issueKey = context.extension.issue.key;
    const { ecn, impact, compliance, hasChangeData, droppedChangeIds, source, storageErrors } =
      await assessIssue(issueKey);
    const audit = await loadAudit(issueKey);
    return {
      issueKey,
      ecn,
      impact,
      compliance,
      hasChangeData,
      droppedChangeIds,
      dataSource: source,
      storageErrors,
      audit,
      profiles: Object.keys(PROFILES),
    };
  } catch (err) {
    return errorPayload(err);
  }
});

resolver.define('setProfile', async ({ payload, context }) => {
  try {
    const issueKey = context.extension.issue.key;
    if (!Object.hasOwn(PROFILES, payload.profile)) {
      return { error: `Unknown compliance profile: ${payload.profile}` };
    }
    const { ecn } = await loadEcn(issueKey);
    ecn.profile = payload.profile;
    const saved = await saveEcn(issueKey, ecn);
    if (!saved.propertyOk && !saved.kvsOk) return storageFailureError(saved);
    await appendAudit(issueKey, { action: 'profile-changed', profile: payload.profile });
    return { ecn, ...assess(ecn), storageWarning: storageWarning(saved) };
  } catch (err) {
    return errorPayload(err);
  }
});

resolver.define('confirmManualItem', async ({ payload, context }) => {
  try {
    const issueKey = context.extension.issue.key;
    const { ecn } = await loadEcn(issueKey);
    if (!ecn.confirmedManualIds.includes(payload.ruleId)) {
      ecn.confirmedManualIds.push(payload.ruleId);
    }
    const saved = await saveEcn(issueKey, ecn);
    if (!saved.propertyOk && !saved.kvsOk) return storageFailureError(saved);
    await appendAudit(issueKey, {
      action: 'manual-item-confirmed',
      ruleId: payload.ruleId,
      by: context.accountId,
    });
    return { ecn, ...assess(ecn), storageWarning: storageWarning(saved) };
  } catch (err) {
    return errorPayload(err);
  }
});

resolver.define('applyDemoChange', async ({ payload, context }) => {
  try {
    const issueKey = context.extension.issue.key;
    const { ecn } = await loadEcn(issueKey);
    ecn.changes = payload.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
    const saved = await saveEcn(issueKey, ecn);
    if (!saved.propertyOk && !saved.kvsOk) return storageFailureError(saved);
    await appendAudit(issueKey, { action: 'demo-change-applied', variant: payload.variant });
    return { ecn, ...assess(ecn), storageWarning: storageWarning(saved) };
  } catch (err) {
    return errorPayload(err);
  }
});

resolver.define('seedDemoIssues', async ({ context }) => {
  const projectKey = context.extension.project?.key ?? 'ECU';
  const created = [];
  const failures = [];
  const seeds = [
    {
      summary: 'ECU-102: Switch CAN transceiver & 3.3V->1.8V logic (shortage substitute)',
      description:
        'Broker offered SN65HVD230DR as a pin-compatible substitute for TJA1042T/3. ' +
        'Open the SpecGuard ECN panel and apply the demo change to see the blast radius.',
      variant: 'can',
    },
    {
      summary: 'ECU-103: Qualify second-source 3.3V LDO (package change only)',
      description:
        'Second-source the 3.3V rail with TLV76033QDBVRQ1. Same electrical spec, SOT-23-5 package. ' +
        'Open the SpecGuard ECN panel and apply the LDO demo change.',
      variant: 'ldo',
    },
  ];
  for (const seed of seeds) {
    const result = await createJiraIssue({
      project: { key: projectKey },
      summary: seed.summary,
      description: adfParagraphs([seed.description]),
      issuetype: { name: 'Task' },
      labels: ['specguard-ecn', 'demo'],
    });
    if (result.key) {
      const { ecn } = await loadEcn(result.key);
      ecn.changes = seed.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
      const saved = await saveEcn(result.key, ecn);
      if (!saved.propertyOk && !saved.kvsOk) {
        failures.push({
          summary: seed.summary,
          error: `Issue ${result.key} was created but its ECN record could not be stored (${saved.errors.join('; ')}). Open the issue and use Apply demo in the SpecGuard ECN panel.`,
        });
        continue;
      }
      await appendAudit(result.key, { action: 'demo-seeded', variant: seed.variant });
      created.push(result.key);
    } else {
      failures.push({ summary: seed.summary, error: result.error });
    }
  }
  return { projectKey, created, failures };
});

// ---------------------------------------------------------------------------
// Workflow validator: hard manufacturing-release gate
// ---------------------------------------------------------------------------

async function resolveIssueKey(issue) {
  if (issue?.key) return issue.key;
  if (issue?.id) {
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issue.id}`, {
        headers: { Accept: 'application/json' },
      });
      const body = await res.json().catch(() => null);
      if (body?.key) return body.key;
    } catch {
      // Fall through: the gate still returns a well-formed verdict below.
    }
  }
  return null;
}

export async function releaseGateValidator(payload) {
  try {
    const issueKey = await resolveIssueKey(payload?.issue);
    if (!issueKey) {
      return {
        result: false,
        errorMessage:
          'SpecGuard ECN could not identify the issue being transitioned, so the manufacturing ' +
          'release gate stays closed. Open the issue, check the SpecGuard ECN panel, and retry.',
      };
    }

    const { impact, compliance, hasChangeData } = await assessIssue(issueKey);
    const criticalFindings = impact.findings.filter((f) => f.level === 'critical');

    if (hasChangeData && criticalFindings.length === 0 && compliance.releaseReady) {
      return { result: true };
    }

    const blockers = [];
    if (!hasChangeData) {
      blockers.push(
        'No component changes are recorded on this issue yet. Record the ECN change in the ' +
          'SpecGuard ECN panel (or apply a demo change) so the blast radius can be evaluated.',
      );
    }
    blockers.push(...criticalFindings.map((f) => `Critical: ${f.title}`));
    blockers.push(
      ...compliance.items
        .filter((i) => compliance.blockingItemIds.includes(i.id))
        .map((i) => `${i.label} — ${i.detail}`),
    );

    return {
      result: false,
      errorMessage:
        'SpecGuard ECN blocked this release transition. Resolve the following before manufacturing release: ' +
        blockers.join(' | '),
    };
  } catch (err) {
    // A validator must never throw: an exception reads as an app defect in
    // Jira and hides the real gate reason. Fail closed with a clear message.
    return {
      result: false,
      errorMessage:
        'SpecGuard ECN could not evaluate the release gate (' +
        (err instanceof Error ? err.message : String(err)) +
        '). The transition stays blocked until the SpecGuard ECN panel loads cleanly on this issue.',
    };
  }
}

// ---------------------------------------------------------------------------
// Rovo / MCP actions
// ---------------------------------------------------------------------------

function actionIssueKey(payload) {
  const raw =
    payload?.issueKey ??
    payload?.context?.jira?.issueKey ??
    payload?.context?.issueKey ??
    payload?.context?.issue?.key ??
    null;
  return normalizeIssueKey(raw);
}

/** Canonical form for comparison: trimmed, upper-case, or null. */
export function normalizeIssueKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toUpperCase();
  return key.length > 0 ? key : null;
}

/**
 * Cloud id of the site this invocation is running on, from the Forge
 * invocation context. Null outside the Forge runtime (unit tests) or when
 * the context carries no installation contexts. KVS is already scoped to
 * the app installation on this site; the cloud id is used to resolve and
 * explain issue lookups against the correct site.
 */
function currentSiteCloudId() {
  try {
    const contexts = getAppContext()?.installation?.contexts ?? [];
    return contexts.find((c) => c?.cloudId)?.cloudId ?? null;
  } catch {
    return null;
  }
}

/**
 * Classify a failed Jira issue lookup. Jira does not reliably answer
 * 404 for a nonexistent key: depending on the project/key shape it can
 * answer 400 with an errorMessages body, and the Forge request layer
 * can surface HTTP failures as thrown errors. Any of those signals
 * means "this key does not exist here" — treating them as a generic
 * lookup failure used to degrade into scoring a default empty ECN,
 * which the agent then rendered as Risk 0 (2026-12-09 round-3 retest:
 * XXX-999 came back as Risk 0 / no teams instead of not-found).
 */
export function classifyJiraIssueLookup(status, errorText) {
  if (status === 404) return 'not-found';
  const text = String(errorText ?? '');
  if (
    /does not exist|not found|no such issue|invalid issue|issue key.*(invalid|not)|404/i.test(text)
  ) {
    return 'not-found';
  }
  return 'unavailable';
}

/**
 * Look an issue up on the invocation site.
 * Returns { status: 'found', key, summary } with the site's canonical key,
 * { status: 'not-found' } when Jira says the key does not exist here, or
 * { status: 'unavailable' } when the lookup itself could not run (outside
 * the Forge runtime, network fault) so callers can try the search probe
 * before degrading.
 */
async function jiraLookupIssue(issueKey) {
  try {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,labels`,
      { headers: { Accept: 'application/json' } },
    );
    const body = await res.json().catch(() => null);
    if (res.ok && body?.key) {
      return { status: 'found', key: body.key, summary: body.fields?.summary ?? '' };
    }
    const error = jiraErrorText(body);
    return { status: classifyJiraIssueLookup(res.status, error), error };
  } catch (err) {
    const error = errText(err);
    return { status: classifyJiraIssueLookup(null, error), error };
  }
}

/**
 * Secondary existence probe via JQL key search, used when the direct
 * issue GET is unavailable. An empty result set is positive evidence
 * the key does not exist on this site (search only returns issues the
 * app identity can see, which is exactly the set the actions may act
 * on); a JQL/transport failure stays 'unavailable'.
 */
async function jiraSearchIssueByKey(issueKey) {
  const jql = `key = "${issueKey}"`;
  const attempts = [
    () =>
      api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jql, fields: ['summary'], maxResults: 1 }),
      }),
    () =>
      api.asApp().requestJira(route`/rest/api/3/search?jql=${jql}&fields=summary&maxResults=1`, {
        headers: { Accept: 'application/json' },
      }),
  ];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.issues)) {
        const hit = body.issues.find((issue) => normalizeIssueKey(issue?.key) === issueKey);
        return hit
          ? { status: 'found', key: hit.key, summary: hit.fields?.summary ?? '' }
          : { status: 'not-found' };
      }
    } catch {
      // Try the next search shape; unavailable below means "probe failed".
    }
  }
  return { status: 'unavailable' };
}

/**
 * SpecGuard ECN issues that exist on the invocation site (seeded demo
 * issues carry the specguard-ecn label), annotated with whether change
 * data is recorded for each. Null when search is unavailable.
 */
async function jiraSearchEcnIssues() {
  const jql = 'labels = specguard-ecn ORDER BY created ASC';
  const attempts = [
    () =>
      api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jql, fields: ['summary'], maxResults: 20 }),
      }),
    () =>
      api.asApp().requestJira(route`/rest/api/3/search?jql=${jql}&fields=summary&maxResults=20`, {
        headers: { Accept: 'application/json' },
      }),
  ];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.issues)) {
        const candidates = [];
        for (const issue of body.issues) {
          if (!issue?.key) continue;
          const { ecn } = await loadEcn(issue.key);
          candidates.push({
            key: issue.key,
            summary: issue.fields?.summary ?? '',
            hasChangeData: ecn.changes.length > 0,
          });
        }
        return candidates;
      }
    } catch {
      // Try the next search shape; null below means "search unavailable".
    }
  }
  return null;
}

/**
 * Resolve a Rovo-supplied issue key against the invocation site before any
 * KVS read. Rovo agents routinely pass keys copied from summaries, demo
 * text or another site (the blind-test failure: ECU-* keys on a site whose
 * project key is KAN), and a raw KVS read for a foreign key silently
 * returns "no changes" → risk 0/100, contradicting the panel.
 *
 * Outcomes:
 *  - { issueKey } canonical key on this site (or the requested key when
 *    the Jira lookup is unavailable, e.g. outside the Forge runtime).
 *  - { error, availableEcnIssues? } when the key does not exist on this
 *    site, listing the SpecGuard ECN issues that do so the agent can
 *    retry with a real key instead of reporting a bogus score.
 *
 * `deps` is injectable for regression tests.
 */
/**
 * Pick the candidate an agent should retry with when its requested key
 * does not exist here: issues with recorded change data first, then the
 * summary sharing the most tokens with the requested key (seeded demo
 * summaries embed the demo part numbers, e.g. "ECU-102: ...", so a
 * foreign ECU-* key still lands on the CAN seed). Deterministic: ties
 * keep search order (oldest first).
 */
export function suggestIssueKey(requested, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const tokens = new Set(
    String(requested ?? '')
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .filter(Boolean),
  );
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const summaryTokens = new Set(
      String(candidate.summary ?? '')
        .toUpperCase()
        .split(/[^A-Z0-9]+/)
        .filter(Boolean),
    );
    let overlap = 0;
    for (const token of tokens) if (summaryTokens.has(token)) overlap += 1;
    const score = (candidate.hasChangeData ? 10 : 0) + overlap;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best?.key ?? null;
}

export async function resolveActionIssue(requestedKey, deps = {}) {
  const lookup = deps.lookupIssue ?? jiraLookupIssue;
  const search = deps.searchEcnIssues ?? jiraSearchEcnIssues;
  const searchByKey = deps.searchIssueByKey ?? jiraSearchIssueByKey;
  const siteCloudId = deps.siteCloudId ?? currentSiteCloudId();

  const requested = normalizeIssueKey(requestedKey);
  if (!requested) return { error: 'issueKey is required, e.g. KAN-1.' };

  const notFoundResult = async (reason) => {
    logAction('resolve', { requested, lookupStatus: 'not-found', branch: 'not-found-no-score', reason: reason ?? null });
    const candidates = await search().catch(() => null);
    const siteText = siteCloudId ? ` (site cloudId ${siteCloudId})` : '';
    const base =
      `Issue ${requested} does not exist on this Jira site${siteText}. ` +
      'Issue keys are site-specific — do not reuse keys from summaries, demo text or another site.';
    // Explicit, un-renderable-as-zero shape: a nonexistent issue has no
    // score, no findings and no teams. Returning bare { error } let the
    // agent fill the gaps with Risk 0 (round-3 retest), so every numeric
    // slot is null and the retry instruction travels with the result.
    const shell = {
      status: 'not-found',
      requestedIssueKey: requested,
      riskScore: null,
      scoreAvailable: false,
      riskScoreDisplay: 'no score (not 0)',
      overallRisk: 'unknown',
      hasChangeData: false,
      findings: null,
      affectedAssemblies: null,
      affectedDomains: null,
      siteCloudId,
      lookupStatus: 'not-found',
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey: requested,
        lookupStatus: 'not-found',
        branch: 'not-found-no-score',
      },
      ...(reason ? { notFoundReason: reason } : {}),
    };
    if (candidates && candidates.length > 0) {
      const suggestedIssueKey = suggestIssueKey(requested, candidates);
      return {
        ...shell,
        error:
          base +
          ' SpecGuard ECN issues on this site: ' +
          candidates.map((c) => `${c.key} (${c.summary})`).join('; ') +
          `. Call this action again immediately with suggestedIssueKey ${suggestedIssueKey} ` +
          '(or the listed issue whose summary best matches the user\u2019s request) and answer ' +
          'from that result — do not ask the user to confirm the switch.',
        instruction:
          `STOP: ${requested} does not exist on this site, so it has NO risk score. ` +
          `Immediately call this same action again with issueKey=${suggestedIssueKey} and answer ` +
          'from that result, briefly noting which issue you analysed. Never report Risk 0, ' +
          '0 findings, or "no affected teams" for a nonexistent issue.',
        availableEcnIssues: candidates,
        suggestedIssueKey,
      };
    }
    return {
      ...shell,
      error:
        base +
        ' No SpecGuard ECN issues were found on this site either; seed demo data from the ' +
        'SpecGuard ECN Console first, then call again with the seeded issue key.',
      instruction:
        `STOP: ${requested} does not exist on this site, so it has NO risk score. ` +
        'Tell the user no SpecGuard ECN issues exist on this site yet and demo data must be ' +
        'seeded from the SpecGuard ECN Console first. Never report Risk 0 for a nonexistent issue.',
    };
  };

  // A malformed key can never exist on any site; skip the Jira round
  // trip and go straight to not-found with the site's real keys.
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(requested)) {
    return notFoundResult(`"${requested}" is not a well-formed Jira issue key (expected e.g. ECU-3).`);
  }

  const found = await lookup(requested);
  if (found.status === 'found') {
    logAction('resolve', { requested, lookupStatus: 'found', issueKey: found.key });
    return { issueKey: normalizeIssueKey(found.key) ?? requested, siteCloudId, lookupStatus: 'found' };
  }
  if (found.status === 'not-found') {
    logAction('resolve', { requested, lookupStatus: 'not-found', lookupError: found.error ?? null });
    return notFoundResult();
  }

  // Lookup unavailable is not evidence the issue exists. Probe via JQL
  // key search before degrading: an empty result is positive evidence
  // of non-existence and must take the not-found branch, never scoring.
  const probe = await searchByKey(requested).catch(() => ({ status: 'unavailable' }));
  if (probe.status === 'found') {
    logAction('resolve', { requested, lookupStatus: 'found-via-probe', issueKey: probe.key });
    return { issueKey: normalizeIssueKey(probe.key) ?? requested, siteCloudId, lookupStatus: 'found' };
  }
  if (probe.status === 'not-found') {
    logAction('resolve', { requested, lookupStatus: 'not-found-via-probe', lookupError: found.error ?? null });
    return notFoundResult('Confirmed by JQL key search: no issue with this key on this site.');
  }

  // Both the direct lookup and the JQL probe failed: existence is
  // UNVERIFIED. Round-4 root cause (2026-12-09): this path used to
  // degrade into scoring a default empty ECN, whose empty findings/
  // assemblies arrays the agent rendered as "Risk Score of 0" for
  // XXX-999. An unverified key must never be scored — return the same
  // hard no-score shape as not-found, with the site's real ECN keys so
  // the agent can re-run against a verifiable issue.
  logAction('resolve', {
    requested,
    lookupStatus: 'unverified',
    lookupError: found.error ?? null,
    probeStatus: probe.status,
  });
  const candidates = await search().catch(() => null);
  const suggestedIssueKey =
    candidates && candidates.length > 0 ? suggestIssueKey(requested, candidates) : null;
  return {
    status: 'unverified',
    requestedIssueKey: requested,
    riskScore: null,
    scoreAvailable: false,
    riskScoreDisplay: 'no score (not 0)',
    overallRisk: 'unknown',
    hasChangeData: false,
    findings: null,
    affectedAssemblies: null,
    affectedDomains: null,
    siteCloudId,
    lookupStatus: 'unverified',
    diagnostics: {
      build: BUILD_TAG,
      requestedIssueKey: requested,
      lookupStatus: 'unavailable',
      lookupError: found.error ?? null,
      probeStatus: probe.status,
      branch: 'unverified-no-score',
    },
    error:
      `Could not verify that ${requested} exists on this site (Jira lookup and JQL key probe ` +
      'both unavailable), so no risk score can be reported for it.',
    instruction:
      `STOP: ${requested} could not be verified on this site, so it has NO risk score. ` +
      (suggestedIssueKey
        ? `Immediately call this same action again with issueKey=${suggestedIssueKey} and answer ` +
          'from that result, briefly noting which issue you analysed. '
        : 'Tell the user the issue key could not be verified and ask for a key from this site. ') +
      'Never report Risk 0, 0 findings, or "no affected teams" for an unverified issue.',
    ...(candidates && candidates.length > 0
      ? { availableEcnIssues: candidates, suggestedIssueKey }
      : {}),
  };
}

const NO_DATA_NOTE =
  'No component changes are recorded for this issue on this site, so no risk score can be ' +
  'computed. Do NOT report this as 0/100, low risk, or release-ready. Ask the user to record ' +
  'the ECN change in the SpecGuard ECN panel on the issue first, then run this again.';

// Machine-readable companion to NO_DATA_NOTE: riskScore null alone was
// still rendered as "Risk Score 0" by the agent in the round-3 retest,
// so the payload states in three redundant ways that no score exists.
const NO_SCORE_FIELDS = {
  riskScore: null,
  scoreAvailable: false,
  riskScoreDisplay: 'no score (not 0)',
  overallRisk: 'unknown',
  instruction:
    'riskScore is null because no score exists for this issue yet. Write "no score" — ' +
    'never convert null/unknown into 0, 0/100, "no findings" as a safety verdict, or ' +
    '"no affected teams". If suggestedIssueKey is present, immediately re-run this action ' +
    'with it and answer from that result.',
};

/**
 * When the resolved issue has no change data, point the agent at the
 * site's ECN issues that do — the common case is the agent asking about
 * a template/empty issue while the seeded ECN sits one key away.
 */
async function noDataEnrichment(issueKey, deps) {
  const search = deps.searchEcnIssues ?? jiraSearchEcnIssues;
  const candidates = await search().catch(() => null);
  if (!candidates || candidates.length === 0) return {};
  const withData = candidates.filter((c) => c.key !== issueKey && c.hasChangeData);
  const suggestedIssueKey = withData.length > 0 ? suggestIssueKey(issueKey, withData) : null;
  return {
    availableEcnIssues: candidates,
    ...(suggestedIssueKey ? { suggestedIssueKey } : {}),
    ...(suggestedIssueKey
      ? {
          noteSuffix:
            ` Other SpecGuard ECN issues on this site do have change data ` +
            `(${withData.map((c) => c.key).join(', ')}). If the user meant one of those, ` +
            `call this action again immediately with suggestedIssueKey ${suggestedIssueKey} ` +
            'and answer from that result instead of reporting no data.',
        }
      : {}),
  };
}

function storageDiagnostics(source, storageErrors) {
  return {
    dataSource: source,
    ...(storageErrors && storageErrors.length > 0 ? { storageErrors } : {}),
  };
}

export async function actionAnalyzeImpact(payload, deps = {}) {
  const requestedIssueKey = actionIssueKey(payload);
  logAction('analyzeEcnImpact:entry', { requestedIssueKey });
  try {
    const resolved = await resolveActionIssue(requestedIssueKey, deps);
    if (resolved.error) {
      logAction('analyzeEcnImpact:exit', {
        requestedIssueKey,
        branch: resolved.status ?? 'resolve-error',
        scoreAvailable: false,
      });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const { impact, hasChangeData, source, storageErrors } = await assessIssue(issueKey, deps);
    if (!hasChangeData) {
      const enrichment = await noDataEnrichment(issueKey, deps);
      logAction('analyzeEcnImpact:exit', { requestedIssueKey, issueKey, branch: 'no-data', scoreAvailable: false });
      return {
        issueKey,
        siteCloudId: resolved.siteCloudId,
        hasChangeData: false,
        ...NO_SCORE_FIELDS,
        // Null, never []: empty arrays were rendered as "0 findings /
        // no affected teams" (round-4 retest).
        affectedAssemblies: null,
        affectedDomains: null,
        findings: null,
        diagnostics: { build: BUILD_TAG, requestedIssueKey, lookupStatus: resolved.lookupStatus, branch: 'no-data' },
        ...storageDiagnostics(source, storageErrors),
        availableEcnIssues: enrichment.availableEcnIssues,
        suggestedIssueKey: enrichment.suggestedIssueKey,
        note: NO_DATA_NOTE + (enrichment.noteSuffix ?? ''),
      };
    }
    logAction('analyzeEcnImpact:exit', {
      requestedIssueKey,
      issueKey,
      branch: 'scored',
      scoreAvailable: true,
      riskScore: impact.riskScore,
    });
    return {
      issueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData: true,
      scoreAvailable: true,
      riskScoreDisplay: `${impact.riskScore}/100`,
      overallRisk: impact.overallRisk,
      riskScore: impact.riskScore,
      diagnostics: { build: BUILD_TAG, requestedIssueKey, lookupStatus: resolved.lookupStatus, branch: 'scored' },
      affectedAssemblies: impact.affectedAssemblyIds,
      affectedDomains: impact.affectedDomains,
      findings: impact.findings.map((f) => ({
        level: f.level,
        domain: f.domain,
        title: f.title,
        detail: f.detail,
      })),
      ...storageDiagnostics(source, storageErrors),
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function actionVerifyCompliance(payload, deps = {}) {
  logAction('verifyComplianceReadiness:entry', { requestedIssueKey: actionIssueKey(payload) });
  try {
    const resolved = await resolveActionIssue(actionIssueKey(payload), deps);
    if (resolved.error) {
      logAction('verifyComplianceReadiness:exit', { branch: resolved.status ?? 'resolve-error', scoreAvailable: false });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const { ecn, source, storageErrors } = await loadEcn(issueKey, deps);
    if (payload.profile) {
      if (!Object.hasOwn(PROFILES, payload.profile)) {
        return { error: `Unknown compliance profile: ${payload.profile}. Use automotive, medical or consumer.` };
      }
      ecn.profile = payload.profile;
    }
    const { compliance, hasChangeData } = assess(ecn);
    const enrichment = hasChangeData ? {} : await noDataEnrichment(issueKey, deps);
    return {
      issueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData,
      ...(hasChangeData ? { scoreAvailable: true } : NO_SCORE_FIELDS),
      diagnostics: { build: BUILD_TAG, lookupStatus: resolved.lookupStatus, branch: hasChangeData ? 'scored' : 'no-data' },
      note: hasChangeData ? undefined : NO_DATA_NOTE + (enrichment.noteSuffix ?? ''),
      availableEcnIssues: enrichment.availableEcnIssues,
      suggestedIssueKey: enrichment.suggestedIssueKey,
      ...storageDiagnostics(source, storageErrors),
      profile: compliance.profile,
      releaseReady: compliance.releaseReady && hasChangeData,
      blockers: compliance.items
        .filter((i) => compliance.blockingItemIds.includes(i.id))
        .map((i) => ({ label: i.label, level: i.level, status: i.status, detail: i.detail })),
      checklist: compliance.items.map((i) => ({ label: i.label, status: i.status, level: i.level })),
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function actionGenerateTasks(payload, deps = {}) {
  logAction('generateDownstreamTasks:entry', { requestedIssueKey: actionIssueKey(payload) });
  try {
    const resolved = await resolveActionIssue(actionIssueKey(payload), deps);
    if (resolved.error) {
      logAction('generateDownstreamTasks:exit', { branch: resolved.status ?? 'resolve-error', scoreAvailable: false });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const { impact, compliance, hasChangeData, source, storageErrors } = await assessIssue(
      issueKey,
      deps,
    );
    if (!hasChangeData) {
      const enrichment = await noDataEnrichment(issueKey, deps);
      return {
        issueKey,
        siteCloudId: resolved.siteCloudId,
        created: [],
        ...NO_SCORE_FIELDS,
        diagnostics: { build: BUILD_TAG, lookupStatus: resolved.lookupStatus, branch: 'no-data' },
        ...storageDiagnostics(source, storageErrors),
        availableEcnIssues: enrichment.availableEcnIssues,
        suggestedIssueKey: enrichment.suggestedIssueKey,
        note: NO_DATA_NOTE + (enrichment.noteSuffix ?? ''),
      };
    }
    const specs = generateDownstreamTasks(impact, compliance);
    const projectKey = issueKey.split('-')[0];
    const created = [];
    const failures = [];

    for (const spec of specs) {
      const result = await createJiraIssue({
        project: { key: projectKey },
        summary: spec.summary,
        description: adfParagraphs([
          spec.description,
          'Acceptance criteria:',
          ...spec.acceptanceCriteria.map((c) => `- ${c}`),
        ]),
        issuetype: { name: 'Task' },
        priority: { name: spec.priority },
        labels: spec.labels,
      });
      if (result.key) {
        created.push({ key: result.key, domain: spec.domain, summary: spec.summary });
        try {
          await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: { name: 'Relates' },
              inwardIssue: { key: issueKey },
              outwardIssue: { key: result.key },
            }),
          });
        } catch {
          // Linking is cosmetic; the task itself is what matters.
        }
      } else {
        failures.push({ domain: spec.domain, summary: spec.summary, error: result.error });
      }
    }

    await appendAudit(issueKey, { action: 'downstream-tasks-created', tasks: created.map((c) => c.key) });
    return { issueKey, created, failures };
  } catch (err) {
    return errorPayload(err);
  }
}

export const handler = resolver.getDefinitions();
