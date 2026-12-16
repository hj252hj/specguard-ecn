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

import { createHash, randomUUID } from 'node:crypto';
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
const ecnLockKey = (issueKey) => `ecn-lock:${issueKey}`;
const ecnHeadKey = (issueKey) => `ecn-commit:head:${issueKey}`;
const dispatchKey = (issueKey) => `dispatch:${issueKey}`;
const ecnIntentKey = (issueKey, writeToken) => `ecn-commit:intent:${issueKey}:${writeToken}`;
const ecnCommitKey = (issueKey, writeToken) => `ecn-commit:${issueKey}:${writeToken}`;
const ecnSealKey = (issueKey, writeToken) => `ecn-commit:seal:${issueKey}:${writeToken}`;
const publicationKey = (issueKey, writeToken) => `ecn-commit:publication:${issueKey}:${writeToken}`;
const confirmationKey = (issueKey, writeToken) => `ecn-commit:confirmation:${issueKey}:${writeToken}`;
const ecnAbortKey = (issueKey, writeToken) => `ecn-abort:${issueKey}:${writeToken}`;
const auditKey = (issueKey) => `audit:${issueKey}`;
const tasksRevisionPropertyKey = (changeRevision) => `${TASKS_PROPERTY_KEY}-r${changeRevision}`;

const ECN_PROPERTY_KEY = 'specguard-ecn';
const ECN_FENCE_PROPERTY_KEY = 'specguard-fence';
const ECN_ABORT_PROPERTY_KEY = 'specguard-abort';
const AUDIT_PROPERTY_KEY = 'specguard-audit';
const TASKS_PROPERTY_KEY = 'specguard-downstream';
const ECN_LEASE_MS = 60_000;
const ECN_LOCK_SAFETY_MARGIN_MS = 5000;
const PUBLICATION_WINDOW_MS = 3000;
const PROOF_CLEANUP_BUDGET_MS = 1000;
const ABORT_TOKEN_CAP = 200;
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

function canonicalJson(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  );
}

function fingerprintPayload(bom, changes) {
  return {
    components: (bom?.components ?? []).map((c) => ({ id: c.id, mpn: c.mpn, category: c.category, attrs: c.attrs })),
    bomLines: bom?.bomLines ?? [],
    nets: bom?.nets ?? [],
    changes: (changes ?? []).map((ch) => ({
      componentId: ch.componentId,
      newMpn: ch.newMpn ?? null,
      newAttrs: ch.newAttrs ?? {},
    })),
  };
}

export function computeChangeFingerprint(bom, changes) {
  const canonical = canonicalJson(fingerprintPayload(bom, changes)) ?? 'null';
  return 'sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

// Non-canonical pre-migration fingerprint helper so existing records created before
// key-order canonicalization are recognized as legacy (needsUpgrade) instead of stranded.
export function computeLegacyChangeFingerprint(bom, changes) {
  const raw = JSON.stringify(fingerprintPayload(bom, changes));
  return 'sha256:' + createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

// Jira may reorder JSON object keys. Bind every persisted field, including profile
// and attestations, separately from the stable engineering-change fingerprint.
function stateDigest(record) {
  const json = canonicalJson(record);
  return createHash('sha256').update(json ?? 'null').digest('hex');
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
    const publication = key.startsWith('ecn-commit:publication:') || key.startsWith('ecn-commit:confirmation:');
    if (publication || /^(ecn-lock|dispatch):[^:]+$/.test(key)) {
      const result = await kvs.get(key, { metadataFields: [publication ? 'CREATED_AT' : 'EXPIRE_TIME'] });
      return result === undefined ? { status: 'missing' } : { status: 'found', ...result };
    }
    const value = await kvs.get(key);
    return value === undefined ? { status: 'missing' } : { status: 'found', value };
  } catch (err) {
    return { status: 'unavailable', error: errText(err) };
  }
}

const slotKey = (base, slot) => `${base}:s${slot}`;
const releaseKey = (base, owner) => `released:${base}:${owner}`;

// Slots are a contiguous, insert-only sequence independent of ECN revisions.
// Find the first gap with strict point reads, even after failed writes, repeated
// dispatches or a crash. A mutable "latest" pointer could itself arrive late.
async function readLock(d, base) {
  const get = (key) => d.kvsGet(key).catch((err) => ({ status: 'unavailable', error: errText(err) }));
  // Honor a previous build's fixed-key TTL lock during upgrade. Never reuse it.
  const legacy = await get(base);
  if (legacy.status !== 'missing' && !(legacy.status === 'found' &&
      Date.parse(legacy.expireTime) <= Date.now())) return legacy;

  let slot = 0;
  let upper;
  let lock;
  while (upper !== slot + 1) {
    const probe = upper ? slot + Math.floor((upper - slot) / 2) : Math.max(1, slot * 2);
    const entry = await get(slotKey(base, probe));
    if (entry.status === 'unavailable') return entry;
    if (entry.status === 'missing') {
      upper = probe;
    } else {
      slot = probe;
      lock = entry;
    }
  }
  if (!slot) return { status: 'missing', next: 1 };

  const { owner, expiresAt } = lock.value ?? {};
  if (!owner || !Number.isFinite(expiresAt)) return { status: 'unavailable', error: 'invalid lock slot' };
  if (Date.now() < expiresAt) {
    const release = await get(releaseKey(base, owner));
    if (release.status === 'unavailable') return release;
    if (release.value !== true) return lock;
  }
  // A successor could have arrived between observing a gap and seeing the release.
  const next = await get(slotKey(base, slot + 1));
  return next.status === 'missing' ? { status: 'missing', next: slot + 1 } : next;
}

async function acquireLock(d, base, owner, duration) {
  const current = await readLock(d, base);
  if (current.status === 'unavailable') return current;
  if (current.status === 'found') return { status: 'unavailable', httpStatus: 409 };
  const acquiredAt = Date.now();
  const expiresAt = acquiredAt + duration;
  const leaseDeadline = expiresAt - ECN_LOCK_SAFETY_MARGIN_MS;
  const result = await d.kvsSet(slotKey(base, current.next),
    { owner, acquiredAt, expiresAt, leaseDeadline }, { keyPolicy: 'FAIL_IF_EXISTS' })
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  return { ...result, slot: current.next, owner, expiresAt, leaseDeadline };
}

async function verifyLease(d, base, { slot, owner, expiresAt, leaseDeadline }) {
  const expired = { ok: false, error: 'Distributed lock lease expired.' };
  if (Date.now() >= leaseDeadline) return expired;
  const [held, released, next] = await Promise.all([
    slotKey(base, slot), releaseKey(base, owner), slotKey(base, slot + 1),
  ].map((key) => d.kvsGet(key).catch(() => ({ status: 'unavailable' }))));
  if (Date.now() >= leaseDeadline) return expired;
  if (held.status !== 'found' || held.value?.owner !== owner ||
      held.value.expiresAt !== expiresAt || held.value.leaseDeadline !== leaseDeadline ||
      released.status !== 'missing' || next.status !== 'missing') {
    return { ok: false, error: 'Distributed lock ownership lost or unverifiable.' };
  }
  return { ok: true };
}

async function releaseLockSafely(d, base, owner) {
  // A delayed insert can only retire this UUID, never a successor's slot.
  // Only live leases consult this flag. Ten minutes exceeds both leases plus clock skew.
  return d.kvsSet(releaseKey(base, owner), true, {
    keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 10, unit: 'MINUTES' },
  }).catch((err) => ({ status: 'unavailable', error: errText(err) }));
}

async function kvsSetSafe(key, value, options) {
  try {
    await kvs.set(key, value, options);
    return { status: 'ok' };
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : undefined;
    const httpStatus = err?.responseDetails?.status;
    return {
      status: 'unavailable',
      error: errText(err),
      ...(code ? { code } : {}),
      ...(httpStatus ? { httpStatus } : {}),
    };
  }
}

function isLockContention(lock) {
  if (!lock || lock.status === 'ok') return false;
  if (lock.httpStatus === 409) return true;
  if (typeof lock.code === 'string' && /ALREADY_EXISTS|CONFLICT/i.test(lock.code)) return true;
  return /already exists|conflict|KEY_ALREADY_EXISTS/i.test(String(lock.error ?? ''));
}

/**
 * Verify the invoking user's Jira permissions for the specified issue or project
 * (requires only `read:jira-work`). Fails closed when the user lacks required permissions.
 */
