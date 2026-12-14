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

import { createHash } from 'node:crypto';
import ResolverImport from '@forge/resolver';
import api, { route, getAppContext } from '@forge/api';
import { kvs } from '@forge/kvs';

import { analyzeImpact, sanitizeChanges } from '../dist/engine/bom-graph.js';
import { evaluateCompliance, PROFILES } from '../dist/engine/compliance.js';
import { generateDownstreamTasks } from '../dist/engine/tasks.js';
import { DEMO_BOM, DEMO_CHANGE_CAN_SWAP, DEMO_CHANGE_LDO_SECOND_SOURCE } from '../dist/engine/seed-data.js';

const Resolver = [ResolverImport, ResolverImport?.default, ResolverImport?.default?.default]
  .find((candidate) => typeof candidate === 'function');
if (!Resolver) {
  throw new Error('SpecGuard: could not resolve the @forge/resolver Resolver class');
}

const resolver = new Resolver();

const ecnKey = (issueKey) => `ecn:${issueKey}`;
const auditKey = (issueKey) => `audit:${issueKey}`;

const ECN_PROPERTY_KEY = 'specguard-ecn';
const AUDIT_PROPERTY_KEY = 'specguard-audit';
export const AUDIT_CAP = 50;
// Jira issue-property values are capped at 32KB; stay safely under it in UTF-8 bytes.
const PROPERTY_MAX_BYTES = 30000;

export const BUILD_TAG = 'r6-2026-12-14';

// ---------------------------------------------------------------------------
// Professional approval roles & version-bound manual sign-off rules
// ---------------------------------------------------------------------------

export const APPROVER_ROLE_LABELS = {
  'emc-regulatory': 'EMC / RF Regulatory Engineer',
  'functional-safety': 'Functional Safety Engineer (ISO 26262)',
  'quality-regulatory': 'Quality & Regulatory Assurance Lead',
  'compliance-lead': 'Chief Compliance Officer / Project Admin',
};

export const MANUAL_RULE_ROLES = {
  'iso26262-asil': ['functional-safety', 'compliance-lead'],
  ppap: ['quality-regulatory', 'compliance-lead'],
  'emc-cispr25': ['emc-regulatory', 'compliance-lead'],
  'iec60601-safety': ['quality-regulatory', 'compliance-lead'],
  'iso14971-risk': ['quality-regulatory', 'compliance-lead'],
  'dhf-traceability': ['quality-regulatory', 'compliance-lead'],
  'fcc-ce': ['emc-regulatory', 'compliance-lead'],
  'battery-un383': ['quality-regulatory', 'emc-regulatory', 'compliance-lead'],
};

export function isRoleAuthorizedForRule(ruleId, approverRole) {
  const allowed = MANUAL_RULE_ROLES[ruleId];
  return Array.isArray(allowed) && allowed.includes(approverRole);
}

export function computeChangeFingerprint(bom, changes) {
  const canonical = JSON.stringify({
    components: (bom?.components ?? []).map((c) => ({ id: c.id, mpn: c.mpn, category: c.category, attrs: c.attrs })),
    bomLines: bom?.bomLines ?? [],
    nets: bom?.nets ?? [],
    changes: (changes ?? []).map((ch) => ({
      componentId: ch.componentId,
      newMpn: ch.newMpn ?? null,
      newAttrs: ch.newAttrs ?? {},
    })),
  });
  return 'sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function logAction(action, fields) {
  try {
    console.log(JSON.stringify({ specguard: action, build: BUILD_TAG, ...fields }));
  } catch {
    // Logging must never break an action.
  }
}

// ---------------------------------------------------------------------------
// Storage & Jira permission primitives
// ---------------------------------------------------------------------------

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

/**
 * Verify invoking user's Jira permissions on `issueKey` via `/rest/api/3/mypermissions`
 * (requires only `read:jira-work`). Fails closed when the user lacks required permissions.
 */
