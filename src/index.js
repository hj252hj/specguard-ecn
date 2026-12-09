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

async function loadEcn(issueKey) {
  if (!issueKey) return { ecn: defaultEcn(), droppedChangeIds: [] };
  let stored;
  try {
    stored = await kvs.get(ecnKey(issueKey));
  } catch {
    stored = undefined;
  }
  return normalizeEcn(stored);
}

async function saveEcn(issueKey, ecn) {
  await kvs.set(ecnKey(issueKey), ecn);
}

async function appendAudit(issueKey, entry) {
  try {
    const log = (await kvs.get(auditKey(issueKey))) ?? [];
    log.push({ ...entry, at: new Date().toISOString() });
    await kvs.set(auditKey(issueKey), log);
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
async function assessIssue(issueKey) {
  const { ecn, droppedChangeIds } = await loadEcn(issueKey);
  const { impact, compliance, hasChangeData } = assess(ecn);
  return { ecn, impact, compliance, hasChangeData, droppedChangeIds };
}

function errorPayload(err) {
  return { error: err instanceof Error ? err.message : String(err) };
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
    const { ecn, impact, compliance, hasChangeData, droppedChangeIds } = await assessIssue(issueKey);
    const audit = (await kvs.get(auditKey(issueKey)).catch(() => null)) ?? [];
    return {
      issueKey,
      ecn,
      impact,
      compliance,
      hasChangeData,
      droppedChangeIds,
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
    await saveEcn(issueKey, ecn);
    await appendAudit(issueKey, { action: 'profile-changed', profile: payload.profile });
    return { ecn, ...assess(ecn) };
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
    await saveEcn(issueKey, ecn);
    await appendAudit(issueKey, {
      action: 'manual-item-confirmed',
      ruleId: payload.ruleId,
      by: context.accountId,
    });
    return { ecn, ...assess(ecn) };
  } catch (err) {
    return errorPayload(err);
  }
});

resolver.define('applyDemoChange', async ({ payload, context }) => {
  try {
    const issueKey = context.extension.issue.key;
    const { ecn } = await loadEcn(issueKey);
    ecn.changes = payload.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
    await saveEcn(issueKey, ecn);
    await appendAudit(issueKey, { action: 'demo-change-applied', variant: payload.variant });
    return { ecn, ...assess(ecn) };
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
      await saveEcn(result.key, ecn);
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
 * Look an issue up on the invocation site.
 * Returns { status: 'found', key, summary } with the site's canonical key,
 * { status: 'not-found' } when Jira says the key does not exist here, or
 * { status: 'unavailable' } when the lookup itself could not run (outside
 * the Forge runtime, network fault) so callers can degrade gracefully.
 */
async function jiraLookupIssue(issueKey) {
  try {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,labels`,
      { headers: { Accept: 'application/json' } },
    );
    if (res.status === 404) return { status: 'not-found' };
    const body = await res.json().catch(() => null);
    if (res.ok && body?.key) {
      return { status: 'found', key: body.key, summary: body.fields?.summary ?? '' };
    }
    return { status: 'unavailable', error: jiraErrorText(body) };
  } catch (err) {
    return { status: 'unavailable', error: err instanceof Error ? err.message : String(err) };
  }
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
export async function resolveActionIssue(requestedKey, deps = {}) {
  const lookup = deps.lookupIssue ?? jiraLookupIssue;
  const search = deps.searchEcnIssues ?? jiraSearchEcnIssues;
  const siteCloudId = deps.siteCloudId ?? currentSiteCloudId();

  const requested = normalizeIssueKey(requestedKey);
  if (!requested) return { error: 'issueKey is required, e.g. KAN-1.' };

  const found = await lookup(requested);
  if (found.status === 'found') {
    return { issueKey: normalizeIssueKey(found.key) ?? requested, siteCloudId, lookupStatus: 'found' };
  }
  if (found.status === 'unavailable') {
    return { issueKey: requested, siteCloudId, lookupStatus: 'unavailable' };
  }

  const candidates = await search().catch(() => null);
  const siteText = siteCloudId ? ` (site cloudId ${siteCloudId})` : '';
  const base =
    `Issue ${requested} does not exist on this Jira site${siteText}. ` +
    'Issue keys are site-specific — do not reuse keys from summaries, demo text or another site.';
  if (candidates && candidates.length > 0) {
    return {
      error:
        base +
        ' SpecGuard ECN issues on this site: ' +
        candidates.map((c) => `${c.key} (${c.summary})`).join('; ') +
        '. Call again with one of these keys.',
      availableEcnIssues: candidates,
      siteCloudId,
      lookupStatus: 'not-found',
    };
  }
  return {
    error:
      base +
      ' No SpecGuard ECN issues were found on this site either; seed demo data from the ' +
      'SpecGuard ECN Console first, then call again with the seeded issue key.',
    siteCloudId,
    lookupStatus: 'not-found',
  };
}

const NO_DATA_NOTE =
  'No component changes are recorded for this issue on this site, so no risk score can be ' +
  'computed. Do NOT report this as 0/100, low risk, or release-ready. Ask the user to record ' +
  'the ECN change in the SpecGuard ECN panel on the issue first, then run this again.';

export async function actionAnalyzeImpact(payload) {
  try {
    const resolved = await resolveActionIssue(actionIssueKey(payload));
    if (resolved.error) return resolved;
    const issueKey = resolved.issueKey;
    const { impact, hasChangeData } = await assessIssue(issueKey);
    if (!hasChangeData) {
      return {
        issueKey,
        siteCloudId: resolved.siteCloudId,
        hasChangeData: false,
        riskScore: null,
        overallRisk: 'unknown',
        affectedAssemblies: [],
        affectedDomains: [],
        findings: [],
        note: NO_DATA_NOTE,
      };
    }
    return {
      issueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData: true,
      overallRisk: impact.overallRisk,
      riskScore: impact.riskScore,
      affectedAssemblies: impact.affectedAssemblyIds,
      affectedDomains: impact.affectedDomains,
      findings: impact.findings.map((f) => ({
        level: f.level,
        domain: f.domain,
        title: f.title,
        detail: f.detail,
      })),
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function actionVerifyCompliance(payload) {
  try {
    const resolved = await resolveActionIssue(actionIssueKey(payload));
    if (resolved.error) return resolved;
    const issueKey = resolved.issueKey;
    const { ecn } = await loadEcn(issueKey);
    if (payload.profile) {
      if (!Object.hasOwn(PROFILES, payload.profile)) {
        return { error: `Unknown compliance profile: ${payload.profile}. Use automotive, medical or consumer.` };
      }
      ecn.profile = payload.profile;
    }
    const { compliance, hasChangeData } = assess(ecn);
    return {
      issueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData,
      note: hasChangeData ? undefined : NO_DATA_NOTE,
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

export async function actionGenerateTasks(payload) {
  try {
    const resolved = await resolveActionIssue(actionIssueKey(payload));
    if (resolved.error) return resolved;
    const issueKey = resolved.issueKey;
    const { impact, compliance, hasChangeData } = await assessIssue(issueKey);
    if (!hasChangeData) {
      return {
        issueKey,
        siteCloudId: resolved.siteCloudId,
        created: [],
        note: NO_DATA_NOTE,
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