async function jiraVerifyUserPermissions(key, scope = 'issue') {
  try {
    const path = scope === 'project'
      ? route`/rest/api/3/mypermissions?projectKey=${key}&permissions=CREATE_ISSUES`
      : route`/rest/api/3/mypermissions?issueKey=${key}&permissions=BROWSE_PROJECTS,EDIT_ISSUES,TRANSITION_ISSUES,RESOLVE_ISSUES,ADMINISTER_PROJECTS`;
    const res = await api.asUser().requestJira(path, { headers: { Accept: 'application/json' } });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.permissions) {
      return { ok: false, permissions: [], error: jiraErrorText(body) };
    }
    const granted = Object.entries(body.permissions)
      .filter(([, meta]) => meta?.havePermission === true)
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
  kvsDelete: (key) => kvs.delete(key),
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
    stateVersion: 0,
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
  for (const asm of bom.assemblies) {
    if (
      !asm ||
      typeof asm !== 'object' ||
      typeof asm.id !== 'string' ||
      !asm.id ||
      typeof asm.name !== 'string' ||
      !Array.isArray(asm.parentIds) ||
      !asm.parentIds.every((p) => typeof p === 'string')
    ) {
      errors.push(`stored BOM contains malformed assembly entry (${String(asm?.id ?? 'unknown')})`);
      break;
    }
  }
  for (const line of bom.bomLines) {
    if (
      !line ||
      typeof line !== 'object' ||
      typeof line.assemblyId !== 'string' ||
      !line.assemblyId ||
      typeof line.componentId !== 'string' ||
      !line.componentId
    ) {
      errors.push('stored BOM contains malformed bomLine entry');
      break;
    }
  }
  for (const net of bom.nets) {
    if (
      !net ||
      typeof net !== 'object' ||
      typeof net.id !== 'string' ||
      !net.id ||
      typeof net.name !== 'string' ||
      !Array.isArray(net.componentIds) ||
      !net.componentIds.every((c) => typeof c === 'string')
    ) {
      errors.push(`stored BOM contains malformed net entry (${String(net?.id ?? 'unknown')})`);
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

  let changeRevision;
  if (changes.length === 0) {
    changeRevision = 0;
    if (fromStorage && stored.changeRevision !== 0) {
      integrityErrors.push(
        `stored ECN changeRevision (${String(stored.changeRevision)}) is invalid for an ECN with no changes`,
      );
    }
  } else if (Number.isInteger(stored.changeRevision) && stored.changeRevision > 0) {
    changeRevision = stored.changeRevision;
  } else {
    changeRevision = 1;
    if (fromStorage) {
      integrityErrors.push(
        `stored ECN changeRevision (${String(stored.changeRevision)}) is missing or invalid`,
      );
    }
  }

  const computedFingerprint = computeChangeFingerprint(bom, changes);
  const legacyComputedFingerprint = computeLegacyChangeFingerprint(bom, changes);
  let legacyFingerprint = false;
  let changeFingerprint = computedFingerprint;
  if (fromStorage) {
    if (typeof stored.changeFingerprint !== 'string' || stored.changeFingerprint.trim().length === 0) {
      integrityErrors.push('stored ECN changeFingerprint is missing or invalid');
    } else if (stored.changeFingerprint === computedFingerprint) {
      changeFingerprint = computedFingerprint;
    } else if (stored.changeFingerprint === legacyComputedFingerprint ||
        (options.original && canonicalJson(stored.bom) === canonicalJson(DEMO_BOM) &&
          [[], DEMO_CHANGE_CAN_SWAP, DEMO_CHANGE_LDO_SECOND_SOURCE].some((preset) =>
            (preset.length > 0 || stored.changeRevision === 0) &&
            canonicalJson(stored.changes) === canonicalJson(preset) &&
            stored.changeFingerprint === computeLegacyChangeFingerprint(DEMO_BOM, preset))) ||
        (options.verifiedLegacyDigest && /^sha256:[a-f0-9]{16}$/.test(stored.changeFingerprint))) {
      // Preserve pre-canonicalization fingerprint for fence/marker verification while
      // flagging the record as needing upgrade so authorized saves migrate cleanly.
      legacyFingerprint = true;
      changeFingerprint = stored.changeFingerprint;
    } else {
      integrityErrors.push(
        `stored ECN changeFingerprint (${stored.changeFingerprint}) does not match computed fingerprint (${computedFingerprint})`,
      );
    }
  }

  let stateVersion;
  if (options.original) {
    stateVersion = 0;
  } else if (Number.isInteger(stored.stateVersion) && stored.stateVersion >= 1) {
    stateVersion = stored.stateVersion;
  } else {
    stateVersion = changeRevision;
    if (fromStorage) {
      integrityErrors.push(
        `stored ECN stateVersion (${String(stored.stateVersion)}) is missing or invalid`,
      );
    }
  }

  const rawWriteToken = stored.writeToken;
  const isAbortedWriteToken = typeof rawWriteToken === 'string' && rawWriteToken.startsWith('aborted:');
  const validWriteToken =
    typeof rawWriteToken === 'string' &&
    rawWriteToken.length > 0 &&
    !isAbortedWriteToken &&
    rawWriteToken === rawWriteToken.trim() &&
    !/\s/.test(rawWriteToken);
  const writeToken = typeof rawWriteToken === 'string' && rawWriteToken.length > 0 ? rawWriteToken : undefined;
  if (fromStorage && !options.original && !validWriteToken) {
    integrityErrors.push(
      isAbortedWriteToken
        ? 'stored ECN writeToken was aborted after a failed or expired commit (fail-closed)'
        : 'stored ECN writeToken is missing or invalid',
    );
  }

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
      if (options.original) {
        const { verifiedPermissions, confirmedAt } = entry;
        if (verifiedPermissions !== undefined && (!Array.isArray(verifiedPermissions) ||
            !verifiedPermissions.every((p) => typeof p === 'string' && p.trim()))) continue;
        if (confirmedAt !== undefined &&
            (typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt)))) continue;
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
  if (options.original) {
    // A legacy upgrade must not silently discard malformed or duplicate attestations.
    const ids = new Set(stored.confirmedManualIds);
    if (
      manualSignoffs.length !== rawSignoffs.length ||
      ids.size !== stored.confirmedManualIds.length ||
      ids.size !== confirmedManualIds.length ||
      !confirmedManualIds.every((id) => ids.has(id))
    ) {
      integrityErrors.push('Legacy ECN manualSignoffs or confirmedManualIds are malformed or inconsistent');
    }
  }

  return {
    ecn: {
      bom,
      changes,
      profile,
      changeRevision,
      changeFingerprint,
      stateVersion,
      ...(writeToken ? { writeToken } : {}),
      manualSignoffs,
      confirmedManualIds,
    },
    droppedChangeIds: droppedIds,
    integrityErrors,
    legacyFingerprint,
  };
}

function checkEcnFence(ecn, fence) {
  if (!fence || typeof fence !== 'object') {
    return 'ECN commit fence is malformed or incomplete (fail-closed)';
  }
  if (fence.committed !== true) {
    return fence.committed === false
      ? 'ECN commit fence is pending or aborted (uncommitted write; fail-closed)'
      : 'ECN commit fence is missing committed flag or malformed (fail-closed)';
  }
  if (
    !Number.isInteger(fence.changeRevision) ||
    fence.changeRevision < 0 ||
    typeof fence.changeFingerprint !== 'string' ||
    fence.changeFingerprint.length === 0 ||
    /\s/.test(fence.changeFingerprint) ||
    !Number.isInteger(fence.stateVersion) ||
    fence.stateVersion < 1 ||
    typeof fence.writeToken !== 'string' ||
    fence.writeToken.length === 0 ||
    /\s/.test(fence.writeToken)
  ) {
    return 'ECN commit fence is malformed or incomplete (fail-closed)';
  }
  if (ecn.changeRevision !== fence.changeRevision) {
    return `stored ECN revision #${ecn.changeRevision} does not match committed revision #${fence.changeRevision} (uncommitted or stale write detected; fail-closed)`;
  }
  if (ecn.changeFingerprint !== fence.changeFingerprint) {
    return `stored ECN fingerprint does not match committed fence for revision #${fence.changeRevision} (uncommitted or stale write detected; fail-closed)`;
  }
  if (ecn.stateVersion !== fence.stateVersion) {
    return `stored ECN version v${ecn.stateVersion} does not match committed version v${fence.stateVersion} (uncommitted or stale write detected; fail-closed)`;
  }
  if (ecn.writeToken !== fence.writeToken) {
    return `stored ECN write token does not match committed version v${fence.stateVersion} (uncommitted or stale write detected; fail-closed)`;
  }
  return null;
}

function checkEcnCommitMarker(ecn, marker) {
  if (!marker || typeof marker !== 'object') {
    return 'ECN commit marker is malformed or incomplete (fail-closed)';
  }
  if (marker.committed !== true) {
    return 'ECN commit marker is not committed (fail-closed)';
  }
  if (
    !Number.isInteger(marker.changeRevision) ||
    marker.changeRevision < 0 ||
    typeof marker.changeFingerprint !== 'string' ||
    marker.changeFingerprint.length === 0 ||
    /\s/.test(marker.changeFingerprint) ||
    !Number.isInteger(marker.stateVersion) ||
    marker.stateVersion < 1 ||
    typeof marker.writeToken !== 'string' ||
    marker.writeToken.length === 0 ||
    marker.writeToken.startsWith('aborted:') ||
    /\s/.test(marker.writeToken)
  ) {
    return 'ECN commit marker is malformed or incomplete (fail-closed)';
  }
  if (ecn.changeRevision !== marker.changeRevision) {
    return `stored ECN revision #${ecn.changeRevision} does not match commit marker revision #${marker.changeRevision} (fail-closed)`;
  }
  if (ecn.changeFingerprint !== marker.changeFingerprint) {
    return `stored ECN fingerprint does not match commit marker for revision #${marker.changeRevision} (fail-closed)`;
  }
  if (ecn.stateVersion !== marker.stateVersion) {
    return `stored ECN version v${ecn.stateVersion} does not match commit marker version v${marker.stateVersion} (fail-closed)`;
  }
  if (ecn.writeToken !== marker.writeToken) {
    return `stored ECN write token does not match commit marker version v${marker.stateVersion} (fail-closed)`;
  }
  return null;
}

function checkAbortRecord(writeToken, abortProp) {
  if (abortProp.status === 'missing') return { storageError: null, integrityError: null };
  if (abortProp.status === 'unavailable') {
    return {
      storageError: `cannot verify ECN abort property: ${abortProp.error} (fail-closed)`,
      integrityError: null,
    };
  }
  const tokens = abortProp.value?.tokens;
  if (!Array.isArray(tokens) || !tokens.every((t) => typeof t === 'string' && t.length > 0 && !/\s/.test(t))) {
    return {
      storageError: null,
      integrityError: 'ECN abort property is malformed (fail-closed)',
    };
  }
  if (writeToken && tokens.includes(writeToken)) {
    return {
      storageError: null,
      integrityError: 'stored ECN write token was permanently aborted after a failed or expired commit (fail-closed)',
    };
  }
  return { storageError: null, integrityError: null };
}

function checkEcnSeal(ecn, seal) {
  if (!seal || typeof seal !== 'object') {
    return 'ECN commit seal is malformed or incomplete (fail-closed)';
  }
  if (seal.status === 'aborted' || seal.committed === false) {
    return 'stored ECN write token was permanently aborted after a failed or expired commit (fail-closed)';
  }
  const baseErr = checkEcnCommitMarker(ecn, seal);
  if (baseErr) return baseErr.replace(/commit marker/gi, 'commit seal');
  if (seal.status !== 'committed') {
    return 'ECN commit seal is not sealed (fail-closed)';
  }
  if (!seal.lockOwner || seal.lockOwner !== ecn.writeToken) {
    return 'ECN commit seal owner does not match write token (fail-closed)';
  }
  if (
    !Number.isFinite(seal.sealedAt) || !Number.isFinite(seal.leaseDeadline) ||
    seal.sealedAt <= 0 ||
    seal.sealedAt >= seal.leaseDeadline
  ) {
    return 'ECN commit seal is missing valid lease timestamps or was produced after lock lease expiry (fail-closed)';
  }
  return null;
}

// A timeout deleting the intent must never turn into publication on late delivery.
// Bind a separate, insert-only receipt to the exact seal and to KVS storage time.
function validPublication(receipt, seal, confirmation) {
  return receipt.status === 'found' && seal?.requiresPublication === true &&
    receipt.value?.sealDigest === stateDigest(seal) &&
    Number.isFinite(receipt.createdAt) && Number.isFinite(receipt.value.validBefore) &&
    receipt.createdAt >= seal.sealedAt - ECN_LOCK_SAFETY_MARGIN_MS &&
    receipt.createdAt < receipt.value.validBefore && receipt.value.validBefore <= seal.leaseDeadline &&
    (!seal.requiresConfirmation || (confirmation.status === 'found' &&
      confirmation.value?.receiptDigest === stateDigest(receipt.value) &&
      Number.isFinite(confirmation.createdAt) && confirmation.createdAt >= receipt.createdAt &&
      confirmation.createdAt < seal.leaseDeadline));
}

function matchesCurrentCommit(ecn, digest, fence, marker, head, seal) {
  return !checkEcnCommitMarker(ecn, head) &&
    !checkEcnSeal(ecn, seal) &&
    [fence, marker, head].every((proof) => proof?.requiresConfirmation === seal.requiresConfirmation) &&
    head.stateDigest === digest &&
    marker?.stateDigest === digest &&
    fence?.stateDigest === digest &&
    seal?.stateDigest === digest;
}

async function readCommitMetadata(issueKey, d) {
  const unavailable = (err) => ({ status: 'unavailable', error: errText(err) });
  return Promise.all([
    d.propertyGet(issueKey, ECN_FENCE_PROPERTY_KEY).catch(unavailable),
    d.kvsGet(ecnHeadKey(issueKey)).catch(unavailable),
  ]);
}

// Used for both panel/action reads and the final comparison under the write lock.
async function verifyPrimary(issueKey, raw, d, fenceRes, headRes) {
  const storageErrors = [];
  const digest = stateDigest(raw);
  const original = fenceRes.status === 'missing' && headRes.status === 'missing' &&
    raw && !Object.hasOwn(raw, 'stateVersion') && !Object.hasOwn(raw, 'writeToken') &&
    Object.hasOwn(PROFILES, raw.profile) && Array.isArray(raw.manualSignoffs) &&
    Array.isArray(raw.confirmedManualIds);
  const unavailable = () => ({ status: 'unavailable' });
  const token = typeof raw?.writeToken === 'string' && raw.writeToken;
  const [commitRes, sealRes, intentRes, receipt, confirmation] = token
    ? await Promise.all([ecnCommitKey, ecnSealKey, ecnIntentKey, publicationKey, confirmationKey]
        .map((key) => d.kvsGet(key(issueKey, token)).catch(unavailable)))
    : Array(5).fill({ status: 'missing' });
  // The exact old fingerprint is order-dependent. Only accept its stored spelling
  // when all three legacy proofs cover the unchanged canonical record.
  const proofs = [fenceRes.value, headRes.value, commitRes.value];
  const verifiedLegacyDigest = sealRes.status === 'missing' &&
    proofs.every((p) => p?.requiresSeal !== true && p?.requiresPublication !== true &&
      p?.stateDigest === digest && !checkEcnCommitMarker(raw, p));
  const { ecn, droppedChangeIds, integrityErrors, legacyFingerprint } = normalizeEcn(raw, {
    fromStorage: true, original, verifiedLegacyDigest,
  });
  if (headRes.status === 'unavailable') {
    storageErrors.push('cannot verify latest ECN commit (fail-closed)');
  }
  if (fenceRes.status === 'unavailable') {
    storageErrors.push(`cannot verify ECN commit fence: ${fenceRes.error} (fail-closed)`);
  } else if (fenceRes.status === 'missing' && !original) {
    storageErrors.push(
      'ECN commit fence is missing; primary issue-property is uncommitted or unverified (fail-closed)',
    );
  } else if (fenceRes.status === 'found') {
    const fenceErr = checkEcnFence(ecn, fenceRes.value);
    if (fenceErr) integrityErrors.push(fenceErr);
  }

  const requiresSeal = Boolean(
    commitRes.value?.requiresSeal === true ||
    headRes.value?.requiresSeal === true ||
    fenceRes.value?.requiresSeal === true,
  );
  // Pre-digest or pre-seal records (committed before seal enforcement) require an authorized upgrade.
  const isLegacyPreDigest =
    headRes.status === 'missing' &&
    commitRes.status === 'found' &&
    commitRes.value?.stateDigest === undefined &&
    fenceRes.value?.stateDigest === undefined &&
    !requiresSeal;
  const isLegacyPreSeal =
    !requiresSeal &&
    sealRes.status === 'missing' &&
    headRes.status === 'found' &&
    commitRes.status === 'found' &&
    fenceRes.status === 'found' &&
    !checkEcnCommitMarker(ecn, headRes.value) &&
    headRes.value.stateDigest === digest &&
    commitRes.value.stateDigest === digest &&
    fenceRes.value.stateDigest === digest;
  const current = [...proofs, sealRes.value].some((proof) => proof?.requiresPublication === true);
  const needsUpgrade = Boolean(!current || original || legacyFingerprint || isLegacyPreDigest || isLegacyPreSeal);

  // Keep the immutable lease itself as evidence, including during the final
  // confirmation insert. Expiry or release never removes a slot.
  const seal = sealRes.value;
  const lease = seal?.requiresConfirmation && Number.isSafeInteger(seal.lockSlot) && seal.lockSlot > 0
    ? await d.kvsGet(slotKey(ecnLockKey(issueKey), seal.lockSlot)).catch(unavailable)
    : null;
  if (intentRes.status === 'unavailable' || receipt.status === 'unavailable' ||
      (seal?.requiresConfirmation && (confirmation.status === 'unavailable' || lease?.status === 'unavailable'))) {
    storageErrors.push('cannot verify ECN publication state (fail-closed)');
  } else if (intentRes.status !== 'missing' || (current &&
      (!proofs.every((proof) => proof?.requiresPublication === true) ||
        (seal?.requiresConfirmation && (lease?.status !== 'found' ||
          lease.value?.owner !== token || lease.value.leaseDeadline !== seal.leaseDeadline)) ||
        !validPublication(receipt, seal, confirmation)))) {
    integrityErrors.push('ECN publication is incomplete. Verify the issue before applying a clean preset (fail-closed)');
  }

  if (commitRes.status === 'unavailable') {
    storageErrors.push(`cannot verify ECN commit marker: ${commitRes.error} (fail-closed)`);
  } else if (commitRes.status === 'missing' && !original) {
    storageErrors.push(
      'ECN commit marker is missing; record is uncommitted or legacy (fail-closed)',
    );
  } else if (commitRes.status === 'found') {
    if (commitRes.value?.status === 'aborted') {
      integrityErrors.push(
        'stored ECN write token was permanently aborted after a failed or expired commit (fail-closed)',
      );
    } else {
      const markerErr = checkEcnCommitMarker(ecn, commitRes.value);
      if (markerErr) integrityErrors.push(markerErr);
    }
  }

  if (sealRes.status === 'unavailable') {
    storageErrors.push(`cannot verify ECN commit seal: ${sealRes.error} (fail-closed)`);
  } else if (sealRes.status === 'found') {
    const sealErr = checkEcnSeal(ecn, sealRes.value);
    if (sealErr) integrityErrors.push(sealErr);
  } else if (!original && !isLegacyPreDigest && !isLegacyPreSeal) {
    if (requiresSeal) {
      storageErrors.push(
        'ECN commit seal is missing; publication was not finalized under a valid lease (fail-closed)',
      );
    } else if (commitRes.status === 'found') {
      integrityErrors.push('stored ECN state does not match committed content or latest version (fail-closed)');
    }
  }

  if (
    !original &&
    !isLegacyPreDigest &&
    !isLegacyPreSeal &&
    commitRes.status === 'found' &&
    commitRes.value?.status !== 'aborted' &&
    sealRes.status === 'found' &&
    !matchesCurrentCommit(ecn, digest, fenceRes.value, commitRes.value, headRes.value, sealRes.value)
  ) {
    integrityErrors.push('stored ECN state does not match committed content or latest version (fail-closed)');
  }

  // A replaceable Jira list is supplementary evidence only.
  const abortProp = await d
    .propertyGet(issueKey, ECN_ABORT_PROPERTY_KEY)
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  const abortCheck = checkAbortRecord(ecn.writeToken, abortProp);
  if (abortCheck.storageError) storageErrors.push(abortCheck.storageError);
  if (abortCheck.integrityError) integrityErrors.push(abortCheck.integrityError);

  // Independent, insert-only exclusion for this attempt.
  if (ecn.writeToken) {
    const abortKv = await d
      .kvsGet(ecnAbortKey(issueKey, ecn.writeToken))
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (abortKv.status === 'unavailable') {
      storageErrors.push(`cannot verify ECN abort state: ${abortKv.error} (fail-closed)`);
    } else if (abortKv.status === 'found') {
      integrityErrors.push(
        'stored ECN write token was permanently aborted after an ambiguous or expired commit (fail-closed)',
      );
    }
  }
  // Do not render an unverified attestation as an active sign-off, even
  // when an independent gate error already prevents release.
  if (needsUpgrade || integrityErrors.length || storageErrors.length || droppedChangeIds.length) {
    ecn.manualSignoffs = [];
    ecn.confirmedManualIds = [];
  }
  return { ecn, droppedChangeIds, integrityErrors, storageErrors, needsUpgrade, legacyFingerprint, digest };
}

function verifiedPublicationToken(record, head) {
  if (head?.requiresConfirmation === true && !record.needsUpgrade && !record.integrityErrors.length &&
      !record.storageErrors.length && !record.droppedChangeIds.length) return record.ecn.writeToken;
}

async function retirePreviousProofs(issueKey, previousToken, digest, lock, d) {
  // Recheck the complete publication after confirmation, including the actual primary.
  const replacementVerified = async () => {
    const [primary, [fence, head]] = await Promise.all([
      d.propertyGet(issueKey, ECN_PROPERTY_KEY), readCommitMetadata(issueKey, d),
    ]);
    if (primary.status !== 'found' || primary.value?.writeToken !== lock.owner) return false;
    const saved = await verifyPrimary(issueKey, primary.value, d, fence, head);
    return saved.digest === digest && verifiedPublicationToken(saved, head.value) === lock.owner &&
      (await verifyLease(d, ecnLockKey(issueKey), lock)).ok;
  };

  // Bound the whole best-effort operation. A late verification cannot start deletes.
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, PROOF_CLEANUP_BUDGET_MS); });
  try {
    if (!(await Promise.race([replacementVerified(), timeout]))) return;
    // Readers require these positive proofs for exactly one UUID. A late or partial
    // delete can only invalidate that old snapshot. Never remove an intent or abort.
    const deletes = [ecnCommitKey, ecnSealKey, publicationKey, confirmationKey]
      .map(async (key) => d.kvsDelete(key(issueKey, previousToken)));
    await Promise.race([Promise.allSettled(deletes), timeout]);
  } catch {
    // A failed cleanup read leaves the previous proofs in place.
  } finally {
    clearTimeout(timer);
  }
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
    const [fence, head] = await readCommitMetadata(issueKey, d);
    const verified = await verifyPrimary(issueKey, prop.value, d, fence, head);
    // Check last so a writer arriving during proof verification also vetoes release.
    const lockRes = await readLock(d, ecnLockKey(issueKey));
    if (lockRes.status === 'unavailable') {
      storageErrors.push(`cannot verify ECN write-lock state: ${lockRes.error} (fail-closed)`);
    } else if (lockRes.status === 'found') {
      storageErrors.push('ECN write lock active. Reload when the concurrent update finishes.');
    }

    if (storageErrors.length) {
      verified.ecn.manualSignoffs = [];
      verified.ecn.confirmedManualIds = [];
    }
    verified.storageErrors.push(...storageErrors);
    return { ...verified, source: 'issue-property' };
  }
  if (prop.status === 'unavailable') {
    storageErrors.push(`issue-property read failed: ${prop.error}`);
  }

  const kv = await d
    .kvsGet(ecnKey(issueKey))
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  if (kv.status === 'found') {
    const { ecn, droppedChangeIds, integrityErrors } = normalizeEcn(kv.value, { fromStorage: true });
    ecn.manualSignoffs = [];
    ecn.confirmedManualIds = [];
    // Primary Jira issue property is the sole authoritative store. Never auto-migrate
    // or restore any KVS cache/legacy record as authoritative when primary is missing.
    if (prop.status === 'missing') {
      storageErrors.push(
        'primary issue-property specguard-ecn is missing while KVS holds an unverified cache/legacy record; auto-restore is disabled (fail-closed)',
      );
    }
    return { ecn, droppedChangeIds, integrityErrors, source: 'kvs', primaryMissing: prop.status === 'missing', storageErrors };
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

function captureExpectedState(loaded) {
  return {
    digest: loaded.digest,
    existed: loaded.source === 'issue-property',
    changeRevision: loaded.ecn.changeRevision,
    changeFingerprint: loaded.ecn.changeFingerprint,
    stateVersion: loaded.ecn.stateVersion,
    writeToken: loaded.ecn.writeToken,
  };
}

function checkExpectedPayloadVersion(payload, ecn) {
  if (
    payload?.expectedChangeRevision !== undefined &&
    payload.expectedChangeRevision !== ecn.changeRevision
  ) {
    return {
      conflict: true,
      error: `This ECN changed to revision #${ecn.changeRevision} (expected #${payload.expectedChangeRevision}). Reload the SpecGuard ECN panel and review the latest changes before retrying.`,
    };
  }
  if (
    typeof payload?.expectedChangeFingerprint === 'string' &&
    payload.expectedChangeFingerprint.length > 0 &&
    payload.expectedChangeFingerprint !== ecn.changeFingerprint
  ) {
    return {
      conflict: true,
      error: `This ECN fingerprint changed (now ${ecn.changeFingerprint}). Reload the SpecGuard ECN panel and review the latest changes before retrying.`,
    };
  }
  if (
    payload?.expectedStateVersion !== undefined &&
    payload.expectedStateVersion !== ecn.stateVersion
  ) {
    return {
      conflict: true,
      error: `This ECN was updated concurrently (now version ${ecn.stateVersion}). Reload the SpecGuard ECN panel and retry.`,
    };
  }
  return null;
}

/**
 * Persist an ECN record with fail-closed distributed lock, ownership verification,
 * authoritative commit fence (`Jira Issue Property: specguard-fence`), and optimistic
 * CAS protection. Jira issue property (`specguard-ecn`) holds the ECN payload while
 * `specguard-fence` binds it to the KVS publication proof. Forge KVS holds
 * the write lease (`ecn-lock:<issueKey>:s<N>`) and best-effort read-diagnostic
 * mirror (`ecn:<issueKey>`). Reads fail closed whenever `specguard-ecn` and
 * `specguard-fence` do not match exactly.
 */
const activeEcnWrites = new Set();

export async function saveEcn(issueKey, ecn, deps = {}, options = {}) {
  const d = storageDeps(deps);
  const errors = [];
  // Direct seed calls also need the same lease and publication protocol.
  const expected = options.expected ?? { existed: false };
  if (!options.expected && (!Number.isInteger(ecn.changeRevision) || ecn.changeRevision < 0)) {
    ecn.changeRevision = ecn.changes?.length ? 1 : 0;
  }
  const lockKey = ecnLockKey(issueKey);
  const lockOwner = randomUUID();
  let lock;
  let keepLockForPending = false;
  const verifyLockOwnership = () => verifyLease(d, lockKey, lock);

  let propertyOk = false;
  let auditRes;
  let lockReleaseWarning;
  if (activeEcnWrites.has(issueKey)) {
    return {
      propertyOk: false,
      kvsOk: false,
      conflict: true,
      errors: [`concurrent ECN update in progress for ${issueKey}`],
    };
  }
  activeEcnWrites.add(issueKey);

  try {
    lock = await acquireLock(d, lockKey, lockOwner, ECN_LEASE_MS);
    if (lock.status !== 'ok') {
      // Fail closed whenever the distributed lock cannot be acquired (contention OR KVS outage).
      const contention = isLockContention(lock);
      return {
        propertyOk: false,
        kvsOk: false,
        ...(contention ? { conflict: true } : {}),
        errors: [
          contention
            ? `concurrent ECN update in progress for ${issueKey}`
            : `cannot acquire distributed ECN write lock for ${issueKey}: ${lock.error ?? 'kvs unavailable'}`,
        ],
      };
    }
    const { leaseDeadline } = lock;

    // A dispatcher rechecks the ECN after taking its own lock. Whichever
    // operation arrives second must stop before changing either record.
    const dispatch = await readLock(d, dispatchKey(issueKey));
    if (dispatch.status !== 'missing') {
      return {
        propertyOk: false, kvsOk: false, conflict: dispatch.status === 'found',
        errors: ['Cannot update the ECN while task dispatch is active or unverifiable.'],
      };
    }

    const currentProp = await d
      .propertyGet(issueKey, ECN_PROPERTY_KEY)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (currentProp.status === 'unavailable') {
      errors.push(`issue-property conflict check failed: ${currentProp.error}`);
      return { propertyOk: false, kvsOk: false, errors };
    }

    const [fenceRes, headRes] = await readCommitMetadata(issueKey, d);
    if (fenceRes.status === 'unavailable' || headRes.status === 'unavailable') {
      return { propertyOk: false, kvsOk: false, errors: ['Cannot verify ECN commit fence or latest version.'] };
    }
    const fence = fenceRes.value;
    const head = headRes.value;
    let previousToken;

    if (currentProp.status === 'missing') {
      if (expected.existed) {
        return {
          propertyOk: false,
          kvsOk: false,
          conflict: true,
          errors: [`ECN primary record disappeared before write on ${issueKey}`],
        };
      }
      if ((fence || head) && !options.allowFenceRecovery) {
        return {
          propertyOk: false,
          kvsOk: false,
          conflict: true,
          errors: [`ECN primary record missing while commit fence v${fence?.stateVersion ?? head.stateVersion} exists on ${issueKey}`],
        };
      }
    } else if (currentProp.status === 'found') {
      const current = await verifyPrimary(issueKey, currentProp.value, d, fenceRes, headRes);
      previousToken = verifiedPublicationToken(current, head);
      if (
        ((current.integrityErrors.length || current.storageErrors.length) &&
          !(options.allowFenceRecovery && canRewritePreset(current))) ||
        (!options.allowDroppedRecovery && current.droppedChangeIds.length > 0)
      ) {
        return {
          propertyOk: false,
          kvsOk: false,
          conflict: true,
          errors: [`ECN primary record failed integrity check before write on ${issueKey}`],
        };
      }
      if (
        (expected.digest && current.digest !== expected.digest) ||
        !expected.existed ||
        current.ecn.changeRevision !== expected.changeRevision ||
        current.ecn.changeFingerprint !== expected.changeFingerprint ||
        current.ecn.stateVersion !== expected.stateVersion ||
        (expected.writeToken && current.ecn.writeToken !== expected.writeToken)
      ) {
        return {
          propertyOk: false,
          kvsOk: false,
          conflict: true,
          errors: [
            `stale ECN write rejected on ${issueKey}: expected rev #${expected.changeRevision} (v${expected.stateVersion}), found rev #${current.ecn.changeRevision} (v${current.ecn.stateVersion})`,
          ],
        };
      }
    }

    const baseVersion = Math.max(0, ...[expected, fence, head]
      .map((record) => record?.stateVersion).filter(Number.isSafeInteger));
    if (options.allowFenceRecovery) {
      const lastRevision = Math.max(0, ...[fence, head]
        .map((record) => record?.changeRevision).filter(Number.isSafeInteger));
      ecn.changeRevision = Math.max(ecn.changeRevision, lastRevision + 1);
    }
    // Always upgrade legacy non-canonical fingerprints to canonical form on write.
    ecn.changeFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
    ecn.stateVersion = baseVersion + 1;
    ecn.writeToken = lockOwner;

    // Re-verify distributed lock ownership and lease right before issuing the Jira PUT.
    const ownedBeforeWrite = await verifyLockOwnership();
    if (!ownedBeforeWrite.ok) {
      return {
        propertyOk: false,
        kvsOk: false,
        conflict: true,
        errors: [ownedBeforeWrite.error],
      };
    }

    const serialized = JSON.stringify(ecn) ?? '';
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > PROPERTY_MAX_BYTES) {
      errors.push(
        `issue-property write skipped: record is ${byteLength} UTF-8 bytes, over the ${PROPERTY_MAX_BYTES}-byte budget`,
      );
      return { propertyOk: false, kvsOk: false, errors };
    }

    const pendingFence = {
      committed: false,
      requiresSeal: true,
      requiresPublication: true,
      requiresConfirmation: true,
      stateDigest: stateDigest(ecn),
      changeRevision: ecn.changeRevision,
      changeFingerprint: ecn.changeFingerprint,
      stateVersion: ecn.stateVersion,
      writeToken: ecn.writeToken,
      lockOwner,
      leaseDeadline,
    };
    const pending = (reason, conflict = false) => {
      keepLockForPending = true;
      return {
        propertyOk: false, kvsOk: false, pending: true, status: 'pending-reconciliation',
        conflict, errors: [reason],
      };
    };
    const abortWriteToken = async (reason, conflict = false) => {
      const aborted = { status: 'aborted', committed: false, writeToken: ecn.writeToken };
      const insertExclusion = async (key, value) => {
        const result = await d.kvsSet(key, value, { keyPolicy: 'FAIL_IF_EXISTS' }).catch(() => null);
        if (result?.status === 'ok') return true;
        const found = await d.kvsGet(key).catch(() => null);
        return found?.status === 'found' && canonicalJson(found.value) === canonicalJson(value);
      };
      // Never delete a proof or intent on abort. Only immutable records can
      // justify a definitive rejection, even when all Jira writes succeeded.
      const sealExcluded = await insertExclusion(ecnSealKey(issueKey, ecn.writeToken), aborted);
      const markerExcluded = await insertExclusion(ecnCommitKey(issueKey, ecn.writeToken), aborted);
      const tokenExcluded = await insertExclusion(ecnAbortKey(issueKey, ecn.writeToken), true);

      // Best-effort Jira diagnostics and invalidation. Delayed PUTs can replace these.
      const priorAbort = await d
        .propertyGet(issueKey, ECN_ABORT_PROPERTY_KEY)
        .catch(() => ({ status: 'unavailable' }));
      if (priorAbort.status === 'missing' || (priorAbort.status === 'found' && Array.isArray(priorAbort.value?.tokens))) {
        const existingTokens = priorAbort.status === 'found' ? priorAbort.value.tokens : [];
        const nextTokens = existingTokens.includes(ecn.writeToken)
          ? existingTokens
          : [...existingTokens, ecn.writeToken].slice(-ABORT_TOKEN_CAP);
        await d
          .propertySet(issueKey, ECN_ABORT_PROPERTY_KEY, { tokens: nextTokens })
          .catch(() => ({ status: 'unavailable' }));
      }

      // Tombstone `specguard-fence` back to `committed: false` ONLY if our writeToken still owns it.
      const currentFence = await d
        .propertyGet(issueKey, ECN_FENCE_PROPERTY_KEY)
        .catch(() => ({ status: 'unavailable' }));
      if (currentFence.status === 'found' && currentFence.value?.writeToken === ecn.writeToken) {
        await d
          .propertySet(issueKey, ECN_FENCE_PROPERTY_KEY, { ...pendingFence, aborted: true })
          .catch(() => ({ status: 'unavailable' }));
      }

      // Invalidate `specguard-ecn` writeToken itself ONLY if our writeToken still owns it,
      // so deleting `specguard-abort` + wiping KVS can never resurrect an aborted writeToken.
      const currentProp = await d
        .propertyGet(issueKey, ECN_PROPERTY_KEY)
        .catch(() => ({ status: 'unavailable' }));
      if (currentProp.status === 'found' && currentProp.value?.writeToken === ecn.writeToken) {
        await d
          .propertySet(issueKey, ECN_PROPERTY_KEY, {
            ...currentProp.value,
            writeToken: `aborted:${ecn.writeToken}`,
          })
          .catch(() => ({ status: 'unavailable' }));
      }

      if (!sealExcluded && !markerExcluded && !tokenExcluded) {
        return pending(reason + ' No immutable exclusion could be confirmed.', conflict);
      }
      return { propertyOk: false, kvsOk: false, conflict, errors: [reason] };
    };

    /**
     * Authoritative readback verification for:
     * - stage 'phase3': Jira property + fence + abort state
     * - stage 'marker': Phase 3 + head + commit marker + live publication intent
     * - stage 'sealed': Phase 3 + head + commit marker + final seal
     * Returns 'committed' | 'not-committed' | 'ambiguous'.
     */
    const verifyEffectiveCommit = async ({ stage = 'phase3' } = {}) => {
      const checkMarker = stage === 'marker' || stage === 'sealed';
      const checkSeal = stage === 'sealed';
      const checkIntent = checkMarker;
      const [rbProp, rbFence, rbAbortProp, rbAbortKv, rbMarker, rbHead, rbSeal, rbIntent] = await Promise.all([
        d.propertyGet(issueKey, ECN_PROPERTY_KEY).catch(() => ({ status: 'unavailable' })),
        d.propertyGet(issueKey, ECN_FENCE_PROPERTY_KEY).catch(() => ({ status: 'unavailable' })),
        d.propertyGet(issueKey, ECN_ABORT_PROPERTY_KEY).catch(() => ({ status: 'unavailable' })),
        d.kvsGet(ecnAbortKey(issueKey, ecn.writeToken)).catch(() => ({ status: 'unavailable' })),
        checkMarker
          ? d.kvsGet(ecnCommitKey(issueKey, ecn.writeToken)).catch(() => ({ status: 'unavailable' }))
          : null,
        checkMarker ? d.kvsGet(ecnHeadKey(issueKey)).catch(() => ({ status: 'unavailable' })) : null,
        checkSeal
          ? d.kvsGet(ecnSealKey(issueKey, ecn.writeToken)).catch(() => ({ status: 'unavailable' }))
          : null,
        checkIntent
          ? d.kvsGet(ecnIntentKey(issueKey, ecn.writeToken)).catch(() => ({ status: 'unavailable' }))
          : null,
      ]);
      if (
        rbProp.status === 'unavailable' ||
        rbFence.status === 'unavailable' ||
        rbAbortProp.status === 'unavailable' ||
        rbAbortKv.status === 'unavailable' ||
        (checkMarker && (rbMarker.status === 'unavailable' || rbHead.status === 'unavailable')) ||
        (checkSeal && rbSeal.status === 'unavailable') ||
        (checkIntent && rbIntent.status === 'unavailable')
      ) {
        return 'ambiguous';
      }
      const abortCheck = checkAbortRecord(ecn.writeToken, rbAbortProp);
      if (abortCheck.storageError || abortCheck.integrityError || rbAbortKv.status === 'found') {
        return 'not-committed';
      }
      if (rbProp.status !== 'found' || rbFence.status !== 'found') {
        return 'not-committed';
      }
      if (checkMarker && (rbMarker.status !== 'found' || rbHead.status !== 'found')) {
        return 'not-committed';
      }
      if (checkSeal && rbSeal.status !== 'found') {
        return 'not-committed';
      }
      if (
        checkIntent &&
        (rbIntent.status !== 'found' ||
          rbIntent.value?.owner !== lockOwner ||
          rbIntent.value?.writeToken !== ecn.writeToken ||
          rbIntent.value?.stateVersion !== ecn.stateVersion ||
          rbIntent.value?.leaseDeadline !== leaseDeadline ||
          rbIntent.value?.stateDigest !== pendingFence.stateDigest ||
          Date.now() >= rbIntent.value?.leaseDeadline)
      ) {
        return 'not-committed';
      }
      const rbNorm = normalizeEcn(rbProp.value, { fromStorage: true });
      const rbFenceErr = checkEcnFence(rbNorm.ecn, rbFence.value);
      const rbMarkerErr = checkMarker ? checkEcnCommitMarker(rbNorm.ecn, rbMarker.value) : null;
      const rbHeadErr = checkMarker ? checkEcnCommitMarker(rbNorm.ecn, rbHead.value) : null;
      const rbSealErr = checkSeal ? checkEcnSeal(rbNorm.ecn, rbSeal.value) : null;
      if (
        rbNorm.integrityErrors.length === 0 &&
        !rbFenceErr &&
        !rbMarkerErr &&
        !rbHeadErr &&
        !rbSealErr &&
        rbFence.value.stateDigest === pendingFence.stateDigest &&
        stateDigest(rbProp.value) === pendingFence.stateDigest &&
        (!checkMarker ||
          (rbMarker.value.stateDigest === pendingFence.stateDigest &&
            rbHead.value.stateDigest === pendingFence.stateDigest)) &&
        (!checkSeal ||
          (canonicalJson(rbSeal.value) === canonicalJson(sealPayload) &&
            matchesCurrentCommit(rbNorm.ecn, pendingFence.stateDigest, rbFence.value, rbMarker.value, rbHead.value, rbSeal.value))) &&
        rbNorm.ecn.writeToken === ecn.writeToken &&
        rbNorm.ecn.stateVersion === ecn.stateVersion &&
        rbNorm.ecn.changeRevision === ecn.changeRevision &&
        rbNorm.ecn.changeFingerprint === ecn.changeFingerprint
      ) {
        return 'committed';
      }
      return 'not-committed';
    };

    // Phase 1: Write pending tombstone (`committed: false`) BEFORE touching `specguard-ecn`.
    // Later phases cannot authorize release without the independent publication receipt.
    const tombstone = await d
      .propertySet(issueKey, ECN_FENCE_PROPERTY_KEY, pendingFence)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (tombstone.status !== 'ok') {
      return await abortWriteToken(`issue-property write failed: ${tombstone.error}`);
    }
    const ownedAfterTombstone = await verifyLockOwnership();
    if (!ownedAfterTombstone.ok) return await abortWriteToken(ownedAfterTombstone.error, true);

    // Phase 2: Write primary ECN payload (`specguard-ecn`).
    const prop = await d
      .propertySet(issueKey, ECN_PROPERTY_KEY, ecn)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    propertyOk = prop.status === 'ok';
    if (!propertyOk) return await abortWriteToken(`issue-property write failed: ${prop.error}`);

    // Re-verify lock ownership AFTER propertySet: if the lock expired mid-write,
    // abort across property + fence + abort log and reject as conflict.
    const ownedAfterWrite = await verifyLockOwnership();
    if (!ownedAfterWrite.ok) return await abortWriteToken(ownedAfterWrite.error, true);

    // Phase 3: Write `specguard-fence` (`committed: true`). Readers do NOT trust Phase 3
    // alone — publication intent, head, commit marker, and final seal are required.
    const committedFence = { ...pendingFence, committed: true };
    const fenceSaved = await d
      .propertySet(issueKey, ECN_FENCE_PROPERTY_KEY, committedFence)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));

    const phase3Readback = await verifyEffectiveCommit({ stage: 'phase3' });
    if (phase3Readback !== 'committed') {
      return await abortWriteToken(
        fenceSaved.status !== 'ok'
          ? `ecn commit fence write failed: ${fenceSaved.error ?? 'unavailable'}`
          : 'ecn commit fence verification failed after Phase 3 write',
      );
    }
    const ownedAfterFence = await verifyLockOwnership();
    if (!ownedAfterFence.ok) return await abortWriteToken(ownedAfterFence.error, true);

    // This token-specific intent has no TTL. Neither a seal nor lease expiry
    // makes the attempt readable. Recovery writes a fresh token under lock.
    const intentKey = ecnIntentKey(issueKey, ecn.writeToken);
    const intentSaved = await d
      .kvsSet(
        intentKey,
        {
          owner: lockOwner,
          stateVersion: ecn.stateVersion,
          stateDigest: pendingFence.stateDigest,
          writeToken: ecn.writeToken,
          leaseDeadline,
        },
        { keyPolicy: 'FAIL_IF_EXISTS' },
      )
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    const ownedAfterIntent = await verifyLockOwnership();
    if (intentSaved.status !== 'ok' || !ownedAfterIntent.ok) {
      return await abortWriteToken(
        ownedAfterIntent.error ?? `ecn publication intent write failed: ${intentSaved.error ?? 'kvs unavailable'}`,
        !ownedAfterIntent.ok,
      );
    }

    const headKey = ecnHeadKey(issueKey);
    await d.kvsSet(headKey, committedFence).catch(() => {});
    const storedHead = await d.kvsGet(headKey).catch(() => ({ status: 'unavailable' }));
    const ownedAfterHead = await verifyLockOwnership();
    if (!ownedAfterHead.ok || storedHead.status !== 'found' || checkEcnCommitMarker(ecn, storedHead.value) ||
        storedHead.value.stateDigest !== pendingFence.stateDigest) {
      return await abortWriteToken(ownedAfterHead.error ?? 'ECN commit marker head verification failed', !ownedAfterHead.ok);
    }

    const markerSaved = await d
      .kvsSet(ecnCommitKey(issueKey, ecn.writeToken), committedFence, { keyPolicy: 'FAIL_IF_EXISTS' })
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));

    const markerReadback = await verifyEffectiveCommit({ stage: 'marker' });
    const ownedAfterMarker = await verifyLockOwnership();
    if (!ownedAfterMarker.ok || markerReadback !== 'committed') {
      return await abortWriteToken(ownedAfterMarker.error ?? (markerSaved.status !== 'ok'
        ? `ecn commit marker write failed: ${markerSaved.error ?? 'kvs unavailable'}`
        : 'ecn commit marker verification failed after Phase 4 write'), !ownedAfterMarker.ok);
    }

    const sealedAt = Date.now();
    const sealPayload = {
      ...committedFence,
      lockSlot: lock.slot,
      status: 'committed',
      sealedAt,
      leaseDeadline,
      lockOwner,
    };
    const sealSaved = await d
      .kvsSet(ecnSealKey(issueKey, ecn.writeToken), sealPayload, { keyPolicy: 'FAIL_IF_EXISTS' })
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));

    const sealReadback = await verifyEffectiveCommit({ stage: 'sealed' });
    const ownedAfterSeal = await verifyLockOwnership();
    if (!ownedAfterSeal.ok || sealReadback !== 'committed') {
      return await abortWriteToken(ownedAfterSeal.error ?? (sealSaved.status !== 'ok'
        ? `ecn commit seal write failed: ${sealSaved.error ?? 'kvs unavailable'}`
        : 'ecn commit seal verification failed'), !ownedAfterSeal.ok);
    }

    // A delayed or lost DELETE response must not create a publication receipt.
    try {
      const removed = await d.kvsDelete(intentKey);
      if (removed === false || (removed?.status && removed.status !== 'ok')) {
        return pending('ECN intent removal failed.');
      }
    } catch {
      return pending('ECN intent removal could not be confirmed.');
    }
    const intent = await d.kvsGet(intentKey).catch(() => null);
    if (intent?.status !== 'missing') return pending('ECN intent removal could not be verified.');
    const owned = await verifyLockOwnership();
    if (!owned.ok) return pending(owned.error, true);

    // Bound the receipt by server creation time, not local request time.
    // On an ambiguous insert, wait out its acceptance window before deciding
    // that the receipt is missing. A later insertion cannot authorize release.
    const key = publicationKey(issueKey, ecn.writeToken);
    const validBefore = Math.min(leaseDeadline, Date.now() + PUBLICATION_WINDOW_MS);
    const receipt = { sealDigest: stateDigest(sealPayload), validBefore };
    await d.kvsSet(key, receipt, { keyPolicy: 'FAIL_IF_EXISTS' }).catch(() => {});
    let published = await d.kvsGet(key).catch(() => null);
    if (published?.status === 'missing') {
      // Race any delayed insert on the same immutable key. A late DELETE
      // cannot affect this decision, even after a successor takes the lock.
      await d.kvsSet(key, { status: 'aborted' }, { keyPolicy: 'FAIL_IF_EXISTS' }).catch(() => {});
      published = await d.kvsGet(key).catch(() => null);
      if (published?.status === 'missing') {
        const remaining = validBefore + ECN_LOCK_SAFETY_MARGIN_MS - Date.now();
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
        published = await d.kvsGet(key).catch(() => null);
      }
    }
    // A receipt alone must not authorize a read while ownership is being
    // checked or if the lock disappeared and all abort writes also fail.
    const ownedAfterReceipt = await verifyLockOwnership();
    if (!ownedAfterReceipt.ok) return pending(ownedAfterReceipt.error, true);
    if (published?.status === 'missing' || published?.value?.status === 'aborted') {
      return pending('No timely ECN publication receipt.');
    }
    // This attests to ownership after the insert attempt, even if readback is
    // down. A later reader still needs both server timestamps in order.
    const confirmation = confirmationKey(issueKey, ecn.writeToken);
    await d.kvsSet(confirmation, { receiptDigest: stateDigest(receipt) }, { keyPolicy: 'FAIL_IF_EXISTS' })
      .catch(() => {});
    const confirmed = await d.kvsGet(confirmation).catch(() => null);
    const ownedAfterConfirmation = await verifyLockOwnership();
    if (!ownedAfterConfirmation.ok || !published || published.status === 'unavailable' ||
        (published.status === 'found' && !Number.isFinite(published.createdAt)) ||
        confirmed?.status !== 'found' || !Number.isFinite(confirmed.createdAt)) {
      // The insert may already have succeeded. Avoid reporting rejection or a
      // durable pending state when we cannot read the decision itself.
      keepLockForPending = true;
      return {
        propertyOk: false, kvsOk: false, status: 'verification-unavailable',
        ...(!ownedAfterConfirmation.ok ? { conflict: true } : {}),
        errors: [ownedAfterConfirmation.error ?? 'Cannot verify the publication receipt or ownership confirmation. Verify the issue before retrying.'],
      };
    }
    if (!validPublication(published, sealPayload, confirmed)) return pending('No timely ECN publication receipt.');

    // Keep the same lock through audit read/modify/write so later changes
    // cannot silently replace an event read from the same audit snapshot.
    if (options.auditEntry) {
      const entry = { ...options.auditEntry, changeRevision: ecn.changeRevision };
      auditRes = await appendAudit(issueKey, entry, d, verifyLockOwnership);
    }
    if (previousToken && previousToken !== lockOwner) {
      await retirePreviousProofs(issueKey, previousToken, pendingFence.stateDigest, lock, d);
    }
  } finally {
    if (lock?.status === 'ok' && !keepLockForPending) {
      const rel = await releaseLockSafely(d, lockKey, lockOwner);
      if (rel.status !== 'ok') {
        lockReleaseWarning = 'The distributed ECN write lock could not be released cleanly. Reload to verify the gate.';
      }
    }
    activeEcnWrites.delete(issueKey);
  }

  if (lockReleaseWarning) {
    errors.push(lockReleaseWarning);
  }

  const kv = await d
    .kvsSet(ecnKey(issueKey), { ...ecn, _mirror: true })
    .catch((err) => ({ status: 'unavailable', error: errText(err) }));
  const kvsOk = kv.status === 'ok';
  if (!kvsOk) {
    errors.push(`kvs write failed: ${kv.error}`);
    // Best-effort purge of any stale KVS mirror on write failure.
    await d.kvsDelete(ecnKey(issueKey)).catch(() => {});
  }

  return { propertyOk, kvsOk, errors, auditRes, lockReleased: !lockReleaseWarning };
}