async function jiraVerifyUserPermissions(issueKey) {
  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=BROWSE_PROJECTS,EDIT_ISSUES,TRANSITION_ISSUES,RESOLVE_ISSUES,ADMINISTER_PROJECTS`,
      { headers: { Accept: 'application/json' } },
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.permissions) {
      return { ok: false, permissions: [], error: jiraErrorText(body) };
    }
    const granted = Object.entries(body.permissions)
      .filter(([, meta]) => Boolean(meta?.havePermission))
      .map(([perm]) => perm);
    return { ok: true, permissions: granted };
  } catch (err) {
    return { ok: false, permissions: [], error: errText(err) };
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
  const changes = [];
  return {
    bom: DEMO_BOM,
    changes,
    profile: 'automotive',
    changeRevision: 0,
    changeFingerprint: computeChangeFingerprint(DEMO_BOM, changes),
    manualSignoffs: [],
    confirmedManualIds: [],
  };
}

// Keep in sync with the Component['category'] union in src/engine/types.ts.
const VALID_CATEGORIES = new Set([
  'mcu',
  'transceiver',
  'power',
  'sensor',
  'memory',
  'passive',
  'other',
]);
const VALID_TEMP_GRADES = new Set(['commercial', 'industrial', 'automotive']);
const VALID_LIFECYCLES = new Set(['active', 'nrnd', 'eol']);

function validateBomIntegrity(bom) {
  const errors = [];
  if (!bom || typeof bom !== 'object' || Array.isArray(bom)) {
    return ['stored BOM is missing or not an object'];
  }
  if (!Array.isArray(bom.components) || bom.components.length === 0) {
    errors.push('stored BOM must contain a non-empty components array');
  }
  if (!Array.isArray(bom.assemblies)) errors.push('stored BOM is missing assemblies array');
  if (!Array.isArray(bom.bomLines)) errors.push('stored BOM is missing bomLines array');
  if (!Array.isArray(bom.nets)) errors.push('stored BOM is missing nets array');
  if (errors.length > 0) return errors;

  for (const comp of bom.components) {
    if (
      !comp ||
      typeof comp !== 'object' ||
      typeof comp.id !== 'string' ||
      !comp.id ||
      typeof comp.mpn !== 'string' ||
      typeof comp.name !== 'string' ||
      !VALID_CATEGORIES.has(comp.category) ||
      !comp.attrs ||
      typeof comp.attrs !== 'object'
    ) {
      errors.push(`stored BOM contains malformed component entry (${String(comp?.id ?? 'unknown')})`);
      break;
    }
    const a = comp.attrs;
    if (
      typeof a.rohs !== 'boolean' ||
      typeof a.reach !== 'boolean' ||
      typeof a.aecQ100 !== 'boolean' ||
      !VALID_TEMP_GRADES.has(a.tempGrade) ||
      !VALID_LIFECYCLES.has(a.lifecycle) ||
      !Array.isArray(a.busAddresses) ||
      !Array.isArray(a.interfaces)
    ) {
      errors.push(`stored BOM component ${comp.id} has invalid attribute types`);
      break;
    }
  }
  return errors;
}

/**
 * Normalise a stored ECN record while preserving strict fail-closed diagnostics:
 * any structural corruption is recorded in `integrityErrors`, any dropped
 * component changes are recorded in `droppedChangeIds`, and only version-bound,
 * self-declared (attested) sign-offs matching the current `changeFingerprint` & `changeRevision`
 * remain active in `confirmedManualIds`.
 */
export function normalizeEcn(stored, options = {}) {
  const fromStorage = Boolean(options.fromStorage);
  const base = defaultEcn();
  const integrityErrors = [];

  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    if (fromStorage) integrityErrors.push('stored ECN record is malformed (not a valid object)');
    return { ecn: base, droppedChangeIds: [], integrityErrors };
  }

  let bom = base.bom;
  if ('bom' in stored && stored.bom !== undefined) {
    const bomErrors = validateBomIntegrity(stored.bom);
    if (bomErrors.length === 0) {
      bom = stored.bom;
    } else {
      integrityErrors.push(...bomErrors);
    }
  } else if (fromStorage) {
    integrityErrors.push('stored ECN record is missing BOM definition');
  }

  if (fromStorage && !Array.isArray(stored.changes)) {
    integrityErrors.push('stored ECN changes field is missing or not an array');
  }
  const { changes, droppedIds } = sanitizeChanges(bom, stored.changes);

  let profile = base.profile;
  if (Object.hasOwn(PROFILES, stored.profile)) {
    profile = stored.profile;
  } else if (fromStorage && stored.profile !== undefined) {
    integrityErrors.push(`stored compliance profile "${String(stored.profile)}" is invalid`);
  }

  const changeRevision =
    changes.length === 0
      ? 0
      : Number.isInteger(stored.changeRevision) && stored.changeRevision > 0
        ? stored.changeRevision
        : 1;
  const changeFingerprint = computeChangeFingerprint(bom, changes);

  const rawSignoffs = Array.isArray(stored.manualSignoffs) ? stored.manualSignoffs : [];
  const manualSignoffs = [];
  if (changes.length > 0) {
    const seenRules = new Set();
    for (const entry of rawSignoffs) {
      if (!entry || typeof entry !== 'object') continue;
      const { ruleId, approverRole, accountId, changeFingerprint: fp, changeRevision: rev } = entry;
      if (
        typeof ruleId !== 'string' ||
        seenRules.has(ruleId) ||
        typeof accountId !== 'string' ||
        accountId.trim().length === 0 ||
        typeof approverRole !== 'string' ||
        !isRoleAuthorizedForRule(ruleId, approverRole) ||
        fp !== changeFingerprint ||
        rev !== changeRevision
      ) {
        continue;
      }
      seenRules.add(ruleId);
      manualSignoffs.push({
        ruleId,
        approverRole,
        approverRoleLabel: APPROVER_ROLE_LABELS[approverRole] ?? approverRole,
        accountId,
        verifiedPermissions: Array.isArray(entry.verifiedPermissions) ? entry.verifiedPermissions : [],
        changeRevision,
        changeFingerprint,
        confirmedAt: typeof entry.confirmedAt === 'string' ? entry.confirmedAt : '',
      });
    }
  }
  const confirmedManualIds = manualSignoffs.map((s) => s.ruleId);

  return {
    ecn: {
      bom,
      changes,
      profile,
      changeRevision,
      changeFingerprint,
      manualSignoffs,
      confirmedManualIds,
    },
    droppedChangeIds: droppedIds,
    integrityErrors,
  };
}

export async function loadEcn(issueKey, deps = {}) {
  const d = storageDeps(deps);
  const storageErrors = [];
  if (!issueKey) {
    return {
      ecn: defaultEcn(),
      droppedChangeIds: [],
      integrityErrors: ['issueKey is missing'],
      source: 'default',
      storageErrors,
    };
  }

  const prop = await d
    .propertyGet(issueKey, ECN_PROPERTY_KEY)
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  if (prop.status === 'found') {
    const { ecn, droppedChangeIds, integrityErrors } = normalizeEcn(prop.value, { fromStorage: true });
    return { ecn, droppedChangeIds, integrityErrors, source: 'issue-property', storageErrors };
  }
  if (prop.status === 'unavailable') {
    storageErrors.push(`issue-property read failed: ${prop.error}`);
  }

  const kv = await d
    .kvsGet(ecnKey(issueKey))
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  if (kv.status === 'found') {
    const { ecn, droppedChangeIds, integrityErrors } = normalizeEcn(kv.value, { fromStorage: true });
    // Only auto-migrate clean legacy records when primary issue-property returned 404 ('missing').
    if (prop.status === 'missing' && integrityErrors.length === 0) {
      const migrated = await d
        .propertySet(issueKey, ECN_PROPERTY_KEY, ecn)
        .catch((err) => ({ status: 'unavailable', error: errText(err) }));
      if (migrated.status !== 'ok') {
        storageErrors.push(`issue-property migration failed: ${migrated.error}`);
      }
    }
    return { ecn, droppedChangeIds, integrityErrors, source: 'kvs', storageErrors };
  }
  if (kv.status === 'unavailable') {
    storageErrors.push(`kvs read failed: ${kv.error}`);
  }

  return {
    ecn: defaultEcn(),
    droppedChangeIds: [],
    integrityErrors: [],
    source: 'default',
    storageErrors,
  };
}

/**
 * Persist an ECN record with primary-store consistency: Jira issue property
 * (`specguard-ecn`) is the authoritative source of truth across UI, validator
 * and Rovo contexts; Forge KVS is mirrored best-effort as secondary cache.
 * Callers MUST reject mutations when `propertyOk === false` so primary storage
 * never lags behind in-memory or KVS state.
 */
export async function saveEcn(issueKey, ecn, deps = {}) {
  const d = storageDeps(deps);
  const errors = [];

  let propertyOk = false;
  const serialized = JSON.stringify(ecn) ?? '';
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > PROPERTY_MAX_BYTES) {
    errors.push(
      `issue-property write skipped: record is ${byteLength} UTF-8 bytes, over the ${PROPERTY_MAX_BYTES}-byte budget`,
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
      'SpecGuard could not persist the ECN record to authoritative Jira issue storage (' +
      saveResult.errors.join('; ') +
      '). The change was not saved; retry, and if it persists check the app logs (forge logs).',
  };
}

function mergeWarnings(...warnings) {
  const active = warnings.filter((w) => typeof w === 'string' && w.length > 0);
  return active.length > 0 ? active.join(' | ') : undefined;
}

function storageWarning(saveResult) {
  return saveResult.errors.length > 0
    ? `Saved to primary issue property with a secondary cache warning: ${saveResult.errors.join('; ')}`
    : undefined;
}

export async function loadAudit(issueKey, deps = {}) {
  const d = storageDeps(deps);
  const prop = await d
    .propertyGet(issueKey, AUDIT_PROPERTY_KEY)
    .catch(() => ({ status: 'unavailable' }));
  if (prop.status === 'found' && Array.isArray(prop.value)) return prop.value;
  const kv = await d.kvsGet(auditKey(issueKey)).catch(() => ({ status: 'unavailable' }));
  return kv.status === 'found' && Array.isArray(kv.value) ? kv.value : [];
}

/**
 * Append an entry to the issue's rolling operational audit log (retains the
 * latest `AUDIT_CAP` = 50 events per issue). Returns `{ audit, warning }` so
 * UI actions refresh the panel immediately and surface any audit write warning.
 */
export async function appendAudit(issueKey, entry, deps = {}) {
  const d = storageDeps(deps);
  try {
    const log = await loadAudit(issueKey, d);
    const nextEntry = {
      ...entry,
      by: entry?.by ?? 'system',
      at: new Date().toISOString(),
    };
    const capped = [...log, nextEntry].slice(-AUDIT_CAP);
    const warnings = [];
    const propRes = await d
      .propertySet(issueKey, AUDIT_PROPERTY_KEY, capped)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (propRes?.status !== 'ok') {
      warnings.push(`audit issue-property write failed: ${propRes?.error ?? 'unavailable'}`);
    }
    const kvRes = await d
      .kvsSet(auditKey(issueKey), capped)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (kvRes?.status !== 'ok') {
      warnings.push(`audit kvs cache write failed: ${kvRes?.error ?? 'unavailable'}`);
    }
    return {
      audit: capped,
      propertyOk: propRes?.status === 'ok',
      kvsOk: kvRes?.status === 'ok',
      warning: warnings.length > 0 ? `Audit log warning: ${warnings.join('; ')}` : undefined,
    };
  } catch (err) {
    return {
      audit: [],
      propertyOk: false,
      kvsOk: false,
      warning: `Audit log warning: ${errText(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Unified 3-end release gate & scoring contract (Panel + Validator + Rovo)
// ---------------------------------------------------------------------------

export function evaluateReleaseGate({
  impact,
  compliance,
  hasChangeData,
  droppedChangeIds = [],
  storageErrors = [],
  integrityErrors = [],
}) {
  const criticalFindings = (impact?.findings ?? []).filter((f) => f.level === 'critical');
  const complianceBlockers = (compliance?.items ?? []).filter((i) =>
    (compliance?.blockingItemIds ?? []).includes(i.id),
  );

  const storageBlocked = storageErrors.length > 0;
  const integrityBlocked = integrityErrors.length > 0;
  const droppedChangesBlocked = droppedChangeIds.length > 0;
  const noDataBlocked = !hasChangeData;
  const criticalImpactBlocked = criticalFindings.length > 0;
  const complianceBlocked = !compliance?.releaseReady;

  const releaseReady =
    !storageBlocked &&
    !integrityBlocked &&
    !droppedChangesBlocked &&
    !noDataBlocked &&
    !criticalImpactBlocked &&
    !complianceBlocked;

  const blockers = [];
  const blockingReasons = [];
  const validatorMessages = [];

  if (storageBlocked) {
    const detail = storageErrors.join('; ');
    blockers.push({
      source: 'storage',
      level: 'critical',
      status: 'fail',
      label: 'Storage read/sync failure (fail-closed)',
      detail,
    });
    blockingReasons.push(`storage error (${detail})`);
    validatorMessages.push(`Storage error (fail-closed): ${detail}`);
  }

  if (integrityBlocked) {
    const detail = integrityErrors.join('; ');
    blockers.push({
      source: 'integrity',
      level: 'critical',
      status: 'fail',
      label: 'Corrupted or incomplete ECN record (fail-closed)',
      detail,
    });
    blockingReasons.push(`record integrity error (${detail})`);
    validatorMessages.push(`ECN record integrity check failed (fail-closed): ${detail}`);
  }

  if (droppedChangesBlocked) {
    const detail = `Invalid or unknown component change entries were dropped: ${droppedChangeIds.join(', ')}`;
    blockers.push({
      source: 'dropped-changes',
      level: 'critical',
      status: 'fail',
      label: 'Dropped component change entries (fail-closed)',
      detail,
    });
    blockingReasons.push(`${droppedChangeIds.length} invalid/unknown change entry(s) dropped (${droppedChangeIds.join(', ')})`);
    validatorMessages.push(`${detail}. Re-apply a valid ECN scenario before release.`);
  }

  if (noDataBlocked) {
    const detail =
      'No component changes are recorded on this issue yet. Apply a preset ECN scenario in the ' +
      'SpecGuard ECN panel so the blast radius can be evaluated.';
    blockers.push({
      source: 'no-data',
      level: 'critical',
      status: 'fail',
      label: 'No component changes recorded',
      detail,
    });
    blockingReasons.push('no component changes recorded on this issue yet');
    validatorMessages.push(detail);
  }

  if (criticalImpactBlocked) {
    for (const f of criticalFindings) {
      blockers.push({
        id: f.id,
        source: 'impact',
        domain: f.domain,
        level: f.level,
        status: 'fail',
        label: f.title,
        detail: f.detail,
      });
      validatorMessages.push(`Critical: ${f.title}`);
    }
    blockingReasons.push(`${criticalFindings.length} critical impact finding(s) open`);
  }

  if (complianceBlocked) {
    for (const i of complianceBlockers) {
      blockers.push({
        id: i.id,
        source: 'compliance',
        level: i.level,
        status: i.status,
        label: i.label,
        detail: i.detail,
      });
      validatorMessages.push(`${i.label} — ${i.detail}`);
    }
    blockingReasons.push(`${complianceBlockers.length} compliance item(s) blocking release`);
  }

  const scoreTrusted =
    hasChangeData && !storageBlocked && !integrityBlocked && !droppedChangesBlocked;

  return {
    releaseReady,
    blocked: !releaseReady,
    gateStatus: releaseReady ? 'READY' : 'BLOCKED',
    scoreTrusted,
    storageBlocked,
    integrityBlocked,
    droppedChangesBlocked,
    noDataBlocked,
    criticalImpactBlocked,
    complianceBlocked,
    criticalFindings,
    criticalFindingCount: criticalFindings.length,
    blockers,
    blockingReasons,
    validatorMessages,
  };
}

function assess(ecn, meta = {}) {
  const impact = analyzeImpact(ecn.bom, ecn.changes);
  const compliance = evaluateCompliance(ecn.bom, ecn.changes, ecn.profile, ecn.confirmedManualIds);
  const hasChangeData = ecn.changes.length > 0;
  const gate = evaluateReleaseGate({
    impact,
    compliance,
    hasChangeData,
    droppedChangeIds: meta.droppedChangeIds ?? [],
    storageErrors: meta.storageErrors ?? [],
    integrityErrors: meta.integrityErrors ?? [],
  });
  return { impact, compliance, hasChangeData, gate };
}

export async function assessIssue(issueKey, deps = {}) {
  const { ecn, droppedChangeIds, integrityErrors, source, storageErrors } = await loadEcn(
    issueKey,
    deps,
  );
  const { impact, compliance, hasChangeData, gate } = assess(ecn, {
    droppedChangeIds,
    storageErrors,
    integrityErrors,
  });
  return {
    ecn,
    impact,
    compliance,
    hasChangeData,
    droppedChangeIds,
    integrityErrors,
    source,
    storageErrors,
    gate,
  };
}

const NO_SCORE_FIELDS = {
  riskScore: null,
  scoreAvailable: false,
  riskScoreDisplay: 'no score (not 0)',
  overallRisk: 'unknown',
  instruction:
    'riskScore is null because no valid score exists for this issue yet. Write "no score" — ' +
    'never convert null/unknown into 0, 0/100, "no findings" as a safety verdict, or ' +
    '"no affected teams". Always report the exact targetIssueKey explicitly.',
};

function buildUnifiedScoreFields(impact, gate) {
  if (!gate.scoreTrusted) {
    return {
      ...NO_SCORE_FIELDS,
      criticalFindingCount: null,
      releaseReady: false,
      gateStatus: 'BLOCKED',
      blockingReasons: gate.blockingReasons,
    };
  }
  return {
    scoreAvailable: true,
    riskScore: impact.riskScore,
    riskScoreDisplay: `${impact.riskScore}/100`,
    overallRisk: impact.overallRisk,
    criticalFindingCount: gate.criticalFindingCount,
    releaseReady: gate.releaseReady,
    gateStatus: gate.gateStatus,
    blockingReasons: gate.blockingReasons,
  };
}

function errorPayload(err) {
  return {
    ...NO_SCORE_FIELDS,
    releaseReady: false,
    gateStatus: 'BLOCKED',
    error: err instanceof Error ? err.message : String(err),
    diagnostics: { build: BUILD_TAG, branch: 'action-error' },
  };
}

// ---------------------------------------------------------------------------
// Jira REST helpers (projects, issue types, creation, linking)
// ---------------------------------------------------------------------------

function jiraErrorText(body) {
  if (!body || typeof body !== 'object') return 'Jira returned an unreadable response';
  const parts = [];
  if (Array.isArray(body.errorMessages)) parts.push(...body.errorMessages);
  if (body.errors && typeof body.errors === 'object') {
    for (const [field, message] of Object.entries(body.errors)) parts.push(`${field}: ${message}`);
  }
  return parts.length > 0
    ? parts.join('; ')
    : `Jira rejected the request (${JSON.stringify(body).slice(0, 200)})`;
}

async function resolveProjectIssueType(projectKey) {
  for (const identity of ['asUser', 'asApp']) {
    try {
      const res = await api[identity]().requestJira(
        route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
        { headers: { Accept: 'application/json' } },
      );
      const body = await res.json().catch(() => null);
      const list = Array.isArray(body?.issueTypes)
        ? body.issueTypes
        : Array.isArray(body?.values)
          ? body.values
          : null;
      if (res.ok && list && list.length > 0) {
        const standard = list.filter((it) => !it.subtask);
        const taskMatch = standard.find((it) => /^task$/i.test(String(it.name ?? '')));
        const chosen = taskMatch ?? standard[0] ?? list[0];
        if (chosen?.id) return { id: String(chosen.id) };
      }
    } catch {
      // Fall back to name: 'Task' below.
    }
  }
  return { name: 'Task' };
}

async function createJiraIssue(fields) {
  const attemptPost = async (candidateFields) => {
    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: candidateFields }),
    };
    let lastError = 'issue creation failed';
    let lastStatus = 0;
    let lastBody = null;
    for (const identity of ['asUser', 'asApp']) {
      try {
        const res = await api[identity]().requestJira(route`/rest/api/3/issue`, request);
        const body = await res.json().catch(() => null);
        if (res.ok && body?.key) return { key: body.key };
        lastStatus = res.status;
        lastBody = body;
        lastError = jiraErrorText(body);
        if (res.status === 400) break;
      } catch (err) {
        lastError = errText(err);
      }
    }
    return { error: lastError, status: lastStatus, body: lastBody };
  };

  let res = await attemptPost(fields);
  if (res.key) return { key: res.key };

  // Retry once if priority or localized issue type name caused a 400 validation error.
  if (res.status === 400 && res.body?.errors && typeof res.body.errors === 'object') {
    const patched = { ...fields };
    let changed = false;
    if ('priority' in res.body.errors && 'priority' in patched) {
      delete patched.priority;
      changed = true;
    }
    if ('issuetype' in res.body.errors && fields.project?.key) {
      const resolvedType = await resolveProjectIssueType(fields.project.key);
      if (resolvedType.id) {
        patched.issuetype = resolvedType;
        changed = true;
      }
    }
    if (changed) {
      res = await attemptPost(patched);
      if (res.key) return { key: res.key };
    }
  }
  return { error: res.error };
}