function storageFailureError(saveResult) {
  if (saveResult.status === 'verification-unavailable') {
    return { status: saveResult.status, ...(saveResult.conflict ? { conflict: true } : {}), error: saveResult.errors.join(' ') };
  }
  if (saveResult.pending) {
    return {
      pending: true,
      status: saveResult.status ?? 'pending-reconciliation',
      ...(saveResult.conflict ? { conflict: true } : {}),
      error:
        'SpecGuard ECN publication is pending reconciliation (' +
        saveResult.errors.join('; ') +
        '). Do not assume this change was rejected or approved; reload the SpecGuard ECN panel to verify the authoritative state.',
    };
  }
  if (saveResult.conflict) {
    return {
      conflict: true,
      error:
        'SpecGuard rejected this stale update because the ECN changed concurrently (' +
        saveResult.errors.join('; ') +
        '). Reload the SpecGuard ECN panel and review the latest revision before retrying.',
    };
  }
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
    ? `Saved to primary issue property with a storage warning: ${saveResult.errors.join('; ')}`
    : undefined;
}

async function readAudit(issueKey, d) {
  const prop = await d
    .propertyGet(issueKey, AUDIT_PROPERTY_KEY)
    .catch(() => ({ status: 'unavailable' }));
  if (prop.status === 'found' && Array.isArray(prop.value)) {
    return { audit: prop.value, trusted: true };
  }
  // A cached log is safe to display, but may be stale if the primary read failed.
  const kv = await d.kvsGet(auditKey(issueKey)).catch(() => ({ status: 'unavailable' }));
  const cached = kv.status === 'found' && Array.isArray(kv.value);
  return {
    audit: cached ? kv.value : [],
    trusted: prop.status === 'missing' && (cached || kv.status === 'missing'),
  };
}

export async function loadAudit(issueKey, deps = {}) {
  return (await readAudit(issueKey, storageDeps(deps))).audit;
}

/**
 * Append an entry to the issue's rolling operational audit log (retains the
 * latest `AUDIT_CAP` = 50 events per issue). Returns `{ audit, warning }` so
 * UI actions refresh the panel immediately and surface any audit write warning.
 */
export async function appendAudit(issueKey, entry, deps = {}, verifyLock) {
  const d = storageDeps(deps);
  try {
    const { audit: log, trusted } = await readAudit(issueKey, d);
    if (verifyLock && !(await verifyLock()).ok) {
      return { audit: log, propertyOk: false, kvsOk: false, warning: 'Audit log warning: lock lost before append.' };
    }
    if (!trusted) {
      return {
        audit: log,
        propertyOk: false,
        kvsOk: false,
        warning: 'Audit log warning: could not read existing history safely. No audit entry was written.',
      };
    }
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
    if (verifyLock && !(await verifyLock()).ok) {
      return {
        audit: capped,
        propertyOk: propRes?.status === 'ok',
        kvsOk: false,
        warning: 'Audit log warning: lock lost during append. Reload to verify the latest history.',
      };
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
  needsUpgrade = false,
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
    !needsUpgrade &&
    !storageBlocked &&
    !integrityBlocked &&
    !droppedChangesBlocked &&
    !noDataBlocked &&
    !criticalImpactBlocked &&
    !complianceBlocked;

  const blockers = [];
  const blockingReasons = [];
  const validatorMessages = [];

  if (needsUpgrade) {
    const detail = 'Legacy ECN requires a verified save and fresh manual sign-offs before release.';
    blockers.push({ source: 'integrity', level: 'critical', status: 'fail', label: 'Legacy ECN', detail });
    blockingReasons.push(detail);
    validatorMessages.push(detail);
  }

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
    hasChangeData && !needsUpgrade && !storageBlocked && !integrityBlocked && !droppedChangesBlocked;

  return {
    releaseReady,
    blocked: !releaseReady,
    gateStatus: releaseReady ? 'READY' : 'BLOCKED',
    scoreTrusted,
    needsUpgradeBlocked: Boolean(needsUpgrade),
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
    needsUpgrade: meta.needsUpgrade,
    integrityErrors: meta.integrityErrors ?? [],
  });
  return { impact, compliance, hasChangeData, gate };
}

export async function assessIssue(issueKey, deps = {}) {
  const { ecn, droppedChangeIds, integrityErrors, source, storageErrors, needsUpgrade } = await loadEcn(
    issueKey,
    deps,
  );
  const { impact, compliance, hasChangeData, gate } = assess(ecn, {
    needsUpgrade,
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
  try {
    const res = await api.asUser().requestJira(
      route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`,
      { headers: { Accept: 'application/json' } },
    );
    const body = await res.json().catch(() => null);
    const list = Array.isArray(body?.issueTypes) ? body.issueTypes : body?.values;
    if (res.ok && Array.isArray(list) && list.length > 0) {
      const standard = list.filter((it) => !it.subtask);
      const taskMatch = standard.find((it) => /^task$/i.test(String(it.name ?? '')));
      const chosen = taskMatch ?? standard[0] ?? list[0];
      if (chosen?.id) return { id: String(chosen.id) };
    }
  } catch {
    // Keep the original issue type if the caller cannot read create metadata.
  }
  return { name: 'Task' };
}

async function createJiraIssue(fields, verifyRetry) {
  const attemptPost = async (candidateFields) => {
    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: candidateFields }),
    };
    try {
      const res = await api.asUser().requestJira(route`/rest/api/3/issue`, request);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.key) return { key: body.key };
      return { error: jiraErrorText(body), status: res.status, body };
    } catch (err) {
      return { error: errText(err) };
    }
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
      if (verifyRetry) {
        const check = await verifyRetry();
        if (!check.ok) return { error: check.reason };
      }
      res = await attemptPost(patched);
      if (res.key) return { key: res.key };
    }
  }
  // A lost response or a server error can leave a created issue without a returned key.
  const uncertain = !res.status || res.status < 400 || res.status === 408 || res.status >= 500;
  return { error: res.error, uncertain };
}

async function resolveFallbackLinkTypeName() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issueLinkType`, {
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
  return null;
}

async function linkJiraIssues(inwardKey, outwardKey, verifyRetry) {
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
    try {
      const res = await api.asUser().requestJira(route`/rest/api/3/issueLink`, request);
      if (res.ok) return { linked: true, linkType: typeName };
      const body = await res.json().catch(() => null);
      return { linked: false, status: res.status, error: jiraErrorText(body) };
    } catch (err) {
      return { linked: false, error: errText(err) };
    }
  };

  const primary = await tryLink('Relates');
  if (primary.linked) return primary;

  if (primary.status === 400 || primary.status === 404) {
    const fallbackType = await resolveFallbackLinkTypeName();
    if (fallbackType && fallbackType !== 'Relates') {
      if (verifyRetry) {
        const check = await verifyRetry();
        if (!check.ok) return { linked: false, error: check.reason };
      }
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
// Authorization helpers for UI mutations and Rovo task creation
// ---------------------------------------------------------------------------

async function checkWritePermission(key, scope, deps) {
  const project = scope === 'project';
  const required = project ? 'CREATE_ISSUES' : 'EDIT_ISSUES';
  if (project) {
    if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(key)) {
      return { ok: false, error: 'A valid target Jira project key is required.' };
    }
  } else if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
    return { ok: false, error: 'A valid target Jira issue key is required.' };
  }
  const verify = deps.verifyPermissions ?? jiraVerifyUserPermissions;
  try {
    const check = await verify(key, scope);
    if (check?.ok === true && Array.isArray(check.permissions)) {
      if (check.permissions.includes(required)) return check;
      return { ok: false, error: `Jira permission ${required} is required on ${scope} ${key}.` };
    }
  } catch {
    // A missing user context or unavailable permission service must block writes.
  }
  return { ok: false, error: `Could not verify Jira permission ${required} on ${scope} ${key}. Action blocked.` };
}

async function requireIssueMutationPermission(issueKey, context, deps, options = {}) {
  const accountId = typeof context?.accountId === 'string' ? context.accountId.trim() : '';
  if (!accountId) {
    return { ok: false, error: 'Authenticated Jira user context (accountId) is required for this action.' };
  }
  const check = await checkWritePermission(issueKey, 'issue', deps);
  if (!check.ok) return check;
  const granted = new Set(check.permissions);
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

function canRewritePreset({ integrityErrors, storageErrors, source, primaryMissing }) {
  if (source === 'kvs') return primaryMissing === true;
  return storageErrors.every((e) => /ECN commit (fence|marker|seal) is missing/i.test(e)) &&
    integrityErrors.every((e) =>
      /ECN publication is incomplete|does not match (committed|commit marker|commit seal)|commit (fence|marker|seal) is|was (permanently )?aborted after|was produced after lock lease expiry/i.test(e),
    );
}

function hasFenceConflict(integrityErrors, storageErrors = []) {
  return (
    (Array.isArray(integrityErrors) &&
      integrityErrors.some((e) =>
        /does not match (committed|commit marker|commit seal)|stale overwrite|lags behind|commit (fence|marker|seal)|was (permanently )?aborted after|was produced after lock lease expiry/i.test(
          String(e),
        ),
      )) ||
    (Array.isArray(storageErrors) &&
      storageErrors.some((e) => /ECN write lock active/i.test(String(e))))
  );
}

async function buildAuthoritativeMutationResponse(issueKey, saved, deps) {
  const fresh = await assessIssue(issueKey, deps);
  const { auditRes } = saved;
  const audit = auditRes?.audit ?? (await loadAudit(issueKey, deps));
  return {
    ecn: fresh.ecn,
    impact: fresh.impact,
    compliance: fresh.compliance,
    hasChangeData: fresh.hasChangeData,
    gate: fresh.gate,
    droppedChangeIds: fresh.droppedChangeIds,
    integrityErrors: fresh.integrityErrors,
    storageErrors: fresh.storageErrors,
    dataSource: fresh.source,
    audit,
    storageWarning: mergeWarnings(storageWarning(saved), auditRes?.warning) ?? null,
  };
}

async function buildFailedMutationResponse(context, saved, deps) {
  const base = storageFailureError(saved);
  const authoritative = await handleGetAssessment({ context }, deps).catch(() => null);
  if ((saved.pending || saved.status === 'verification-unavailable') && authoritative?.gate) {
    // A successor may have already changed the issue. Never attribute its
    // approval or score to the pending attempt in this mutation response.
    authoritative.ecn.manualSignoffs = [];
    authoritative.ecn.confirmedManualIds = [];
    authoritative.storageErrors.push(saved.pending
      ? 'ECN publication is pending reconciliation.' : 'ECN publication could not be verified.');
    Object.assign(authoritative, assess(authoritative.ecn, authoritative));
  }
  return {
    ...base,
    ...(authoritative && !authoritative.error ? { authoritative } : {}),
  };
}

function droppedChangesError(ids) {
  return {
    error: `Invalid component changes were dropped (${ids.join(', ')}). Apply a clean ECN scenario before changing profiles or recording sign-offs.`,
  };
}

export async function handleGetAssessment(req = {}, deps = {}) {
  try {
    const { context } = req ?? {};
    const issueKey = normalizeIssueKey(context?.extension?.issue?.key);
    if (!issueKey) {
      return errorPayload(new Error('Jira issue key is missing from resolver context.'));
    }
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

export async function handleSetProfile(req = {}, deps = {}) {
  try {
    const { payload, context } = req ?? {};
    const issueKey = normalizeIssueKey(context?.extension?.issue?.key);
    if (!issueKey) {
      return { error: 'Jira issue key is missing from resolver context.' };
    }
    if (!Object.hasOwn(PROFILES, payload?.profile)) {
      return { error: `Unknown compliance profile: ${String(payload?.profile)}` };
    }
    const auth = await requireIssueMutationPermission(issueKey, context, deps);
    if (!auth.ok) return { error: auth.error };

    const loaded = await loadEcn(issueKey, deps);
    const { ecn, droppedChangeIds, integrityErrors, storageErrors } = loaded;
    // Mutations must never run on top of unreadable or corrupt primary state:
    // the in-memory fallback could otherwise be written back as authoritative.
    if (storageErrors.length > 0 || integrityErrors.length > 0) {
      return {
        ...(hasFenceConflict(integrityErrors, storageErrors) ? { conflict: true } : {}),
        error: `Cannot update profile while primary storage is unreadable or record integrity failed (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    if (droppedChangeIds.length > 0) return droppedChangesError(droppedChangeIds);
    const stalePayload = checkExpectedPayloadVersion(payload, ecn);
    if (stalePayload) return stalePayload;
    const expected = captureExpectedState(loaded);
    ecn.profile = payload.profile;
    const saved = await saveEcn(issueKey, ecn, deps, {
      expected,
      auditEntry: { action: 'profile-changed', profile: payload.profile, by: auth.accountId },
    });
    if (!saved.propertyOk) return await buildFailedMutationResponse(context, saved, deps);

    return await buildAuthoritativeMutationResponse(issueKey, saved, deps);
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleConfirmManualItem(req = {}, deps = {}) {
  try {
    const { payload, context } = req ?? {};
    const issueKey = normalizeIssueKey(context?.extension?.issue?.key);
    if (!issueKey) {
      return { error: 'Jira issue key is missing from resolver context.' };
    }
    const ruleId = typeof payload?.ruleId === 'string' ? payload.ruleId.trim() : '';
    const revoke = Boolean(payload?.revoke);
    const approverRole = typeof payload?.approverRole === 'string' ? payload.approverRole.trim() : '';

    // Check caller permissions before reading ECN state (a legacy KVS read can auto-migrate via asApp).
    const auth = await requireIssueMutationPermission(issueKey, context, deps, {
      requireApprovalAuthority: true,
      requireProjectAdmin: !revoke && approverRole === 'compliance-lead',
    });
    if (!auth.ok) return { error: auth.error };

    const loaded = await loadEcn(issueKey, deps);
    const { ecn, droppedChangeIds, integrityErrors, storageErrors } = loaded;
    if (storageErrors.length > 0 || integrityErrors.length > 0) {
      return {
        ...(hasFenceConflict(integrityErrors, storageErrors) ? { conflict: true } : {}),
        error: `Cannot record compliance sign-off while storage or record integrity errors are present (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    if (droppedChangeIds.length > 0) return droppedChangesError(droppedChangeIds);
    if (ecn.changes.length === 0) {
      return {
        error: 'Apply or record an ECN component change before signing off manual compliance items.',
      };
    }
    const stalePayload = checkExpectedPayloadVersion(payload, ecn);
    if (stalePayload) return stalePayload;
    const expected = captureExpectedState(loaded);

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
        error: `For "${ruleId}", your self-declared discipline role must be ${allowed}. SpecGuard verifies only your Jira permissions.`,
      };
    }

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

    const saved = await saveEcn(issueKey, ecn, deps, {
      expected,
      auditEntry: {
        action: revoke ? 'manual-item-revoked' : 'manual-item-confirmed',
        ruleId,
        approverRole: revoke ? undefined : approverRole,
        changeFingerprint: currentFingerprint,
        by: auth.accountId,
      },
    });
    if (!saved.propertyOk) return await buildFailedMutationResponse(context, saved, deps);

    return await buildAuthoritativeMutationResponse(issueKey, saved, deps);
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleApplyDemoChange(req = {}, deps = {}) {
  try {
    const { payload, context } = req ?? {};
    const issueKey = normalizeIssueKey(context?.extension?.issue?.key);
    if (!issueKey) {
      return { error: 'Jira issue key is missing from resolver context.' };
    }
    const variant = payload?.variant;
    if (variant !== 'can' && variant !== 'ldo') {
      return {
        error: `Unknown demo change variant: "${String(variant)}". Expected "can" or "ldo".`,
      };
    }

    const auth = await requireIssueMutationPermission(issueKey, context, deps);
    if (!auth.ok) return { error: auth.error };

    const loaded = await loadEcn(issueKey, deps);
    const { integrityErrors, storageErrors } = loaded;
    // Allow a clean scenario rewrite under lock to recover an uncommitted/missing-fence
    // record, while still blocking on storage read outages or BOM/record corruption.
    if (!canRewritePreset(loaded)) {
      return {
        ...(hasFenceConflict(integrityErrors, storageErrors) ? { conflict: true } : {}),
        error: `Cannot apply a new ECN scenario while primary storage is unreadable or record integrity failed (${[...storageErrors, ...integrityErrors].join('; ')}).`,
      };
    }
    const stalePayload = checkExpectedPayloadVersion(payload, loaded.ecn);
    if (stalePayload) return stalePayload;
    // Compare against the displayed cache, but derive no new state or counters from it.
    const ecn = loaded.source === 'kvs' ? defaultEcn() : loaded.ecn;
    const expected = captureExpectedState({ ...loaded, ecn });
    const invalidatedSignoffs = Array.isArray(ecn.manualSignoffs) ? ecn.manualSignoffs.length : 0;

    // Clean recovery must not certify a profile or BOM from an unverified snapshot.
    const recovering = storageErrors.length > 0 || integrityErrors.length > 0;
    if (recovering) {
      ecn.bom = DEMO_BOM;
      ecn.profile = defaultEcn().profile;
    }

    ecn.changes = variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
    ecn.changeRevision = (Number.isInteger(ecn.changeRevision) && ecn.changeRevision > 0 ? ecn.changeRevision : 0) + 1;
    ecn.changeFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
    // Any engineering change invalidates prior manual compliance sign-offs.
    ecn.manualSignoffs = [];
    ecn.confirmedManualIds = [];

    const saved = await saveEcn(issueKey, ecn, deps, {
      expected,
      allowDroppedRecovery: true,
      allowFenceRecovery: recovering || !expected.existed,
      auditEntry: {
        action: 'demo-change-applied',
        variant,
        changeFingerprint: ecn.changeFingerprint,
        ...(invalidatedSignoffs > 0 ? { invalidatedSignoffs } : {}),
        by: auth.accountId,
      },
    });
    if (!saved.propertyOk) return await buildFailedMutationResponse(context, saved, deps);

    return await buildAuthoritativeMutationResponse(issueKey, saved, deps);
  } catch (err) {
    return errorPayload(err);
  }
}

export async function handleListProjects(_req = {}, deps = {}) {
  try {
    if (deps.listProjects) return await deps.listProjects();
    const res = await api.asUser().requestJira(
      route`/rest/api/3/project/search?maxResults=50`,
      { headers: { Accept: 'application/json' } },
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(body?.values)) return { projects: [] };
    const projects = body.values
      .filter((p) => p?.key)
      .map((p) => ({
        key: p.key,
        name: p.name ?? p.key,
        style: p.style ?? 'classic',
        simplified: Boolean(p.simplified),
      }));
    return { projects };
  } catch (err) {
    return { projects: [], error: errText(err) };
  }
}

export async function handleSeedDemoIssues(req = {}, deps = {}) {
  let projectKey = 'ECU';
  const created = [];
  const failures = [];
  const warnings = [];
  const pending = [];
  try {
    const { payload, context } = req ?? {};
    const requestedProject =
      typeof payload?.projectKey === 'string' && payload.projectKey.trim().length > 0
        ? payload.projectKey.trim().toUpperCase()
        : null;
    const contextProject =
      typeof context?.extension?.project?.key === 'string' && context.extension.project.key.trim().length > 0
        ? context.extension.project.key.trim().toUpperCase()
        : null;
    projectKey = requestedProject ?? contextProject ?? 'ECU';
    const check = await checkWritePermission(projectKey, 'project', deps);
    if (!check.ok) return { projectKey, created: [], failures: [], error: check.error };
    const createIssue = deps.createIssue ?? createJiraIssue;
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
      if (result?.key) {
        const ecn = defaultEcn();
        const seedExpected = {
          existed: false,
          changeRevision: 0,
          changeFingerprint: ecn.changeFingerprint,
          stateVersion: 0,
        };
        ecn.changes = seed.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
        ecn.changeRevision = 1;
        ecn.changeFingerprint = computeChangeFingerprint(ecn.bom, ecn.changes);
        const saved = await saveEcn(result.key, ecn, deps, {
          expected: seedExpected,
          auditEntry: {
            action: 'demo-seeded',
            variant: seed.variant,
            changeFingerprint: ecn.changeFingerprint,
            by: context?.accountId ?? 'console-seed',
          },
        });
        if (saved.pending || saved.status === 'verification-unavailable') {
          pending.push({
            issueKey: result.key, pending: Boolean(saved.pending), status: saved.status,
            message: 'Open the existing issue and verify its SpecGuard panel before retrying. Do not seed it again.',
          });
          continue;
        }
        if (!saved.propertyOk) {
          failures.push({
            issueKey: result.key,
            summary: seed.summary,
            error: `Issue ${result.key} was created but its ECN record could not be stored to authoritative issue properties (${saved.errors.join('; ')}). Open the issue and use Apply demo in the SpecGuard ECN panel.`,
          });
          continue;
        }
        const { auditRes } = saved;
        const warn = mergeWarnings(storageWarning(saved), auditRes.warning);
        if (warn) warnings.push(`${result.key}: ${warn}`);
        created.push(result.key);
      } else {
        failures.push({ summary: seed.summary, error: result?.error ?? 'issue creation failed' });
      }
    }
  } catch (err) {
    if (!created.length && !pending.length) return { projectKey, created, failures, error: errText(err) };
    failures.push({ summary: 'Seeding interrupted', error: errText(err) });
  }
  return {
    projectKey, created, failures,
    ...(pending.length ? { pending } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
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
  const direct = normalizeIssueKey(issue?.key);
  if (direct) return direct;
  if (issue?.id) {
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issue.id}`, {
        headers: { Accept: 'application/json' },
      });
      const body = await res.json().catch(() => null);
      const resolved = normalizeIssueKey(body?.key);
      if (resolved) return resolved;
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
  try {
    const res = await api.asUser().requestJira(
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

async function jiraSearchIssues(jql, maxResults) {
  const attempts = [
    () =>
      api.asUser().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jql, fields: ['summary'], maxResults }),
      }),
    () =>
      api.asUser().requestJira(route`/rest/api/3/search?jql=${jql}&fields=summary&maxResults=${maxResults}`, {
        headers: { Accept: 'application/json' },
      }),
  ];
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      if (res.status === 401 || res.status === 403) return null;
      const body = await res.json().catch(() => null);
      if (res.ok && Array.isArray(body?.issues)) return body.issues;
    } catch {
      // Try the alternate search endpoint with the same caller.
    }
  }
  return null;
}

async function jiraSearchIssueByKey(issueKey) {
  const issues = await jiraSearchIssues(`key = "${issueKey}"`, 1);
  if (!issues) return { status: 'unavailable' };
  const hit = issues.find((issue) => normalizeIssueKey(issue?.key) === issueKey);
  return hit
    ? { status: 'found', key: hit.key, summary: hit.fields?.summary ?? '' }
    : { status: 'not-found' };
}

async function jiraSearchEcnIssues() {
  const issues = await jiraSearchIssues('labels = specguard-ecn ORDER BY created ASC', 20);
  if (!issues) return null;
  return Promise.all(
    issues.filter((issue) => issue?.key).map(async (issue) => {
      const { ecn } = await loadEcn(issue.key);
      return {
        key: issue.key,
        summary: issue.fields?.summary ?? '',
        hasChangeData: ecn.changes.length > 0,
      };
    }),
  );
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
    const { ecn, droppedChangeIds, integrityErrors, source, storageErrors, needsUpgrade } = await loadEcn(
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
      needsUpgrade,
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

function taskDispatchError(resolved, error) {
  return { ...resolved, autoSwitchAllowed: false, created: [], failures: [], linkFailures: [], error };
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
    const projectKey = issueKey.split('-')[0];
    // Check both scopes as the caller before loading an ECN.
    const create = await checkWritePermission(projectKey, 'project', deps);
    if (!create.ok) return taskDispatchError(resolved, create.error);
    const edit = await checkWritePermission(issueKey, 'issue', deps);
    if (!edit.ok) return taskDispatchError(resolved, edit.error);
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

    const specs = generateDownstreamTasks(impact, compliance);
    return await dispatchTasks(resolved, projectKey, ecn, specs, storageDeps(deps));
  } catch (err) {
    return errorPayload(err);
  }
}

function isValidTasksRecord(record, maxRevision) {
  return Boolean(
    record &&
    Number.isInteger(record.changeRevision) &&
    record.changeRevision >= 1 &&
    record.changeRevision <= maxRevision &&
    typeof record.changeFingerprint === 'string' &&
    record.changeFingerprint.length > 0 &&
    typeof record.pending === 'boolean' &&
    Array.isArray(record.tasks) &&
    record.tasks.every((task) => typeof task?.key === 'string' && task.key && (
      task.domain === null
        ? task.linked === true || task.linked === null
        : typeof task.domain === 'string' && task.domain && typeof task.linked === 'boolean'
    )),
  );
}

async function dispatchTasks(resolved, projectKey, ecn, specs, deps) {
  const { issueKey, requestedIssueKey } = resolved;
  const { changeRevision, changeFingerprint } = ecn;
  // Jira issue properties have no conditional write. Serialize overlapping Rovo
  // invocations, and isolate each revision's reservation in its own property key
  // (`specguard-downstream-r<rev>`) so a delayed older completion can never overwrite a newer revision.
  const revPropKey = tasksRevisionPropertyKey(changeRevision);
  const lockKey = dispatchKey(issueKey);
  const owner = randomUUID();
  const lock = await acquireLock(deps, lockKey, owner, 120_000);
  if (lock.status !== 'ok') {
    return taskDispatchError(resolved, `Cannot reserve task creation for ${issueKey}. Another request may be running.`);
  }
  const verifyDispatch = () => verifyLease(deps, lockKey, lock);
  let completed;
  try {
    // Assessment may predate this lock. Reject stale or legacy specs before even
    // migrating or reserving tasks. ECN writers check this lock in turn.
    const fresh = await loadEcn(issueKey, deps);
    if (
      fresh.source !== 'issue-property' ||
      fresh.needsUpgrade ||
      fresh.storageErrors.length ||
      fresh.integrityErrors.length ||
      fresh.droppedChangeIds.length ||
      stateDigest(fresh.ecn) !== stateDigest(ecn) ||
      !(await verifyDispatch()).ok
    ) {
      return taskDispatchError(resolved, 'ECN changed or could not be verified before dispatch. Retry with the latest revision.');
    }

    const writeRevisionRecord = async (payload) => {
      if (!(await verifyDispatch()).ok) return { status: 'unavailable', error: 'Task dispatch lock lost.' };
      // Authoritative per-revision key first; never lets an older revision clobber a newer one.
      const revRes = await deps
        .propertySet(issueKey, revPropKey, payload)
        .catch((err) => ({ status: 'unavailable', error: errText(err) }));
      if (revRes.status !== 'ok') return revRes;
      // Best-effort legacy summary key mirror only when it does not already hold a newer revision.
      const legacyCur = await deps.propertyGet(issueKey, TASKS_PROPERTY_KEY).catch(() => ({ status: 'unavailable' }));
      if (
        legacyCur.status === 'missing' ||
        (legacyCur.status === 'found' &&
          (!Number.isInteger(legacyCur.value?.changeRevision) || legacyCur.value.changeRevision <= changeRevision))
      ) {
        if (!(await verifyDispatch()).ok) return { status: 'unavailable', error: 'Task dispatch lock lost.' };
        await deps.propertySet(issueKey, TASKS_PROPERTY_KEY, payload).catch(() => {});
      }
      return { status: 'ok' };
    };

    // Full side-effect guard: verify dispatch lock ownership, full ECN commit proof
    // (primary + fence + head + commit marker + seal + abort + no ECN write lock),
    // and (when reserved) that the per-revision reservation has not been altered.
    const verifyDispatchPreconditions = async (expectedReservation) => {
      if (!(await verifyDispatch()).ok) {
        return { ok: false, reason: 'Task dispatch lock lost.', lockLost: true };
      }
      const live = await loadEcn(issueKey, deps);
      if (
        live.source !== 'issue-property' ||
        live.needsUpgrade ||
        live.storageErrors.length > 0 ||
        live.integrityErrors.length > 0 ||
        live.droppedChangeIds.length > 0 ||
        live.digest !== fresh.digest
      ) {
        return { ok: false, reason: 'ECN changed or could not be verified during dispatch.', ecnChanged: true };
      }
      if (expectedReservation) {
        const expectedResDigest = stateDigest(expectedReservation);
        const curRev = await deps.propertyGet(issueKey, revPropKey).catch(() => ({ status: 'unavailable' }));
        if (curRev.status !== 'found' || stateDigest(curRev.value) !== expectedResDigest) {
          return {
            ok: false,
            reason: 'Could not verify the original task reservation.',
            reservationChanged: true,
          };
        }
        // Also respect legacy single-key overwrite if a newer revision exists in legacy storage.
        const curLegacy = await deps.propertyGet(issueKey, TASKS_PROPERTY_KEY).catch(() => ({ status: 'unavailable' }));
        if (curLegacy.status === 'unavailable') {
          return { ok: false, reason: 'Could not verify legacy task reservation.', reservationChanged: true };
        }
        if (
          curLegacy.status === 'found' &&
          Number.isInteger(curLegacy.value?.changeRevision) &&
          curLegacy.value.changeRevision > changeRevision
        ) {
          return {
            ok: false,
            reason: 'A newer ECN revision task reservation already exists.',
            reservationChanged: true,
          };
        }
      }
      // A lease can expire during any of the reads above.
      if (!(await verifyDispatch()).ok) {
        return { ok: false, reason: 'Task dispatch lock lost.', lockLost: true };
      }
      return { ok: true };
    };

    // Read per-revision authoritative property first; fall back to legacy single-key
    // `specguard-downstream` only when the per-revision property is missing.
    const revPrior = await deps
      .propertyGet(issueKey, revPropKey)
      .catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (revPrior.status === 'unavailable') {
      return taskDispatchError(resolved, `Cannot verify existing downstream tasks for ${issueKey}.`);
    }
    const legacyPrior = revPrior.status === 'found'
      ? { status: 'skipped' }
      : await deps.propertyGet(issueKey, TASKS_PROPERTY_KEY).catch((err) => ({ status: 'unavailable', error: errText(err) }));
    if (legacyPrior.status === 'unavailable') {
      return taskDispatchError(resolved, `Cannot verify existing downstream tasks for ${issueKey}.`);
    }

    let record = null;
    if (revPrior.status === 'found') {
      if (!isValidTasksRecord(revPrior.value, changeRevision) || revPrior.value.changeRevision !== changeRevision) {
        return taskDispatchError(resolved, `Cannot verify existing downstream tasks for ${issueKey}.`);
      }
      record = revPrior.value;
    } else if (legacyPrior.status === 'found') {
      if (!isValidTasksRecord(legacyPrior.value, changeRevision)) {
        return taskDispatchError(resolved, `Cannot verify existing downstream tasks for ${issueKey}.`);
      }
      if (legacyPrior.value.changeRevision === changeRevision) {
        record = legacyPrior.value;
      }
    } else {
      // Save legacy keys before they roll out of the audit. Older entries do not
      // identify individual domains or which links failed.
      const { audit, trusted } = await readAudit(issueKey, deps);
      if (!trusted) return taskDispatchError(resolved, `Cannot verify prior task creation for ${issueKey}.`);
      const last = audit.findLast((event) =>
        event?.action === 'demo-change-applied' || event?.action === 'demo-seeded' ||
        (event?.action === 'downstream-tasks-created' && event.tasks?.length),
      );
      if (last?.action === 'downstream-tasks-created' && (!last.changeRevision || last.changeRevision === changeRevision)) {
        if (!Array.isArray(last.tasks) || !last.tasks.every((key) => typeof key === 'string' && key)) {
          return taskDispatchError(resolved, `Cannot verify prior task creation for ${issueKey}.`);
        }
        const linked = last.linkedCount === last.tasks.length ? true : null;
        record = {
          changeRevision,
          changeFingerprint,
          pending: false,
          tasks: last.tasks.map((key) => ({ key, domain: null, linked })),
        };
        const preMig = await verifyDispatchPreconditions(null);
        if (!preMig.ok) return taskDispatchError(resolved, preMig.reason);
        const migrated = await writeRevisionRecord(record);
        if (migrated.status !== 'ok') {
          return taskDispatchError(resolved, `Cannot preserve existing task keys for ${issueKey}.`);
        }
      }
    }

    // Applying an engineering change advances the revision. A conflicting
    // fingerprint within that revision cannot safely invalidate a reservation.
    const sameRevision = record?.changeRevision === changeRevision;
    if (sameRevision && record.changeFingerprint !== changeFingerprint) {
      return taskDispatchError(resolved, `Cannot verify the task fingerprint for ${issueKey} revision ${changeRevision}.`);
    }
    if (sameRevision && record.pending) {
      return taskDispatchError(resolved, `A previous dispatch for ${issueKey} is unconfirmed. Check Jira for existing tasks before creating more.`);
    }
    const tasks = sameRevision ? record.tasks : [];
    const legacy = tasks.some((task) => task.domain === null);
    const existing = tasks.filter((task) => legacy || specs.some((spec) => spec.domain === task.domain));
    const missing = legacy ? [] : specs.filter((spec) => !existing.some((task) => task.domain === spec.domain));
    if (missing.length === 0) {
      completed = {
        ...resolved,
        created: [],
        existing,
        failures: [],
        linkFailures: [],
        allLinked: existing.length > 0 && existing.every((task) => task.linked),
        note: legacy
          ? `Earlier tasks are recorded for ${issueKey}. Check Jira for their individual domains and links.`
          : `No new downstream tasks are needed for ${issueKey} revision ${changeRevision}.`,
      };
      return completed;
    }

    // Reserve before the first POST. An interruption or failed final write must
    // leave a pending marker, never an apparently empty dispatch on a retry.
    const state = { changeRevision, changeFingerprint, tasks };
    const preReserve = await verifyDispatchPreconditions(null);
    if (!preReserve.ok) return taskDispatchError(resolved, preReserve.reason);
    const reservation = { ...state, pending: true };
    const reserved = await writeRevisionRecord(reservation);
    if (reserved.status !== 'ok') {
      return taskDispatchError(resolved, `Cannot record a task reservation on ${issueKey}.`);
    }
    const verifyRetry = () => verifyDispatchPreconditions(reservation);
    const createIssue = deps.createIssue ?? ((fields) => createJiraIssue(fields, verifyRetry));
    const linkIssues = deps.linkIssues ?? ((source, target) => linkJiraIssues(source, target, verifyRetry));
    const created = [];
    const failures = [];
    const linkFailures = [];
    let uncertain = false;
    let interruption;

    const interrupted = (reason) => ({
      ...taskDispatchError(resolved, reason + ' Check existing tasks before retrying.'),
      created, existing, failures, linkFailures,
    });
    for (const spec of missing) {
      // Full verification before every createIssue side effect: lock + full commit proof + reservation.
      const preCreate = await verifyDispatchPreconditions(reservation);
      if (!preCreate.ok) {
        if (preCreate.lockLost) return interrupted(preCreate.reason);
        interruption = preCreate.reason;
        if (!created.length || preCreate.reservationChanged) return interrupted(interruption);
        break;
      }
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
        // Revalidate lock ownership, proof, and reservation BEFORE invoking linkIssues!
        const preLink = await verifyDispatchPreconditions(reservation);
        if (!preLink.ok) {
          created.push({
            key: result.key,
            domain: spec.domain,
            summary: spec.summary,
            created: true,
            linked: false,
            linkStatus: 'link-failed',
            linkError: preLink.reason,
          });
          linkFailures.push({
            taskKey: result.key,
            targetIssueKey: issueKey,
            domain: spec.domain,
            error: preLink.reason,
          });
          if (preLink.lockLost || preLink.reservationChanged) return interrupted(preLink.reason);
          interruption = preLink.reason;
          break;
        }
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
        if (result.uncertain) uncertain = true;
        failures.push({ domain: spec.domain, summary: spec.summary, error: result.error });
      }
    }

    if (!(await verifyDispatch()).ok) return interrupted('Task dispatch lock lost.');
    const curRevBeforeSave = await deps.propertyGet(issueKey, revPropKey).catch(() => ({ status: 'unavailable' }));
    if (curRevBeforeSave.status !== 'found' || stateDigest(curRevBeforeSave.value) !== stateDigest(reservation)) {
      return interrupted('Could not verify the original task reservation before completion.');
    }
    const saved = await writeRevisionRecord({
      ...state,
      pending: uncertain || Boolean(interruption),
      tasks: [...tasks, ...created.map(({ key, domain, linked }) => ({ key, domain, linked }))],
    });
    const dispatchWarning = uncertain || saved.status !== 'ok'
      ? 'Task creation could not be fully confirmed. Check Jira for existing tasks before retrying.'
      : undefined;
    const auditRes = created.length ? await appendAudit(
      issueKey,
      {
        action: 'downstream-tasks-created',
        changeRevision,
        tasks: created.map((c) => c.key),
        linkedCount: created.length - linkFailures.length,
        ...(linkFailures.length > 0 ? { linkFailureCount: linkFailures.length } : {}),
        by: 'rovo-agent',
      },
      deps,
      verifyDispatch,
    ) : null;
    const warning = mergeWarnings(dispatchWarning, auditRes?.warning);
    if (interruption) {
      return { ...interrupted(interruption), ...(warning ? { storageWarning: warning } : {}) };
    }

    logAction('generateDownstreamTasks:exit', {
      requestedIssueKey,
      issueKey,
      branch: 'tasks-dispatched',
      createdCount: created.length,
      linkFailureCount: linkFailures.length,
    });

    completed = {
      issueKey,
      targetIssueKey: issueKey,
      requestedIssueKey: resolved.requestedIssueKey,
      siteCloudId: resolved.siteCloudId,
      created,
      existing,
      failures,
      linkFailures,
      allLinked: failures.length === 0 && linkFailures.length === 0 && existing.every((task) => task.linked),
      ...(warning ? { storageWarning: warning } : {}),
      diagnostics: {
        build: BUILD_TAG,
        requestedIssueKey,
        targetIssueKey: issueKey,
        lookupStatus: resolved.lookupStatus,
        branch: 'tasks-dispatched',
      },
    };
  } finally {
    const release = await releaseLockSafely(deps, lockKey, owner);
    if (completed && release.status !== 'ok') {
      completed.storageWarning = mergeWarnings(completed.storageWarning,
        'Could not confirm task dispatch lock release. Edits and dispatch may be temporarily blocked.');
    }
  }
  return completed;
}

export const handler = resolver.getDefinitions();