async function resolveFallbackLinkTypeName() {
  for (const identity of ['asUser', 'asApp']) {
    try {
      const res = await api[identity]().requestJira(route`/rest/api/3/issueLinkType`, {
        headers: { Accept: 'application/json' },
      });
      const body = await res.json().catch(() => null);
      const types = Array.isArray(body?.issueLinkTypes) ? body.issueLinkTypes : [];
      if (res.ok && types.length > 0) {
        const relates = types.find((t) => /relat/i.test(String(t.name ?? '')));
        return (relates ?? types[0])?.name ?? null;
      }
    } catch {
      // Ignore and let caller surface link error.
    }
  }
  return null;
}

async function linkJiraIssues(inwardKey, outwardKey) {
  const tryLink = async (typeName) => {
    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        type: { name: typeName },
        inwardIssue: { key: inwardKey },
        outwardIssue: { key: outwardKey },
      }),
    };
    let lastError = 'issueLink request failed';
    let lastStatus = 0;
    for (const identity of ['asUser', 'asApp']) {
      try {
        const res = await api[identity]().requestJira(route`/rest/api/3/issueLink`, request);
        if (res.ok) return { linked: true, linkType: typeName };
        lastStatus = res.status;
        const body = await res.json().catch(() => null);
        lastError = jiraErrorText(body);
        if (res.status === 400 || res.status === 404) break;
      } catch (err) {
        lastError = errText(err);
      }
    }
    return { linked: false, status: lastStatus, error: lastError };
  };

  const primary = await tryLink('Relates');
  if (primary.linked) return primary;

  if (primary.status === 400 || primary.status === 404) {
    const fallbackType = await resolveFallbackLinkTypeName();
    if (fallbackType && fallbackType !== 'Relates') {
      const second = await tryLink(fallbackType);
      if (second.linked) return second;
      return { linked: false, error: second.error };
    }
  }
  return { linked: false, error: primary.error };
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
// Authorization helper for UI mutations
// ---------------------------------------------------------------------------

async function requireIssueMutationPermission(issueKey, context, deps, options = {}) {
  const accountId = typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!accountId) {
    return { ok: false, error: 'Authenticated Jira user context (accountId) is required for this action.' };
  }
  const verify = deps?.verifyPermissions ?? jiraVerifyUserPermissions;
  const check = await verify(issueKey);
  if (!check.ok) {
    return {
      ok: false,
      error: `Could not verify your Jira permissions on ${issueKey}${check.error ? ` (${check.error})` : ''}. Action blocked (fail-closed).`,
    };
  }
  const granted = new Set(check.permissions ?? []);
  if (!granted.has('EDIT_ISSUES')) {
    return {
      ok: false,
      error: `Insufficient Jira permission: EDIT_ISSUES is required on ${issueKey} to modify SpecGuard ECN state.`,
    };
  }
  if (options.requireApprovalAuthority) {
    const hasWorkflowAuthority =
      granted.has('TRANSITION_ISSUES') ||
      granted.has('RESOLVE_ISSUES') ||
      granted.has('ADMINISTER_PROJECTS');
    if (!hasWorkflowAuthority) {
      return {
        ok: false,
        error: `Insufficient Jira permission: signing off compliance items requires EDIT_ISSUES plus TRANSITION_ISSUES, RESOLVE_ISSUES, or ADMINISTER_PROJECTS on ${issueKey}.`,
      };
    }
  }
  if (options.requireProjectAdmin && !granted.has('ADMINISTER_PROJECTS')) {
    return {
      ok: false,
      error:
        'Approver role "Chief Compliance Officer / Project Admin" requires Jira ADMINISTER_PROJECTS permission on this project. Select your specific engineering discipline role instead.',
    };
  }
  return { ok: true, accountId, permissions: [...granted] };
}

// ---------------------------------------------------------------------------
// UI resolvers (exported for direct integration testing)
// ---------------------------------------------------------------------------

export async function handleGetAssessment({ context }, deps = {}) {
  try {
    const issueKey = context.extension.issue.key;
    const {
      ecn,
      impact,
      compliance,
      hasChangeData,
      droppedChangeIds,
      integrityErrors,
      source,
      storageErrors,
      gate,
    } = await assessIssue(issueKey, deps);
    const audit = await loadAudit(issueKey, deps);
    return {
      issueKey,
      ecn,
      impact,
      compliance,
      hasChangeData,
      droppedChangeIds,
      integrityErrors,
      dataSource: source,
      storageErrors,
      gate,
      audit,
      profiles: Object.keys(PROFILES),
      approverRoles: APPROVER_ROLE_LABELS,
      manualRuleRoles: MANUAL_RULE_ROLES,
      auditCap: AUDIT_CAP,
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleSetProfile({ payload, context }, deps = {}) {
  try {
    const issueKey = context.extension.issue.key;
    if (!Object.hasOwn(PROFILES, payload?.profile)) {
      return { error: `Unknown compliance profile: ${String(payload?.profile)}` };
    }
    const auth = await requireIssueMutationPermission(issueKey, context, deps);
    if (!auth.ok) return { error: auth.error };

    const { ecn, droppedChangeIds, integrityErrors, storageErrors } = await loadEcn(issueKey, deps);
    // Mutations must never run on top of unreadable or corrupt primary state:
    // the in-memory fallback could otherwise be written back as authoritative.
    if (storageErrors.length > 0 || integrityErrors.length > 0) {
      return {
        error: `Cannot update profile while primary storage is unreadable or record integrity failed (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    ecn.profile = payload.profile;
    const saved = await saveEcn(issueKey, ecn, deps);
    if (!saved.propertyOk) return storageFailureError(saved);

    const auditRes = await appendAudit(
      issueKey,
      { action: 'profile-changed', profile: payload.profile, by: auth.accountId },
      deps,
    );
    const evaluated = assess(ecn, { droppedChangeIds, integrityErrors, storageErrors });
    return {
      ecn,
      ...evaluated,
      droppedChangeIds,
      integrityErrors,
      storageErrors,
      audit: auditRes.audit,
      storageWarning: mergeWarnings(storageWarning(saved), auditRes.warning) ?? null,
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleConfirmManualItem({ payload, context }, deps = {}) {
  try {
    const issueKey = context.extension.issue.key;
    const ruleId = typeof payload?.ruleId === 'string' ? payload.ruleId.trim() : '';
    const revoke = Boolean(payload?.revoke);
    const approverRole = typeof payload?.approverRole === 'string' ? payload.approverRole.trim() : '';

    const { ecn, droppedChangeIds, integrityErrors, storageErrors } = await loadEcn(issueKey, deps);
    if (storageErrors.length > 0 || integrityErrors.length > 0) {
      return {
        error: `Cannot record compliance sign-off while storage or record integrity errors are present (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    if (ecn.changes.length === 0) {
      return {
        error: 'Apply or record an ECN component change before signing off manual compliance items.',
      };
    }

    const profileRuleIds = new Set((PROFILES[ecn.profile]?.rules ?? []).map((r) => r.id));
    if (!ruleId || !Object.hasOwn(MANUAL_RULE_ROLES, ruleId) || !profileRuleIds.has(ruleId)) {
      return {
        error: `Rule "${ruleId || '(empty)'}" is not a manual sign-off item in the ${ecn.profile} compliance profile.`,
      };
    }

    if (!revoke && !isRoleAuthorizedForRule(ruleId, approverRole)) {
      const allowed = (MANUAL_RULE_ROLES[ruleId] ?? [])
        .map((r) => APPROVER_ROLE_LABELS[r] ?? r)
        .join(' or ');
      return {
        error: `Selected role "${approverRole || 'none'}" is not authorized to sign off "${ruleId}". Required discipline role: ${allowed}.`,
      };
    }

    const auth = await requireIssueMutationPermission(issueKey, context, deps, {
      requireApprovalAuthority: true,
      requireProjectAdmin: !revoke && approverRole === 'compliance-lead',
    });
    if (!auth.ok) return { error: auth.error };

    const currentFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
    ecn.changeFingerprint = currentFingerprint;
    ecn.changeRevision = Number.isInteger(ecn.changeRevision) && ecn.changeRevision > 0 ? ecn.changeRevision : 1;

    const existing = Array.isArray(ecn.manualSignoffs) ? ecn.manualSignoffs : [];
    const remaining = existing.filter((s) => s.ruleId !== ruleId);

    if (revoke) {
      ecn.manualSignoffs = remaining;
    } else {
      ecn.manualSignoffs = [
        ...remaining,
        {
          ruleId,
          approverRole,
          approverRoleLabel: APPROVER_ROLE_LABELS[approverRole] ?? approverRole,
          accountId: auth.accountId,
          verifiedPermissions: auth.permissions,
          changeRevision: ecn.changeRevision,
          changeFingerprint: currentFingerprint,
          confirmedAt: new Date().toISOString(),
        },
      ];
    }
    ecn.confirmedManualIds = ecn.manualSignoffs.map((s) => s.ruleId);

    const saved = await saveEcn(issueKey, ecn, deps);
    if (!saved.propertyOk) return storageFailureError(saved);

    const auditRes = await appendAudit(
      issueKey,
      {
        action: revoke ? 'manual-item-revoked' : 'manual-item-confirmed',
        ruleId,
        approverRole: revoke ? undefined : approverRole,
        changeRevision: ecn.changeRevision,
        changeFingerprint: currentFingerprint,
        by: auth.accountId,
      },
      deps,
    );

    const evaluated = assess(ecn, { droppedChangeIds, integrityErrors, storageErrors: [] });
    return {
      ecn,
      ...evaluated,
      droppedChangeIds,
      integrityErrors,
      storageErrors: [],
      audit: auditRes.audit,
      storageWarning: mergeWarnings(storageWarning(saved), auditRes.warning) ?? null,
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleApplyDemoChange({ payload, context }, deps = {}) {
  try {
    const issueKey = context.extension.issue.key;
    const variant = payload?.variant;
    if (variant !== 'can' && variant !== 'ldo') {
      return {
        error: `Unknown demo change variant: "${String(variant)}". Expected "can" or "ldo".`,
      };
    }

    const auth = await requireIssueMutationPermission(issueKey, context, deps);
    if (!auth.ok) return { error: auth.error };

    const { ecn, droppedChangeIds, integrityErrors, storageErrors } = await loadEcn(issueKey, deps);
    // Refuse to apply a scenario on top of unreadable/corrupt primary state —
    // otherwise the default record would overwrite the authoritative one.
    if (storageErrors.length > 0 || integrityErrors.length > 0) {
      return {
        error: `Cannot apply a new ECN scenario while primary storage is unreadable or record integrity failed (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    const invalidatedSignoffs = Array.isArray(ecn.manualSignoffs) ? ecn.manualSignoffs.length : 0;

    ecn.changes = variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
    ecn.changeRevision = (Number.isInteger(ecn.changeRevision) && ecn.changeRevision > 0 ? ecn.changeRevision : 0) + 1;
    ecn.changeFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
    // Any engineering change invalidates prior manual compliance sign-offs.
    ecn.manualSignoffs = [];
    ecn.confirmedManualIds = [];

    const saved = await saveEcn(issueKey, ecn, deps);
    if (!saved.propertyOk) return storageFailureError(saved);

    const auditRes = await appendAudit(
      issueKey,
      {
        action: 'demo-change-applied',
        variant,
        changeRevision: ecn.changeRevision,
        changeFingerprint: ecn.changeFingerprint,
        ...(invalidatedSignoffs > 0 ? { invalidatedSignoffs } : {}),
        by: auth.accountId,
      },
      deps,
    );

    const evaluated = assess(ecn, { droppedChangeIds: [], integrityErrors: [], storageErrors: [] });
    return {
      ecn,
      ...evaluated,
      droppedChangeIds: [],
      integrityErrors: [],
      storageErrors: [],
      audit: auditRes.audit,
      storageWarning: mergeWarnings(storageWarning(saved), auditRes.warning) ?? null,
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleListProjects(_req = {}, deps = {}) {
  try {
    if (deps.listProjects) return await deps.listProjects();
    for (const identity of ['asUser', 'asApp']) {
      try {
        const res = await api[identity]().requestJira(
          route`/rest/api/3/project/search?maxResults=50`,
          { headers: { Accept: 'application/json' } },
        );
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.values)) {
          const projects = body.values
            .filter((p) => p?.key)
            .map((p) => ({
              key: p.key,
              name: p.name ?? p.key,
              style: p.style ?? 'classic',
              simplified: Boolean(p.simplified),
            }));
          return { projects };
        }
      } catch {
        // Fall through to next identity.
      }
    }
    return { projects: [] };
  } catch (err) {
    return { projects: [], error: errText(err) };
  }
}

export async function handleSeedDemoIssues({ payload, context }, deps = {}) {
  const requestedProject =
    typeof payload?.projectKey === 'string' && payload.projectKey.trim().length > 0
      ? payload.projectKey.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '')
      : null;
  const projectKey = requestedProject ?? context?.extension?.project?.key ?? 'ECU';
  const createIssue = deps.createIssue ?? createJiraIssue;
  const created = [];
  const failures = [];
  const warnings = [];
  const seeds = [
    {
      summary: 'ECU-102: Switch CAN transceiver & 3.3V->1.8V logic (shortage substitute)',
      description:
        'Preset scenario (pre-loaded): Broker offered SN65HVD230DR as a substitute for TJA1042T/3. ' +
        'Expand the SpecGuard ECN panel to inspect the Risk 100/100 blast radius and blocked release gate.',
      variant: 'can',
    },
    {
      summary: 'ECU-103: Qualify second-source 3.3V LDO (package + EMC review)',
      description:
        'Preset scenario (pre-loaded): Second-source the 3.3V rail with TLV76033QDBVRQ1 (SOT-23-5 package + power-stage EMC re-test, Risk 30/100). ' +
        'Under Automotive it stays BLOCKED by the baseline NRND EEPROM (CAT24C256WI-GT3); switch profile to Consumer / IoT and confirm FCC/CE to clear the gate to READY.',
      variant: 'ldo',
    },
  ];
  for (const seed of seeds) {
    const result = await createIssue({
      project: { key: projectKey },
      summary: seed.summary,
      description: adfParagraphs([seed.description]),
      issuetype: { name: 'Task' },
      labels: ['specguard-ecn', 'demo'],
    });
    if (result.key) {
      const ecn = defaultEcn();
      ecn.changes = seed.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
      ecn.changeRevision = 1;
      ecn.changeFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
      const saved = await saveEcn(result.key, ecn, deps);
      if (!saved.propertyOk) {
        failures.push({
          summary: seed.summary,
          error: `Issue ${result.key} was created but its ECN record could not be stored to authoritative issue properties (${saved.errors.join('; ')}). Open the issue and use Apply demo in the SpecGuard ECN panel.`,
        });
        continue;
      }
      const auditRes = await appendAudit(
        result.key,
        {
          action: 'demo-seeded',
          variant: seed.variant,
          changeRevision: 1,
          changeFingerprint: ecn.changeFingerprint,
          by: context?.accountId ?? 'console-seed',
        },
        deps,
      );
      const warn = mergeWarnings(storageWarning(saved), auditRes.warning);
      if (warn) warnings.push(`${result.key}: ${warn}`);
      created.push(result.key);
    } else {
      failures.push({ summary: seed.summary, error: result.error });
    }
  }
  return { projectKey, created, failures, ...(warnings.length > 0 ? { warnings } : {}) };
}

resolver.define('getAssessment', (req) => handleGetAssessment(req));
resolver.define('setProfile', (req) => handleSetProfile(req));
resolver.define('confirmManualItem', (req) => handleConfirmManualItem(req));
resolver.define('applyDemoChange', (req) => handleApplyDemoChange(req));
resolver.define('listProjects', (req) => handleListProjects(req));
resolver.define('seedDemoIssues', (req) => handleSeedDemoIssues(req));

// ---------------------------------------------------------------------------
// Workflow validator: hard manufacturing-release gate (fail-closed)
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
      // Fall through: the gate still returns a well-formed fail-closed verdict below.
    }
  }
  return null;
}

export async function releaseGateValidator(payload, deps = {}) {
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

    const { gate } = await assessIssue(issueKey, deps);
    if (gate.releaseReady) {
      return { result: true };
    }

    return {
      result: false,
      errorMessage:
        'SpecGuard ECN blocked this release transition. Resolve the following before manufacturing release: ' +
        gate.validatorMessages.join(' | '),
    };
  } catch (err) {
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

export function normalizeIssueKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toUpperCase();
  return key.length > 0 ? key : null;
}

function currentSiteCloudId() {
  try {
    const contexts = getAppContext()?.installation?.contexts ?? [];
    return contexts.find((c) => c?.cloudId)?.cloudId ?? null;
  } catch {
    return null;
  }
}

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

async function jiraLookupIssue(issueKey) {
  for (const identity of ['asUser', 'asApp']) {
    try {
      const res = await api[identity]().requestJira(
        route`/rest/api/3/issue/${issueKey}?fields=summary,labels`,
        { headers: { Accept: 'application/json' } },
      );
      const body = await res.json().catch(() => null);
      if (res.ok && body?.key) {
        return { status: 'found', key: body.key, summary: body.fields?.summary ?? '' };
      }
      if (identity === 'asApp' || res.status === 404 || res.status === 400) {
        const error = jiraErrorText(body);
        return { status: classifyJiraIssueLookup(res.status, error), error };
      }
    } catch (err) {
      if (identity === 'asApp') {
        const error = errText(err);
        return { status: classifyJiraIssueLookup(null, error), error };
      }
    }
  }
  return { status: 'unavailable', error: 'lookup unavailable' };
}

async function jiraSearchIssueByKey(issueKey) {
  const jql = `key = "${issueKey}"`;
  const attempts = [
    (id) =>
      api[id]().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jql, fields: ['summary'], maxResults: 1 }),
      }),
    (id) =>
      api[id]().requestJira(route`/rest/api/3/search?jql=${jql}&fields=summary&maxResults=1`, {
        headers: { Accept: 'application/json' },
      }),
  ];
  for (const identity of ['asUser', 'asApp']) {
    for (const attempt of attempts) {
      try {
        const res = await attempt(identity);
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.issues)) {
          const hit = body.issues.find((issue) => normalizeIssueKey(issue?.key) === issueKey);
          return hit
            ? { status: 'found', key: hit.key, summary: hit.fields?.summary ?? '' }
            : { status: 'not-found' };
        }
      } catch {
        // Try next search endpoint / identity.
      }
    }
  }
  return { status: 'unavailable' };
}

async function jiraSearchEcnIssues() {
  const jql = 'labels = specguard-ecn ORDER BY created ASC';
  const attempts = [
    (id) =>
      api[id]().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jql, fields: ['summary'], maxResults: 20 }),
      }),
    (id) =>
      api[id]().requestJira(route`/rest/api/3/search?jql=${jql}&fields=summary&maxResults=20`, {
        headers: { Accept: 'application/json' },
      }),
  ];
  for (const identity of ['asUser', 'asApp']) {
    for (const attempt of attempts) {
      try {
        const res = await attempt(identity);
        const body = await res.json().catch(() => null);
        if (res.ok && Array.isArray(body?.issues)) {
          const validIssues = body.issues.filter((issue) => Boolean(issue?.key));
          const loaded = await Promise.all(
            validIssues.map(async (issue) => {
              const { ecn } = await loadEcn(issue.key);
              return {
                key: issue.key,
                summary: issue.fields?.summary ?? '',
                hasChangeData: ecn.changes.length > 0,
              };
            }),
          );
          return loaded;
        }
      } catch {
        // Try next search endpoint / identity.
      }
    }
  }
  return null;
}

function meaningfulTokens(text) {
  return String(text ?? '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((tok) => {
      if (!tok) return false;
      // Ignore 1–2 digit bare numbers (e.g. "3" in "ECU-3" colliding with "3.3V" in LDO summary).
      if (/^\d+$/.test(tok)) return tok.length >= 3;
      return tok.length >= 2;
    });
}

/**
 * Pick the best matching candidate issue key when a requested key does not exist
 * on this site. Prioritises candidates with recorded change data (+10), exact
 * hyphenated code match in summary (+8, e.g. "ECU-103"), and meaningful token
 * overlap without single-digit collisions (ties preserve deterministic order).
 */
export function suggestIssueKey(requested, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const upperReq = String(requested ?? '').trim().toUpperCase();
  const tokens = new Set(meaningfulTokens(upperReq));
  let best = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const upperSummary = String(candidate.summary ?? '').toUpperCase();
    const summaryTokens = new Set(meaningfulTokens(upperSummary));
    let overlap = 0;
    if (upperReq.includes('-') && upperSummary.includes(upperReq)) {
      overlap += 8;
    }
    for (const token of tokens) {
      if (summaryTokens.has(token)) overlap += 1;
    }
    const score = (candidate.hasChangeData ? 10 : 0) + overlap;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best?.key ?? null;
}

export async function resolveActionIssue(requestedKey, deps = {}, options = {}) {
  const mode = options.mode === 'write' ? 'write' : 'read';
  const lookup = deps.lookupIssue ?? jiraLookupIssue;
  const search = deps.searchEcnIssues ?? jiraSearchEcnIssues;
  const searchByKey = deps.searchIssueByKey ?? jiraSearchIssueByKey;
  const siteCloudId = deps.siteCloudId ?? currentSiteCloudId();

  const requested = normalizeIssueKey(requestedKey);
  if (!requested) {
    return {
      status: 'missing-key',
      requestedIssueKey: null,
      targetIssueKey: null,
      autoSwitchAllowed: false,
      confirmationRequired: mode === 'write',
      ...NO_SCORE_FIELDS,
      releaseReady: false,
      gateStatus: 'BLOCKED',
      error: 'issueKey is required (pass the exact Jira issue key from the current site URL).',
      diagnostics: { build: BUILD_TAG, requestedIssueKey: null, branch: 'missing-key' },
    };
  }

  const buildUnresolvedPayload = async (status, reason, diagExtra = {}) => {
    const candidates = await search().catch(() => null);
    const siteText = siteCloudId ? ` (site cloudId ${siteCloudId})` : '';
    const base =
      status === 'not-found'
        ? `Issue ${requested} does not exist on this Jira site${siteText}. Issue keys are site-specific — do not reuse keys from summaries, demo text or another site.`
        : `Could not verify that ${requested} exists on this site (Jira lookup and JQL key probe both unavailable), so no risk score can be reported for it.`;

    const shell = {
      status,
      requestedIssueKey: requested,
      targetIssueKey: null,
      riskScore: null,
      scoreAvailable: false,
      riskScoreDisplay: 'no score (not 0)',
      overallRisk: 'unknown',
      releaseReady: false,
      gateStatus: 'BLOCKED',
      hasChangeData: false,
      findings: null,
      affectedAssemblies: null,
      affectedDomains: null,
      siteCloudId,
      lookupStatus: status,
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey: requested,
        lookupStatus: status === 'not-found' ? 'not-found' : 'unavailable',
        branch: `${status}-no-score`,
        mode,
        ...diagExtra,
      },
      ...(reason ? { notFoundReason: reason } : {}),
    };

    if (candidates && candidates.length > 0) {
      const suggestedIssueKey = suggestIssueKey(requested, candidates);
      const listText = candidates.map((c) => `${c.key} (${c.summary})`).join('; ');
      if (mode === 'write') {
        return {
          ...shell,
          autoSwitchAllowed: false,
          confirmationRequired: true,
          availableEcnIssues: candidates,
          suggestedIssueKey,
          error:
            `${base} Available SpecGuard ECN issues on this site: ${listText}. ` +
            `Because this is a WRITE action that creates Jira tasks, DO NOT switch target issues automatically. Ask the user to confirm whether to target ${suggestedIssueKey}.`,
          instruction:
            `STOP: ${requested} was not found on this site. Because generateDownstreamTasks creates real Jira issues, ` +
            `NEVER run it automatically on another issue. State clearly that ${requested} does not exist here, show the candidate issue(s) (${suggestedIssueKey}), and ask the user to confirm the exact target issue key before dispatching tasks.`,
        };
      }
      return {
        ...shell,
        autoSwitchAllowed: Boolean(suggestedIssueKey),
        confirmationRequired: false,
        availableEcnIssues: candidates,
        suggestedIssueKey,
        error:
          `${base} SpecGuard ECN issues on this site: ${listText}. ` +
          `For read-only analysis you may re-run with suggestedIssueKey ${suggestedIssueKey}, and you MUST explicitly state both requested key (${requested}, not found) and actual analysed target issue (${suggestedIssueKey}).`,
        instruction:
          `STOP: ${requested} has NO risk score because it was not verified on this site. ` +
          `For read-only analysis, you may call this read action with issueKey=${suggestedIssueKey} and answer from that result, ` +
          `explicitly naming BOTH requested key (${requested}, not found on this site) and actual targetIssueKey (${suggestedIssueKey}). Never report Risk 0 for ${requested}.`,
      };
    }

    return {
      ...shell,
      autoSwitchAllowed: false,
      confirmationRequired: mode === 'write',
      error:
        `${base} No SpecGuard ECN issues were found on this site either; seed demo data from the ` +
        'SpecGuard ECN Console first, then call again with the seeded issue key.',
      instruction:
        `STOP: ${requested} has NO risk score. Tell the user no SpecGuard ECN issues exist on this site yet and demo data must be ` +
        'seeded from the SpecGuard ECN Console first. Never report Risk 0 for a nonexistent or unverified issue.',
    };
  };

  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(requested)) {
    logAction('resolve', { requested, lookupStatus: 'not-found', branch: 'not-found-no-score', mode });
    return buildUnresolvedPayload(
      'not-found',
      `"${requested}" is not a well-formed Jira issue key (expected e.g. ECU-3).`,
    );
  }

  const found = await lookup(requested);
  if (found.status === 'found') {
    const canonical = normalizeIssueKey(found.key) ?? requested;
    logAction('resolve', { requested, lookupStatus: 'found', issueKey: canonical, mode });
    return {
      issueKey: canonical,
      requestedIssueKey: requested,
      targetIssueKey: canonical,
      siteCloudId,
      lookupStatus: 'found',
    };
  }
  if (found.status === 'not-found') {
    logAction('resolve', { requested, lookupStatus: 'not-found', lookupError: found.error ?? null, mode });
    return buildUnresolvedPayload('not-found', null);
  }

  const probe = await searchByKey(requested).catch(() => ({ status: 'unavailable' }));
  if (probe.status === 'found') {
    const canonical = normalizeIssueKey(probe.key) ?? requested;
    logAction('resolve', { requested, lookupStatus: 'found-via-probe', issueKey: canonical, mode });
    return {
      issueKey: canonical,
      requestedIssueKey: requested,
      targetIssueKey: canonical,
      siteCloudId,
      lookupStatus: 'found',
    };
  }
  if (probe.status === 'not-found') {
    logAction('resolve', { requested, lookupStatus: 'not-found-via-probe', lookupError: found.error ?? null, mode });
    return buildUnresolvedPayload(
      'not-found',
      'Confirmed by JQL key search: no issue with this key on this site.',
    );
  }

  logAction('resolve', {
    requested,
    lookupStatus: 'unverified',
    lookupError: found.error ?? null,
    probeStatus: probe.status,
    mode,
  });
  return buildUnresolvedPayload('unverified', null, {
    lookupError: found.error ?? null,
    probeStatus: probe.status,
  });
}

const NO_DATA_NOTE =
  'No component changes are recorded for this issue on this site, so no risk score can be ' +
  'computed and the manufacturing release gate remains BLOCKED. Do NOT report this as 0/100, low risk, or release-ready. ' +
  'Apply a preset ECN scenario in the SpecGuard ECN panel on this issue first, then run again.';

/**
 * When an issue genuinely EXISTS on this site (`found`) but has no change data,
 * NEVER silently auto-switch to a different issue (which confused the requested
 * ECN with another ECN). List other issues that have data for reference only
 * and require user confirmation before switching targets.
 */
async function noDataEnrichment(issueKey, deps) {
  const search = deps.searchEcnIssues ?? jiraSearchEcnIssues;
  const candidates = await search().catch(() => null);
  if (!candidates || candidates.length === 0) return {};
  const withData = candidates.filter((c) => c.key !== issueKey && c.hasChangeData);
  return {
    availableEcnIssues: candidates,
    ...(withData.length > 0
      ? {
          otherIssuesWithData: withData.map((c) => c.key),
          noteSuffix:
            ` Issue ${issueKey} exists on this site and currently has no recorded component changes. ` +
            `Other SpecGuard ECN issues on this site with recorded data: ${withData.map((c) => `${c.key} (${c.summary})`).join('; ')}. ` +
            `Do NOT silently report another issue's score as ${issueKey}; ask the user whether they want to inspect one of those issues instead.`,
        }
      : {}),
  };
}

function storageDiagnostics(source, storageErrors, integrityErrors = [], droppedChangeIds = []) {
  return {
    dataSource: source,
    ...(storageErrors && storageErrors.length > 0 ? { storageErrors } : {}),
    ...(integrityErrors && integrityErrors.length > 0 ? { integrityErrors } : {}),
    ...(droppedChangeIds && droppedChangeIds.length > 0 ? { droppedChangeIds } : {}),
  };
}

function buildStorageUnavailableActionPayload(resolved, source, storageErrors, integrityErrors) {
  const detail = [...storageErrors, ...integrityErrors].join('; ');
  return {
    status: 'storage-error',
    issueKey: resolved.issueKey,
    targetIssueKey: resolved.issueKey,
    requestedIssueKey: resolved.requestedIssueKey,
    siteCloudId: resolved.siteCloudId,
    hasChangeData: false,
    autoSwitchAllowed: false,
    ...NO_SCORE_FIELDS,
    releaseReady: false,
    gateStatus: 'BLOCKED',
    blockingReasons: [`storage/integrity failure (${detail})`],
    affectedAssemblies: null,
    affectedDomains: null,
    findings: null,
    error: `SpecGuard could not safely load ECN storage for ${resolved.issueKey} (${detail}). The release gate fails closed.`,
    diagnostics: {
      build: BUILD_TAG,
      requestedIssueKey: resolved.requestedIssueKey,
      targetIssueKey: resolved.issueKey,
      lookupStatus: resolved.lookupStatus,
      branch: 'storage-error-fail-closed',
    },
    ...storageDiagnostics(source, storageErrors, integrityErrors),
  };
}

export async function actionAnalyzeImpact(payload, deps = {}) {
  const requestedIssueKey = actionIssueKey(payload);
  logAction('analyzeEcnImpact:entry', { requestedIssueKey });
  try {
    const resolved = await resolveActionIssue(requestedIssueKey, deps, { mode: 'read' });
    if (resolved.error) {
      logAction('analyzeEcnImpact:exit', {
        requestedIssueKey,
        branch: resolved.status ?? 'resolve-error',
        scoreAvailable: false,
      });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const {
      impact,
      hasChangeData,
      droppedChangeIds,
      integrityErrors,
      source,
      storageErrors,
      gate,
    } = await assessIssue(issueKey, deps);

    if (!hasChangeData && (storageErrors.length > 0 || integrityErrors.length > 0)) {
      logAction('analyzeEcnImpact:exit', { requestedIssueKey, issueKey, branch: 'storage-error', scoreAvailable: false });
      return buildStorageUnavailableActionPayload(resolved, source, storageErrors, integrityErrors);
    }

    if (!hasChangeData) {
      const enrichment = await noDataEnrichment(issueKey, deps);
      logAction('analyzeEcnImpact:exit', { requestedIssueKey, issueKey, branch: 'no-data', scoreAvailable: false });
      return {
        issueKey,
        targetIssueKey: issueKey,
        requestedIssueKey: resolved.requestedIssueKey,
        siteCloudId: resolved.siteCloudId,
        hasChangeData: false,
        autoSwitchAllowed: false,
        ...buildUnifiedScoreFields(impact, gate),
        affectedAssemblies: null,
        affectedDomains: null,
        findings: null,
        diagnostics: {
          build: BUILD_TAG,
          requestedIssueKey,
          targetIssueKey: issueKey,
          lookupStatus: resolved.lookupStatus,
          branch: 'no-data',
        },
        ...storageDiagnostics(source, storageErrors, integrityErrors, droppedChangeIds),
        availableEcnIssues: enrichment.availableEcnIssues,
        ...(enrichment.otherIssuesWithData ? { otherIssuesWithData: enrichment.otherIssuesWithData } : {}),
        note: NO_DATA_NOTE + (enrichment.noteSuffix ?? ''),
      };
    }

    const scoreFields = buildUnifiedScoreFields(impact, gate);
    logAction('analyzeEcnImpact:exit', {
      requestedIssueKey,
      issueKey,
      branch: gate.scoreTrusted ? 'scored' : 'blocked-untrusted-record',
      scoreAvailable: scoreFields.scoreAvailable,
      riskScore: scoreFields.riskScore,
    });
    return {
      issueKey,
      targetIssueKey: issueKey,
      requestedIssueKey: resolved.requestedIssueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData: true,
      ...scoreFields,
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey,
        targetIssueKey: issueKey,
        lookupStatus: resolved.lookupStatus,
        branch: gate.scoreTrusted ? 'scored' : 'blocked-untrusted-record',
      },
      affectedAssemblies: gate.scoreTrusted ? impact.affectedAssemblyIds : null,
      affectedDomains: gate.scoreTrusted ? impact.affectedDomains : null,
      findings: gate.scoreTrusted
        ? impact.findings.map((f) => ({
            id: f.id,
            level: f.level,
            domain: f.domain,
            title: f.title,
            detail: f.detail,
          }))
        : null,
      ...storageDiagnostics(source, storageErrors, integrityErrors, droppedChangeIds),
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function actionVerifyCompliance(payload, deps = {}) {
  const requestedIssueKey = actionIssueKey(payload);
  logAction('verifyComplianceReadiness:entry', { requestedIssueKey });
  try {
    const resolved = await resolveActionIssue(requestedIssueKey, deps, { mode: 'read' });
    if (resolved.error) {
      logAction('verifyComplianceReadiness:exit', {
        requestedIssueKey,
        branch: resolved.status ?? 'resolve-error',
        scoreAvailable: false,
      });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const { ecn, droppedChangeIds, integrityErrors, source, storageErrors } = await loadEcn(
      issueKey,
      deps,
    );

    if (payload?.profile !== undefined && payload?.profile !== null && String(payload.profile).trim() !== '') {
      const normalizedProfile = String(payload.profile).trim().toLowerCase();
      if (!Object.hasOwn(PROFILES, normalizedProfile)) {
        return {
          issueKey,
          targetIssueKey: issueKey,
          requestedIssueKey: resolved.requestedIssueKey,
          ...NO_SCORE_FIELDS,
          releaseReady: false,
          gateStatus: 'BLOCKED',
          error: `Unknown compliance profile: ${payload.profile}. Use automotive, medical or consumer.`,
          diagnostics: {
            build: BUILD_TAG,
            requestedIssueKey,
            targetIssueKey: issueKey,
            branch: 'invalid-profile',
          },
        };
      }
      ecn.profile = normalizedProfile;
    }

    if (ecn.changes.length === 0 && (storageErrors.length > 0 || integrityErrors.length > 0)) {
      logAction('verifyComplianceReadiness:exit', { requestedIssueKey, issueKey, branch: 'storage-error', scoreAvailable: false });
      return buildStorageUnavailableActionPayload(resolved, source, storageErrors, integrityErrors);
    }

    const { impact, compliance, hasChangeData, gate } = assess(ecn, {
      droppedChangeIds,
      storageErrors,
      integrityErrors,
    });
    const enrichment = hasChangeData ? {} : await noDataEnrichment(issueKey, deps);
    const scoreFields = buildUnifiedScoreFields(impact, gate);

    logAction('verifyComplianceReadiness:exit', {
      requestedIssueKey,
      issueKey,
      branch: hasChangeData ? (gate.scoreTrusted ? 'scored' : 'blocked-untrusted-record') : 'no-data',
      scoreAvailable: scoreFields.scoreAvailable,
      releaseReady: gate.releaseReady,
    });

    return {
      issueKey,
      targetIssueKey: issueKey,
      requestedIssueKey: resolved.requestedIssueKey,
      siteCloudId: resolved.siteCloudId,
      hasChangeData,
      autoSwitchAllowed: false,
      ...scoreFields,
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey,
        targetIssueKey: issueKey,
        lookupStatus: resolved.lookupStatus,
        branch: hasChangeData ? (gate.scoreTrusted ? 'scored' : 'blocked-untrusted-record') : 'no-data',
      },
      note: hasChangeData ? undefined : NO_DATA_NOTE + (enrichment.noteSuffix ?? ''),
      availableEcnIssues: enrichment.availableEcnIssues,
      ...(enrichment.otherIssuesWithData ? { otherIssuesWithData: enrichment.otherIssuesWithData } : {}),
      ...storageDiagnostics(source, storageErrors, integrityErrors, droppedChangeIds),
      profile: compliance.profile,
      blockers: gate.blockers,
      checklist: compliance.items.map((i) => ({
        id: i.id,
        ruleId: i.ruleId,
        label: i.label,
        status: i.status,
        level: i.level,
      })),
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export async function actionGenerateTasks(payload, deps = {}) {
  const requestedIssueKey = actionIssueKey(payload);
  logAction('generateDownstreamTasks:entry', { requestedIssueKey });
  try {
    const resolved = await resolveActionIssue(requestedIssueKey, deps, { mode: 'write' });
    if (resolved.error) {
      logAction('generateDownstreamTasks:exit', {
        requestedIssueKey,
        branch: resolved.status ?? 'resolve-error',
        scoreAvailable: false,
      });
      return resolved;
    }
    const issueKey = resolved.issueKey;
    const {
      impact,
      compliance,
      hasChangeData,
      droppedChangeIds,
      integrityErrors,
      source,
      storageErrors,
      gate,
    } = await assessIssue(issueKey, deps);

    if (!hasChangeData && (storageErrors.length > 0 || integrityErrors.length > 0)) {
      logAction('generateDownstreamTasks:exit', { requestedIssueKey, issueKey, branch: 'storage-error', scoreAvailable: false });
      return {
        ...buildStorageUnavailableActionPayload(resolved, source, storageErrors, integrityErrors),
        created: [],
        failures: [],
        linkFailures: [],
      };
    }

    if (!hasChangeData || !gate.scoreTrusted) {
      const enrichment = !hasChangeData ? await noDataEnrichment(issueKey, deps) : {};
      logAction('generateDownstreamTasks:exit', {
        requestedIssueKey,
        issueKey,
        branch: !hasChangeData ? 'no-data' : 'blocked-untrusted-record',
        scoreAvailable: false,
      });
      return {
        issueKey,
        targetIssueKey: issueKey,
        requestedIssueKey: resolved.requestedIssueKey,
        siteCloudId: resolved.siteCloudId,
        autoSwitchAllowed: false,
        confirmationRequired: true,
        created: [],
        failures: [],
        linkFailures: [],
        ...buildUnifiedScoreFields(impact, gate),
        diagnostics: {
          build: BUILD_TAG,
          requestedIssueKey,
          targetIssueKey: issueKey,
          lookupStatus: resolved.lookupStatus,
          branch: !hasChangeData ? 'no-data' : 'blocked-untrusted-record',
        },
        ...storageDiagnostics(source, storageErrors, integrityErrors, droppedChangeIds),
        availableEcnIssues: enrichment.availableEcnIssues,
        ...(enrichment.otherIssuesWithData ? { otherIssuesWithData: enrichment.otherIssuesWithData } : {}),
        note: !hasChangeData
          ? NO_DATA_NOTE + (enrichment.noteSuffix ?? '')
          : `Cannot dispatch downstream tasks for ${issueKey} until storage/integrity/dropped-change errors are resolved (${gate.blockingReasons.join('; ')}).`,
      };
    }

    const createIssue = deps.createIssue ?? createJiraIssue;
    const linkIssues = deps.linkIssues ?? linkJiraIssues;
    const specs = generateDownstreamTasks(impact, compliance);
    const projectKey = issueKey.split('-')[0];
    const created = [];
    const failures = [];
    const linkFailures = [];

    for (const spec of specs) {
      const result = await createIssue({
        project: { key: projectKey },
        summary: spec.summary,
        description: adfParagraphs([
          `Source ECN: ${issueKey}`,
          spec.description,
          'Acceptance criteria:',
          ...spec.acceptanceCriteria.map((c) => `- ${c}`),
        ]),
        issuetype: { name: 'Task' },
        priority: { name: spec.priority },
        labels: spec.labels,
      });
      if (result.key) {
        const linkRes = await linkIssues(issueKey, result.key);
        const linked = Boolean(linkRes?.linked);
        created.push({
          key: result.key,
          domain: spec.domain,
          summary: spec.summary,
          created: true,
          linked,
          linkStatus: linked ? 'linked' : 'link-failed',
          ...(linkRes?.linkType ? { linkType: linkRes.linkType } : {}),
          ...(!linked && linkRes?.error ? { linkError: linkRes.error } : {}),
        });
        if (!linked) {
          linkFailures.push({
            taskKey: result.key,
            targetIssueKey: issueKey,
            domain: spec.domain,
            error: linkRes?.error ?? 'issueLink failed',
          });
        }
      } else {
        failures.push({ domain: spec.domain, summary: spec.summary, error: result.error });
      }
    }

    const auditRes = await appendAudit(
      issueKey,
      {
        action: 'downstream-tasks-created',
        tasks: created.map((c) => c.key),
        linkedCount: created.length - linkFailures.length,
        ...(linkFailures.length > 0 ? { linkFailureCount: linkFailures.length } : {}),
        by: 'rovo-agent',
      },
      deps,
    );

    logAction('generateDownstreamTasks:exit', {
      requestedIssueKey,
      issueKey,
      branch: 'tasks-dispatched',
      createdCount: created.length,
      linkFailureCount: linkFailures.length,
    });

    return {
      issueKey,
      targetIssueKey: issueKey,
      requestedIssueKey: resolved.requestedIssueKey,
      siteCloudId: resolved.siteCloudId,
      created,
      failures,
      linkFailures,
      allLinked: created.length > 0 && linkFailures.length === 0,
      ...(auditRes.warning ? { storageWarning: auditRes.warning } : {}),
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey,
        targetIssueKey: issueKey,
        lookupStatus: resolved.lookupStatus,
        branch: 'tasks-dispatched',
      },
    };
  } catch (err) {
    return errorPayload(err);
  }
}

export const handler = resolver.getDefinitions();
