// Backend smoke tests: importing src/index.js must not throw, and the
// workflow validator must return a well-formed gate verdict (never throw)
// even outside the Forge runtime, where KVS is unavailable.
//
// Regression guard for the 2026-12-09 outage: `new Resolver()` threw
// "out_namespaceObject is not a constructor" at module load (CJS/ESM
// interop), which 500'd the panel, seed, validator and Rovo actions.
// Run `npm run build:engine` before this suite (npm run deploy does).

import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '@forge/api';

const backend = await import('../src/index.js');

test('backend module loads and exports a resolver handler', () => {
  assert.equal(typeof backend.handler, 'function');
});

test('console and README describe attested roles and the limits of the two preset scenarios', () => {
  const consoleText = readFileSync(new URL('../src/frontend/global.jsx', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const text of [consoleText, readme]) {
    assert.match(text, /preset-data-driven functional prototype/i);
    assert.match(text, /self-declared discipline role/i);
    assert.doesNotMatch(text, /authorized reviewers/i);
    assert.match(text, /two preset/i);
    assert.match(text, /does not support (custom )?PLM\/CSV/i);
  }
});

test('validator blocks an issue with no change data, with an explicit reason', async () => {
  const verdict = await backend.releaseGateValidator({ issue: { key: 'ECU-1' } });
  assert.equal(verdict.result, false);
  assert.match(verdict.errorMessage, /SpecGuard ECN blocked this release transition/);
  assert.match(verdict.errorMessage, /No component changes are recorded/);
});

test('validator never throws on malformed payloads', async () => {
  for (const payload of [undefined, {}, { issue: {} }, { issue: { id: '10001' } }]) {
    const verdict = await backend.releaseGateValidator(payload);
    assert.equal(typeof verdict.result, 'boolean');
    if (!verdict.result) assert.equal(typeof verdict.errorMessage, 'string');
  }
});

test('Rovo actions return structured results instead of throwing', async () => {
  const deps = {
    lookupIssue: async () => ({ status: 'found', key: 'ECU-1', summary: 'Empty ECN' }),
    verifyPermissions: async () => ({ ok: true, permissions: ['CREATE_ISSUES', 'EDIT_ISSUES'] }),
    searchEcnIssues: async () => [],
    propertyGet: async () => ({ status: 'missing' }),
    kvsGet: async () => ({ status: 'missing' }),
  };
  const impact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-1' }, deps);
  assert.equal(impact.hasChangeData, false);
  // Null, never [] — empty arrays rendered as "0 findings" (round 4).
  assert.equal(impact.findings, null);
  assert.match(impact.note, /No component changes/);

  const compliance = await backend.actionVerifyCompliance({ issueKey: 'ECU-1' }, deps);
  assert.equal(compliance.releaseReady, false);
  assert.ok(Array.isArray(compliance.checklist) && compliance.checklist.length > 0);

  const tasks = await backend.actionGenerateTasks({ issueKey: 'ECU-1' }, deps);
  assert.deepEqual(tasks.created, []);
  assert.match(tasks.note, /No component changes/);

  const missing = await backend.actionAnalyzeImpact({});
  assert.match(missing.error, /issueKey is required/);
});

// Regression guard for the 2026-12-09 blind-test failure: on the blind-test
// site (project key KAN) Rovo passed ECU-* keys copied from the demo site,
// the raw KVS read missed, and the action returned risk 0/100 while the
// panel showed 100/100. Actions must now resolve the key against the
// invocation site first, and a no-data issue must not carry a 0 score.
test('no-data Rovo analysis carries no score instead of 0/100', async () => {
  // Inject a found lookup + empty storage: outside the Forge runtime
  // the real lookup is unavailable, which now (round 4) correctly
  // yields the unverified no-score branch instead of a no-data score.
  const deps = {
    lookupIssue: async () => ({ status: 'found', key: 'ECU-1', summary: 'Empty ECN' }),
    searchEcnIssues: async () => [],
    propertyGet: async () => ({ status: 'missing' }),
    kvsGet: async () => ({ status: 'missing' }),
  };
  const impact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-1' }, deps);
  assert.equal(impact.hasChangeData, false);
  assert.equal(impact.riskScore, null);
  assert.equal(impact.overallRisk, 'unknown');
  assert.match(impact.note, /Do NOT report this as 0\/100/);

  const compliance = await backend.actionVerifyCompliance({ issueKey: 'ECU-1' }, deps);
  assert.equal(compliance.hasChangeData, false);
  assert.match(compliance.note, /Do NOT report this as 0\/100/);
});

test('resolveActionIssue rejects foreign-site keys and lists this site\u2019s ECN issues', async () => {
  const candidates = [
    { key: 'KAN-1', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
    { key: 'KAN-2', summary: 'ECU-103: Qualify second-source LDO', hasChangeData: true },
  ];
  const resolved = await backend.resolveActionIssue('ECU-3', {
    siteCloudId: 'blindtest-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => candidates,
  });
  assert.equal(resolved.issueKey, undefined);
  assert.match(resolved.error, /ECU-3 does not exist on this Jira site/);
  assert.match(resolved.error, /KAN-1/);
  assert.deepEqual(resolved.availableEcnIssues, candidates);
  assert.equal(resolved.siteCloudId, 'blindtest-cloud-id');
});

test('resolveActionIssue canonicalises the key returned by this site', async () => {
  const resolved = await backend.resolveActionIssue(' kan-1 ', {
    siteCloudId: 'blindtest-cloud-id',
    lookupIssue: async (key) => {
      assert.equal(key, 'KAN-1');
      return { status: 'found', key: 'KAN-1', summary: 'ECU-102: Switch CAN transceiver' };
    },
    searchEcnIssues: async () => {
      throw new Error('search must not run when the issue is found');
    },
  });
  assert.equal(resolved.issueKey, 'KAN-1');
  assert.equal(resolved.lookupStatus, 'found');
});

test('resolveActionIssue never scores an unverified key (lookup and probe both unavailable)', async () => {
  // Round-4 regression: this path used to degrade into scoring a
  // default empty ECN, rendered by the agent as "Risk Score of 0"
  // for XXX-999. Unverified must return the hard no-score shape.
  const resolved = await backend.resolveActionIssue('ecu-9', {
    siteCloudId: null,
    lookupIssue: async () => ({ status: 'unavailable', error: 'no runtime' }),
    searchIssueByKey: async () => ({ status: 'unavailable' }),
    searchEcnIssues: async () => [
      { key: 'ECU-3', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
    ],
  });
  assert.equal(resolved.status, 'unverified');
  assert.equal(resolved.issueKey, undefined);
  assert.equal(resolved.riskScore, null);
  assert.equal(resolved.scoreAvailable, false);
  assert.equal(resolved.findings, null);
  assert.equal(resolved.affectedAssemblies, null);
  assert.equal(resolved.suggestedIssueKey, 'ECU-3');
  assert.equal(resolved.diagnostics.branch, 'unverified-no-score');
  assert.equal(resolved.diagnostics.lookupError, 'no runtime');
  assert.match(resolved.instruction, /NO risk score/);
});

test('analyze on an unverified key returns no score and no empty arrays', async () => {
  const result = await backend.actionAnalyzeImpact(
    { issueKey: 'XXX-999' },
    {
      siteCloudId: 'demo-cloud',
      lookupIssue: async () => ({ status: 'unavailable', error: 'boom' }),
      searchIssueByKey: async () => ({ status: 'unavailable' }),
      searchEcnIssues: async () => [
        { key: 'ECU-3', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
      ],
    },
  );
  assert.equal(result.status, 'unverified');
  assert.equal(result.riskScore, null);
  assert.equal(result.findings, null);
  assert.equal(result.affectedDomains, null);
  assert.equal(result.suggestedIssueKey, 'ECU-3');
  // Round-5: payload must prove which code served it. The round-4
  // retest hit a stale dev installation whose payload had no
  // diagnostics at all; build echo makes that impossible to miss.
  assert.equal(result.diagnostics.build, backend.BUILD_TAG);
  assert.equal(result.diagnostics.branch, 'unverified-no-score');
});

test('classifyJiraIssueLookup maps real nonexistent-key responses to not-found', () => {
  // Jira REST GET /issue/XXX-999 (project XXX absent) answers 404
  // "Issue does not exist or you do not have permission to see it."
  assert.equal(backend.classifyJiraIssueLookup(404, 'Issue does not exist'), 'not-found');
  assert.equal(backend.classifyJiraIssueLookup(400, "The value 'XXX-999' does not exist"), 'not-found');
  assert.equal(backend.classifyJiraIssueLookup(500, 'Internal error'), 'unavailable');
  assert.equal(backend.classifyJiraIssueLookup(null, 'fetch failed'), 'unavailable');
});

test('analyze no-data payload uses null, never empty arrays', async () => {
  const result = await backend.actionAnalyzeImpact(
    { issueKey: 'ECU-7' },
    {
      siteCloudId: 'demo-cloud',
      lookupIssue: async () => ({ status: 'found', key: 'ECU-7', summary: 'Empty ECN' }),
      searchEcnIssues: async () => [],
      propertyGet: async () => ({ status: 'missing' }),
      kvsGet: async () => ({ status: 'missing' }),
    },
  );
  assert.equal(result.hasChangeData, false);
  assert.equal(result.riskScore, null);
  assert.equal(result.findings, null);
  assert.equal(result.affectedAssemblies, null);
  assert.equal(result.affectedDomains, null);
  assert.equal(result.diagnostics.branch, 'no-data');
});

test('resolveActionIssue explains the empty-site case', async () => {
  const resolved = await backend.resolveActionIssue('ECU-102', {
    siteCloudId: 'fresh-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => [],
  });
  assert.match(resolved.error, /No SpecGuard ECN issues were found on this site/);
  assert.match(resolved.error, /seed demo data/i);
});

// Regression guards for the 2026-12-09 demo-site retest (round 2): the
// panel showed Risk 100/100 while the Rovo agent read hasChangeData false
// for the same issue, even after Apply demo. Root cause: Forge KVS is
// partitioned by installation context, so the action's KVS read missed
// the record the panel wrote. ECN records now live on the issue property
// (readable from every context), with KVS as cache/legacy fallback.

const seedData = await import('../dist/engine/seed-data.js');

function memoryStorage(ttlLagMs = 0) {
  const properties = new Map();
  const kv = new Map();
  const createdAt = new Map();
  const expiresAt = new Map();
  function remove(key) {
    createdAt.delete(key);
    expiresAt.delete(key);
    return kv.delete(key);
  }
  // Forge may still return expired values until asynchronous physical deletion.
  function purgeExpired(key) {
    if (expiresAt.has(key) && Date.now() >= expiresAt.get(key) + ttlLagMs) remove(key);
  }
  return {
    properties,
    kv,
    createdAt,
    expiresAt,
    propertyGet: async (issueKey, propertyKey) => {
      const id = `${issueKey}:${propertyKey}`;
      return properties.has(id)
        ? { status: 'found', value: properties.get(id) }
        : { status: 'missing' };
    },
    propertySet: async (issueKey, propertyKey, value) => {
      properties.set(`${issueKey}:${propertyKey}`, value);
      return { status: 'ok' };
    },
    kvsGet: async (key) => {
      purgeExpired(key);
      return kv.has(key) ? { status: 'found', value: kv.get(key), createdAt: createdAt.get(key) } : { status: 'missing' };
    },
    kvsSet: async (key, value, options) => {
      purgeExpired(key);
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && kv.has(key)) {
        return { status: 'unavailable', error: 'already exists' };
      }
      if (!kv.has(key)) createdAt.set(key, Date.now());
      if (options?.ttl) {
        const ms = { SECONDS: 1000, MINUTES: 60_000, HOURS: 3_600_000, DAYS: 86_400_000 };
        expiresAt.set(key, Date.now() + options.ttl.value * ms[options.ttl.unit]);
      } else expiresAt.delete(key);
      kv.set(key, value);
      return { status: 'ok' };
    },
    kvsDelete: async (key) => remove(key),
  };
}

// Fault injection targets the outstanding lease, never a retired generation.
function heldSlot(store, base) {
  return [...store.kv.keys()].findLast((k) => k.startsWith(base + ':s') &&
    !store.kv.has(`released:${base}:${store.kv.get(k).owner}`));
}

function canonicalDigest(record) {
  const json = JSON.stringify(record, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  );
  return createHash('sha256').update(json ?? 'null').digest('hex');
}

function seedCommittedProperty(store, issueKey, record, { preDigest = false } = {}) {
  const { ecn } = backend.normalizeEcn(record, { fromStorage: false });
  if (record.changeRevision === undefined) record.changeRevision = ecn.changeRevision;
  if (record.changeFingerprint === undefined) record.changeFingerprint = ecn.changeFingerprint;
  if (record.stateVersion === undefined) record.stateVersion = Math.max(1, ecn.stateVersion || 1);
  if (!record.writeToken) record.writeToken = 'test-commit-token';
  const base = {
    committed: true,
    changeRevision: record.changeRevision,
    changeFingerprint: record.changeFingerprint,
    stateVersion: record.stateVersion,
    writeToken: record.writeToken,
  };
  store.properties.set(`${issueKey}:specguard-ecn`, record);
  if (preDigest) {
    store.properties.set(`${issueKey}:specguard-fence`, base);
    store.kv.set(`ecn-commit:${issueKey}:${record.writeToken}`, base);
    return record;
  }
  const digest = canonicalDigest(record);
  const committed = {
    ...base,
    requiresSeal: true,
    requiresPublication: true,
    stateDigest: digest,
  };
  store.properties.set(`${issueKey}:specguard-fence`, committed);
  store.kv.set(`ecn-commit:head:${issueKey}`, committed);
  store.kv.set(`ecn-commit:${issueKey}:${record.writeToken}`, committed);
  store.kv.set(`ecn-commit:seal:${issueKey}:${record.writeToken}`, {
    ...committed,
    status: 'committed',
    lockOwner: record.writeToken,
    sealedAt: Date.now() - 1000,
    leaseDeadline: Date.now() + 50000,
  });
  const receiptKey = `ecn-commit:publication:${issueKey}:${record.writeToken}`;
  store.kv.set(receiptKey, {
    sealDigest: canonicalDigest(store.kv.get(`ecn-commit:seal:${issueKey}:${record.writeToken}`)),
    validBefore: Date.now() + 3000,
  });
  store.createdAt.set(receiptKey, Date.now());
  return record;
}

test('seeded ECN is readable by the agent even when its KVS partition misses', async () => {
  const panelStore = memoryStorage();
  const seeded = {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_CAN_SWAP,
    profile: 'automotive',
    confirmedManualIds: [],
  };
  const saved = await backend.saveEcn('ECU-3', seeded, panelStore);
  assert.equal(saved.propertyOk, true);
  assert.equal(saved.kvsOk, true);

  // Agent invocation context: same issue properties, empty KVS partition.
  const agentDeps = {
    propertyGet: panelStore.propertyGet,
    propertySet: panelStore.propertySet,
    kvsGet: async () => ({ status: 'missing' }),
    kvsSet: async () => ({ status: 'ok' }),
  };
  const assessment = await backend.assessIssue('ECU-3', agentDeps);
  assert.equal(assessment.source, 'issue-property');
  assert.equal(assessment.hasChangeData, true);
  assert.equal(assessment.impact.riskScore, 100);
  assert.equal(assessment.impact.findings.filter((f) => f.level === 'critical').length, 4);
});

test('KVS-only record fails closed without auto-restoring onto missing primary issue property', async () => {
  const store = memoryStorage();
  store.kv.set('ecn:ECU-3', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_CAN_SWAP,
    profile: 'automotive',
    confirmedManualIds: [],
  });

  const first = await backend.loadEcn('ECU-3', store);
  assert.equal(first.source, 'kvs');
  assert.ok(first.storageErrors.length > 0);
  assert.equal(store.properties.has('ECU-3:specguard-ecn'), false);

  const verdict = await backend.releaseGateValidator({ issue: { key: 'ECU-3' } }, store);
  assert.equal(verdict.result, false);
  assert.match(verdict.errorMessage, /Storage error|fail-closed/i);
  assert.equal(store.properties.has('ECU-3:specguard-ecn'), false);
});

test('storage failures surface in storageErrors instead of a silent miss', async () => {
  const failing = {
    propertyGet: async () => ({ status: 'unavailable', error: 'property boom' }),
    propertySet: async () => ({ status: 'unavailable', error: 'property boom' }),
    kvsGet: async () => ({ status: 'unavailable', error: 'kvs boom' }),
    kvsSet: async () => ({ status: 'unavailable', error: 'kvs boom' }),
  };
  const loaded = await backend.loadEcn('ECU-3', failing);
  assert.equal(loaded.source, 'default');
  assert.equal(loaded.ecn.changes.length, 0);
  assert.equal(loaded.storageErrors.length, 2);

  const saved = await backend.saveEcn('ECU-3', loaded.ecn, failing);
  assert.equal(saved.propertyOk, false);
  assert.equal(saved.kvsOk, false);
  assert.deepEqual(saved.errors, ['cannot acquire distributed ECN write lock for ECU-3: kvs boom']);
  const jiraFailure = await backend.saveEcn('ECU-3', loaded.ecn, { ...memoryStorage(), propertySet: failing.propertySet });
  assert.deepEqual(jiraFailure.errors, ['issue-property write failed: property boom']);
});

test('saveEcn never mirrors a rejected or oversized change, even when KVS is writable', async () => {
  const store = memoryStorage();
  const original = { bom: seedData.DEMO_BOM, changes: seedData.DEMO_CHANGE_CAN_SWAP };
  store.kv.set('ecn:ECU-3', original);
  const rejected = { ...original, changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE };
  for (const result of [
    await backend.saveEcn('ECU-3', rejected, {
      ...store,
      propertySet: async () => { throw new Error('Jira offline'); },
    }),
    await backend.saveEcn('ECU-3', { ...rejected, extra: 'x'.repeat(30000) }, store),
  ]) {
    assert.equal(result.propertyOk, false);
    assert.equal(result.kvsOk, false);
    assert.match(result.errors[0], /issue-property write (failed|skipped)/);
  }
  assert.equal(store.kv.get('ecn:ECU-3'), original);
  assert.deepEqual((await backend.loadEcn('ECU-3', store)).ecn.changes, original.changes);
});

test('a rejected sign-off cannot make a release READY through later KVS migration', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const context = { accountId: 'acct', extension: { issue: { key: 'ECU-4' } } };
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context }, deps);
  const before = await backend.loadAudit('ECU-4', deps);
  const result = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context },
    { ...deps, propertySet: async () => ({ status: 'unavailable', error: 'write failed' }) },
  );
  assert.match(result.error, /persist/i);
  store.properties.delete('ECU-4:specguard-ecn');
  const restored = await backend.loadEcn('ECU-4', deps);
  assert.equal(restored.source, 'kvs');
  assert.deepEqual(restored.ecn.manualSignoffs, []);
  assert.deepEqual(await backend.loadAudit('ECU-4', deps), before);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-4' } }, deps)).result, false);
});

test('appendAudit skips both writes on failed or malformed reads, even with a stale cache', async () => {
  const store = memoryStorage();
  const history = [{ action: 'demo-seeded' }, { action: 'profile-changed' }];
  const cached = history.slice(0, 1);
  store.properties.set('ECU-3:specguard-audit', history);
  store.kv.set('audit:ECU-3', cached);
  const unavailable = async () => ({ status: 'unavailable', error: 'unavailable' });
  const missing = async () => ({ status: 'missing' });
  const malformed = async () => ({ status: 'found', value: {} });
  const failed = async () => { throw new Error('read failed'); };
  for (const reads of [
    { propertyGet: unavailable, kvsGet: unavailable },
    { propertyGet: failed },
    { propertyGet: malformed },
    { propertyGet: missing, kvsGet: failed },
    { propertyGet: missing, kvsGet: malformed },
  ]) {
    const result = await backend.appendAudit('ECU-3', { action: 'new-event' }, { ...store, ...reads });
    assert.match(result.warning, /audit.*read/i);
    assert.equal(result.propertyOk, false);
    assert.equal(result.kvsOk, false);
    assert.equal(store.properties.get('ECU-3:specguard-audit'), history);
    assert.equal(store.kv.get('audit:ECU-3'), cached);
  }
  assert.deepEqual(await backend.loadAudit('ECU-3', { ...store, propertyGet: failed }), cached);
});

test('appendAudit initializes missing logs and preserves readable legacy KVS history', async () => {
  const store = memoryStorage();
  const first = await backend.appendAudit('ECU-3', { action: 'demo-seeded' }, store);
  assert.equal(first.warning, undefined);
  store.properties.delete('ECU-3:specguard-audit');
  const next = await backend.appendAudit('ECU-3', { action: 'profile-changed' }, store);
  assert.equal(next.warning, undefined);
  assert.deepEqual(next.audit.map((e) => e.action), ['demo-seeded', 'profile-changed']);
  assert.deepEqual(store.properties.get('ECU-3:specguard-audit'), next.audit);
});

test('resolveActionIssue suggests the best-matching seeded issue without bare-digit 3.3V collision', async () => {
  const candidates = [
    { key: 'KAN-9', summary: '任务 1', hasChangeData: false },
    { key: 'KAN-1', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
    { key: 'KAN-2', summary: 'ECU-103: Qualify second-source 3.3V LDO', hasChangeData: true },
  ];
  const resolved = await backend.resolveActionIssue('ECU-3', {
    siteCloudId: 'blindtest-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => candidates,
  });
  assert.equal(resolved.suggestedIssueKey, 'KAN-1');
  assert.match(resolved.error, /suggestedIssueKey KAN-1/);

  const exact103 = await backend.resolveActionIssue('ECU-103', {
    siteCloudId: 'blindtest-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => candidates,
  });
  assert.equal(exact103.suggestedIssueKey, 'KAN-2');
});

test('no-data analysis on an existing issue does not auto-switch target issue silently', async () => {
  const store = memoryStorage();
  const impact = await backend.actionAnalyzeImpact(
    { issueKey: 'KAN-9' },
    {
      ...store,
      siteCloudId: 'blindtest-cloud-id',
      lookupIssue: async () => ({ status: 'found', key: 'KAN-9', summary: '任务 1' }),
      searchEcnIssues: async () => [
        { key: 'KAN-9', summary: '任务 1', hasChangeData: false },
        { key: 'KAN-1', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
      ],
    },
  );
  assert.equal(impact.targetIssueKey, 'KAN-9');
  assert.equal(impact.hasChangeData, false);
  assert.equal(impact.riskScore, null);
  assert.equal(impact.suggestedIssueKey, undefined);
  assert.deepEqual(impact.otherIssuesWithData, ['KAN-1']);
  assert.equal(impact.availableEcnIssues.length, 2);
  assert.match(impact.note, /Do NOT report this as 0\/100/);
  assert.match(impact.note, /KAN-1/);
});

test('agent analysis of a seeded issue returns the panel numbers', async () => {
  const store = memoryStorage();
  await backend.saveEcn(
    'ECU-3',
    {
      bom: seedData.DEMO_BOM,
      changes: seedData.DEMO_CHANGE_CAN_SWAP,
      profile: 'automotive',
      confirmedManualIds: [],
    },
    store,
  );
  const impact = await backend.actionAnalyzeImpact(
    { issueKey: 'ECU-3' },
    {
      ...store,
      // Agent context: mirrors miss, permanent commit and lock evidence remains.
      kvsGet: async (k) => /^(ecn-commit:|ecn-lock:|released:)/.test(k) ? store.kvsGet(k) : { status: 'missing' },
      siteCloudId: 'demo-cloud-id',
      lookupIssue: async () => ({
        status: 'found',
        key: 'ECU-3',
        summary: 'ECU-102: Switch CAN transceiver & 3.3V->1.8V logic (shortage substitute)',
      }),
      searchEcnIssues: async () => [],
    },
  );
  assert.equal(impact.hasChangeData, true);
  assert.equal(impact.riskScore, 100);
  assert.equal(impact.overallRisk, 'critical');
  assert.equal(impact.findings.filter((f) => f.level === 'critical').length, 4);
  assert.equal(impact.dataSource, 'issue-property');
});

// Regression guards for the 2026-12-09 round-3 retest: ECU-3 analysed
// correctly (Risk 100/100), but asking about the nonexistent XXX-999
// returned "Risk Score 0, no affected teams" — a nonexistent issue was
// scored/rendered as safe instead of taking the not-found branch and
// auto-retrying with the suggested key.

test('classifyJiraIssueLookup treats 400/throw not-found signals as not-found', () => {
  assert.equal(backend.classifyJiraIssueLookup(404, ''), 'not-found');
  assert.equal(
    backend.classifyJiraIssueLookup(400, 'Issue does not exist or you do not have permission to see it.'),
    'not-found',
  );
  assert.equal(backend.classifyJiraIssueLookup(null, 'Request failed with status 404'), 'not-found');
  assert.equal(backend.classifyJiraIssueLookup(500, 'Internal server error'), 'unavailable');
  assert.equal(backend.classifyJiraIssueLookup(null, 'socket hang up'), 'unavailable');
});

const notFoundCandidates = [
  { key: 'ECU-3', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
  { key: 'ECU-4', summary: 'ECU-103: Qualify second-source LDO', hasChangeData: true },
];

test('nonexistent key returns an explicit not-found payload that cannot render as 0', async () => {
  const resolved = await backend.resolveActionIssue('XXX-999', {
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => notFoundCandidates,
  });
  assert.equal(resolved.status, 'not-found');
  assert.equal(resolved.issueKey, undefined);
  assert.equal(resolved.riskScore, null);
  assert.equal(resolved.scoreAvailable, false);
  assert.equal(resolved.overallRisk, 'unknown');
  assert.equal(resolved.findings, null);
  assert.equal(resolved.affectedDomains, null);
  assert.match(resolved.error, /XXX-999 does not exist on this Jira site/);
  assert.equal(resolved.suggestedIssueKey, 'ECU-3');
  assert.match(resolved.instruction, /NO risk score/);
  assert.match(resolved.instruction, /Never report Risk 0/);
  assert.match(resolved.instruction, /issueKey=ECU-3/);
});

test('lookup unavailable falls back to the JQL key probe before scoring', async () => {
  const probed = await backend.resolveActionIssue('XXX-999', {
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async () => ({ status: 'unavailable', error: 'boom' }),
    searchIssueByKey: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => notFoundCandidates,
  });
  assert.equal(probed.status, 'not-found');
  assert.equal(probed.riskScore, null);
  assert.match(probed.notFoundReason, /JQL key search/);

  const foundViaProbe = await backend.resolveActionIssue('ecu-3', {
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async () => ({ status: 'unavailable', error: 'boom' }),
    searchIssueByKey: async () => ({ status: 'found', key: 'ECU-3', summary: 'ECU-102' }),
    searchEcnIssues: async () => {
      throw new Error('candidate search must not run when the probe finds the issue');
    },
  });
  assert.equal(foundViaProbe.issueKey, 'ECU-3');
  assert.equal(foundViaProbe.lookupStatus, 'found');
});

test('malformed keys take the not-found branch without a Jira lookup', async () => {
  const resolved = await backend.resolveActionIssue('not a key', {
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async () => {
      throw new Error('lookup must not run for a malformed key');
    },
    searchEcnIssues: async () => notFoundCandidates,
  });
  assert.equal(resolved.status, 'not-found');
  assert.equal(resolved.riskScore, null);
  assert.match(resolved.notFoundReason, /not a well-formed Jira issue key/);
});

test('analyze action on a nonexistent key never scores and points at the retry key', async () => {
  const impact = await backend.actionAnalyzeImpact(
    { issueKey: 'XXX-999' },
    {
      siteCloudId: 'demo-cloud-id',
      lookupIssue: async () => ({ status: 'not-found' }),
      searchEcnIssues: async () => notFoundCandidates,
    },
  );
  assert.equal(impact.status, 'not-found');
  assert.equal(impact.riskScore, null);
  assert.equal(impact.scoreAvailable, false);
  assert.equal(impact.findings, null);
  assert.equal(impact.suggestedIssueKey, 'ECU-3');
  assert.match(impact.error, /does not exist/);
});

test('no-data payloads state three ways that no score exists', async () => {
  const store = memoryStorage();
  const deps = {
    ...store,
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async () => ({ status: 'found', key: 'ECU-9', summary: 'empty' }),
    searchEcnIssues: async () => [],
  };
  const impact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-9' }, deps);
  assert.equal(impact.riskScore, null);
  assert.equal(impact.scoreAvailable, false);
  assert.equal(impact.riskScoreDisplay, 'no score (not 0)');
  assert.match(impact.instruction, /never convert null\/unknown into 0/);

  const compliance = await backend.actionVerifyCompliance({ issueKey: 'ECU-9' }, deps);
  assert.equal(compliance.riskScore, null);
  assert.equal(compliance.scoreAvailable, false);
  assert.equal(compliance.releaseReady, false);
});

// ---------------------------------------------------------------------------
// Final-audit remediation regression tests (P0-01/02, P1-03/07/09, P2-10)
// ---------------------------------------------------------------------------

function authorizedDeps(store, extra = {}) {
  return {
    ...store,
    siteCloudId: 'demo-cloud-id',
    lookupIssue: async (key) => ({ status: 'found', key, summary: 'ECN test issue' }),
    searchEcnIssues: async () => [],
    verifyPermissions: async (_key, scope) => ({
      ok: true,
      permissions: scope === 'project'
        ? ['CREATE_ISSUES']
        : ['EDIT_ISSUES', 'TRANSITION_ISSUES', 'RESOLVE_ISSUES'],
    }),
    ...extra,
  };
}

test('[P0-01] CAN swap stays BLOCKED across panel, validator and Rovo verifyCompliance even under Consumer with FCC/CE signed off, with complete score fields', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-emc-1', extension: { issue: { key: 'ECU-10' } } };

  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  const signed = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(signed.error, undefined);

  const panel = await backend.handleGetAssessment({ context: ctx }, deps);
  const validator = await backend.releaseGateValidator({ issue: { key: 'ECU-10' } }, deps);
  const rovoVerify = await backend.actionVerifyCompliance({ issueKey: 'ECU-10' }, deps);
  const rovoImpact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-10' }, deps);

  // Compliance checklist itself passes, yet 4 critical impact findings MUST keep all 3 ends BLOCKED.
  assert.equal(panel.compliance.releaseReady, true);
  assert.equal(panel.gate.blocked, true);
  assert.equal(panel.gate.releaseReady, false);
  assert.equal(validator.result, false);
  assert.match(validator.errorMessage, /Critical:/);

  assert.equal(rovoVerify.releaseReady, false);
  assert.equal(rovoVerify.gateStatus, 'BLOCKED');
  assert.equal(rovoVerify.scoreAvailable, true);
  assert.equal(rovoVerify.riskScore, 100);
  assert.equal(rovoVerify.riskScoreDisplay, '100/100');
  assert.equal(rovoVerify.overallRisk, 'critical');
  assert.equal(rovoVerify.criticalFindingCount, 4);
  assert.ok(rovoVerify.blockers.some((b) => b.source === 'impact' && b.level === 'critical'));
  assert.equal(rovoImpact.releaseReady, false);
  assert.equal(rovoImpact.riskScore, 100);
});

test('[P0-01 / P1-05] LDO second-source 3-end parity across Automotive (BLOCKED), Consumer (READY after FCC/CE) and Medical (READY after 3 sign-offs)', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store, {
    verifyPermissions: async () => ({
      ok: true,
      permissions: ['EDIT_ISSUES', 'TRANSITION_ISSUES', 'RESOLVE_ISSUES', 'ADMINISTER_PROJECTS'],
    }),
  });
  const ctx = { accountId: 'acct-lead-1', extension: { issue: { key: 'ECU-11' } } };

  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);

  // 1) Automotive: even with all 3 manual items signed off, baseline EEPROM keeps all 3 ends BLOCKED.
  for (const ruleId of ['iso26262-asil', 'ppap', 'emc-cispr25']) {
    const res = await backend.handleConfirmManualItem(
      { payload: { ruleId, approverRole: 'compliance-lead' }, context: ctx },
      deps,
    );
    assert.equal(res.error, undefined);
  }
  const autoPanel = await backend.handleGetAssessment({ context: ctx }, deps);
  const autoVal = await backend.releaseGateValidator({ issue: { key: 'ECU-11' } }, deps);
  const autoRovo = await backend.actionVerifyCompliance({ issueKey: 'ECU-11' }, deps);
  assert.equal(autoPanel.gate.releaseReady, false);
  assert.equal(autoVal.result, false);
  assert.equal(autoRovo.releaseReady, false);
  assert.equal(autoRovo.riskScore, 30);
  assert.equal(autoRovo.riskScoreDisplay, '30/100');

  // 2) Consumer: signing off fcc-ce as emc-regulatory clears all 3 ends to READY.
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  const consPanel = await backend.handleGetAssessment({ context: ctx }, deps);
  const consVal = await backend.releaseGateValidator({ issue: { key: 'ECU-11' } }, deps);
  const consRovo = await backend.actionVerifyCompliance({ issueKey: 'ECU-11' }, deps);
  assert.equal(consPanel.gate.releaseReady, true);
  assert.equal(consVal.result, true);
  assert.equal(consRovo.releaseReady, true);
  assert.equal(consRovo.gateStatus, 'READY');
  assert.equal(consRovo.riskScore, 30);

  // 3) Medical: signing off all 3 medical items clears all 3 ends to READY.
  await backend.handleSetProfile({ payload: { profile: 'medical' }, context: ctx }, deps);
  for (const ruleId of ['iec60601-safety', 'iso14971-risk', 'dhf-traceability']) {
    const res = await backend.handleConfirmManualItem(
      { payload: { ruleId, approverRole: 'quality-regulatory' }, context: ctx },
      deps,
    );
    assert.equal(res.error, undefined);
  }
  const medPanel = await backend.handleGetAssessment({ context: ctx }, deps);
  const medVal = await backend.releaseGateValidator({ issue: { key: 'ECU-11' } }, deps);
  const medRovo = await backend.actionVerifyCompliance({ issueKey: 'ECU-11' }, deps);
  assert.equal(medPanel.gate.releaseReady, true);
  assert.equal(medVal.result, true);
  assert.equal(medRovo.releaseReady, true);
});

test('[P0-02] Fail-closed when primary issue-property read fails (even with passing KVS fallback), when changes are dropped, or when BOM record is corrupted', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-emc-1', extension: { issue: { key: 'ECU-12' } } };

  // Prepare a genuinely READY Consumer LDO record in both stores.
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-12' } }, deps)).result, true);

  // Case A: Primary issue-property read fails with 500 while KVS still holds the passing record.
  const primaryDownDeps = {
    ...deps,
    propertyGet: async () => ({ status: 'unavailable', error: 'Jira 503 outage' }),
  };
  const valStorageFail = await backend.releaseGateValidator({ issue: { key: 'ECU-12' } }, primaryDownDeps);
  const rovoStorageFail = await backend.actionVerifyCompliance({ issueKey: 'ECU-12' }, primaryDownDeps);
  assert.equal(valStorageFail.result, false);
  assert.match(valStorageFail.errorMessage, /storage/i);
  assert.equal(rovoStorageFail.releaseReady, false);
  assert.equal(rovoStorageFail.scoreAvailable, false);

  // Case B: One valid benign change + one unknown/dropped change entry -> must block fail-closed.
  const validStored = store.properties.get('ECU-12:specguard-ecn');
  store.properties.set('ECU-12:specguard-ecn', {
    ...validStored,
    changes: [
      ...seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
      { componentId: 'u99-missing-can', newAttrs: { logicVoltage: 1.8 }, reason: 'corrupted id' },
    ],
  });
  const valDropped = await backend.releaseGateValidator({ issue: { key: 'ECU-12' } }, deps);
  const rovoDropped = await backend.actionVerifyCompliance({ issueKey: 'ECU-12' }, deps);
  assert.equal(valDropped.result, false);
  assert.match(valDropped.errorMessage, /u99-missing-can/);
  assert.equal(rovoDropped.releaseReady, false);
  assert.equal(rovoDropped.scoreAvailable, false);

  // Case C: Corrupted BOM (empty components array) -> must block fail-closed.
  store.properties.set('ECU-12:specguard-ecn', {
    ...validStored,
    bom: { components: [], assemblies: [], bomLines: [], nets: [] },
  });
  const valCorrupt = await backend.releaseGateValidator({ issue: { key: 'ECU-12' } }, deps);
  assert.equal(valCorrupt.result, false);
  assert.match(valCorrupt.errorMessage, /integrity|BOM/i);
});

test('confirmManualItem rejects dropped changes without sanitizing the stored record on read or retry', async () => {
  const context = { accountId: 'acct-1', extension: { issue: { key: 'ECU-13' } } };
  const payload = { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' };
  const damaged = {
    bom: seedData.DEMO_BOM,
    changes: [...seedData.DEMO_CHANGE_LDO_SECOND_SOURCE, { componentId: 'u99-missing', newAttrs: {} }],
    profile: 'consumer',
  };
  for (const legacy of [false, true]) {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    if (legacy) store.kv.set('ecn:ECU-13', damaged);
    else seedCommittedProperty(store, 'ECU-13', damaged);
    for (const revoke of [false, true]) {
      const result = await backend.handleConfirmManualItem({ payload: { ...payload, revoke }, context }, deps);
      if (legacy) {
        assert.match(result.error, /storage|fail-closed|dropped/i);
      } else {
        assert.match(result.error, /dropped/i);
        assert.match(result.error, /u99-missing/);
      }
    }
    assert.equal(store.properties.get('ECU-13:specguard-ecn'), legacy ? undefined : damaged);
    assert.equal(store.kv.get('ecn:ECU-13'), legacy ? damaged : undefined);
    assert.deepEqual(await backend.loadAudit('ECU-13', deps), []);
  }
});

test('changing a profile cannot clear dropped changes, but applying a clean scenario restores the ECN', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const context = { accountId: 'acct-1', extension: { issue: { key: 'ECU-13' } } };
  seedCommittedProperty(store, 'ECU-13', {
    bom: seedData.DEMO_BOM,
    changes: [...seedData.DEMO_CHANGE_CAN_SWAP, { componentId: 'unknown' }],
  });
  const update = await backend.handleSetProfile({ payload: { profile: 'consumer' }, context }, deps);
  assert.match(update.error, /dropped/i);
  assert.deepEqual((await backend.loadEcn('ECU-13', deps)).droppedChangeIds, ['unknown']);
  const clean = await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context }, deps);
  assert.equal(clean.error, undefined);
  assert.deepEqual((await backend.loadEcn('ECU-13', deps)).droppedChangeIds, []);
});

test('[P1-03] Manual sign-offs enforce self-declared role selection, Jira permissions, and invalidate on engineering change', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-13' } } };

  // Cannot sign off before recording a change.
  const preChange = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.match(preChange.error, /change/i);

  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

  // Wrong discipline role is rejected.
  const wrongRole = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'functional-safety' }, context: ctx },
    deps,
  );
  assert.match(wrongRole.error, /self-declared discipline role/i);
  assert.match(wrongRole.error, /EMC \/ RF Regulatory Engineer/);
  assert.match(wrongRole.error, /Jira permissions/i);
  assert.doesNotMatch(wrongRole.error, /authorized to sign off/i);

  // compliance-lead requires ADMINISTER_PROJECTS permission.
  const nonAdminLead = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'compliance-lead' }, context: ctx },
    deps,
  );
  assert.match(nonAdminLead.error, /ADMINISTER_PROJECTS|permission/i);

  // Read-only Jira user lacking EDIT_ISSUES is rejected.
  const readOnly = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    { ...deps, verifyPermissions: async () => ({ ok: false, permissions: ['BROWSE_PROJECTS'], missing: ['EDIT_ISSUES'] }) },
  );
  assert.match(readOnly.error, /permission/i);

  // Attesting to the EMC role with the necessary Jira permissions makes the gate READY.
  const okSign = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(okSign.error, undefined);
  assert.equal(okSign.gate.releaseReady, true);
  assert.equal(okSign.ecn.manualSignoffs.length, 1);
  const firstRev = okSign.ecn.changeRevision;
  const firstFp = okSign.ecn.changeFingerprint;
  assert.equal(okSign.ecn.manualSignoffs[0].changeRevision, firstRev);
  assert.equal(okSign.ecn.manualSignoffs[0].changeFingerprint, firstFp);
  assert.ok(okSign.ecn.manualSignoffs[0].verifiedPermissions.includes('EDIT_ISSUES'));
  const event = (await backend.loadAudit('ECU-13', deps)).at(-1);
  assert.equal(event.action, 'manual-item-confirmed');
  assert.equal(event.by, ctx.accountId);
  assert.equal(event.approverRole, 'emc-regulatory');
  assert.equal(event.changeRevision, firstRev);
  assert.equal(event.changeFingerprint, firstFp);

  // Applying a new engineering change increments revision and invalidates prior sign-offs!
  const changedAgain = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    deps,
  );
  assert.equal(changedAgain.ecn.changeRevision, firstRev + 1);
  assert.deepEqual(changedAgain.ecn.confirmedManualIds, []);
  assert.deepEqual(changedAgain.ecn.manualSignoffs, []);
  assert.equal(changedAgain.gate.releaseReady, false);

  // Invalid variant is rejected instead of silently defaulting to CAN.
  const badVariant = await backend.handleApplyDemoChange(
    { payload: { variant: 'unknown-variant' }, context: ctx },
    deps,
  );
  assert.match(badVariant.error, /variant/i);
});

test('[P1-07] Primary issue-property write failure rejects mutation (no split-brain), KVS cache failure surfaces warning, and audit refreshes immediately with 50-entry cap', async () => {
  const store = memoryStorage();
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-14' } } };

  // A failed primary write must not leave a rejected change for legacy migration.
  const primaryWriteFailDeps = authorizedDeps(store, {
    propertySet: async () => ({ status: 'unavailable', error: 'Jira 32KB / 500' }),
  });
  const failedSave = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    primaryWriteFailDeps,
  );
  assert.match(failedSave.error, /persist/i);
  assert.equal(store.kv.has('ecn:ECU-14'), false);
  assert.equal((await backend.loadEcn('ECU-14', store)).source, 'default');

  // If KVS is completely offline so the distributed write lock cannot be acquired, fail closed without writing primary.
  const kvsLockDownDeps = authorizedDeps(store, {
    kvsSet: async () => ({ status: 'unavailable', error: 'KVS partition timeout' }),
  });
  const lockFailedSave = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    kvsLockDownDeps,
  );
  assert.match(lockFailedSave.error, /lock|persist/i);
  assert.equal(store.properties.has('ECU-14:specguard-ecn'), false);

  // When distributed lock & primary propertySet succeed while secondary KVS mirror fails -> succeeds with explicit storageWarning + fresh audit.
  const kvsMirrorFailDeps = authorizedDeps(store, {
    kvsSet: async (key, value, options) =>
      key.startsWith('ecn:')
        ? { status: 'unavailable', error: 'KVS partition timeout' }
        : store.kvsSet(key, value, options),
  });
  const warnSave = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    kvsMirrorFailDeps,
  );
  assert.equal(warnSave.error, undefined);
  assert.match(warnSave.storageWarning, /kvs write failed/i);
  assert.ok(Array.isArray(warnSave.audit) && warnSave.audit.length === 1);
  assert.equal(warnSave.audit[0].action, 'demo-change-applied');

  // Verify 50-entry rolling audit cap.
  const normalDeps = authorizedDeps(store);
  for (let i = 0; i < 55; i++) {
    const profile = i % 2 === 0 ? 'consumer' : 'medical';
    const res = await backend.handleSetProfile({ payload: { profile }, context: ctx }, normalDeps);
    assert.ok(res.audit.length <= 50);
  }
  const latest = await backend.handleGetAssessment({ context: ctx }, normalDeps);
  assert.equal(latest.audit.length, 50);
});

test('seed and generate require a verified CREATE_ISSUES grant on the actual target project', async (t) => {
  const store = memoryStorage();
  store.properties.set('NEW-7:specguard-ecn', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_CAN_SWAP,
  });
  const createIssue = t.mock.fn(async () => ({ key: 'NEW-8' }));
  const linkIssues = t.mock.fn(async () => ({ linked: true }));
  const seed = { payload: { projectKey: ' new ' }, context: { accountId: 'acct', extension: { project: { key: 'OLD' } } } };
  const projects = [];
  for (const check of [
    { ok: true, permissions: ['EDIT_ISSUES', 'ADMINISTER_PROJECTS'] },
    { ok: false, permissions: ['CREATE_ISSUES'] },
    { ok: true },
    null,
  ]) {
    const deps = {
      ...store,
      lookupIssue: async () => ({ status: 'found', key: 'NEW-7' }),
      verifyPermissions: async (key) => {
        projects.push(key);
        if (!check) throw new Error('permission service offline');
        return check;
      },
      createIssue,
      linkIssues,
    };
    const seeded = await backend.handleSeedDemoIssues(seed, deps);
    const generated = await backend.actionGenerateTasks({ issueKey: 'OLD-1' }, deps);
    for (const result of [seeded, generated]) {
      assert.match(result.error, /CREATE_ISSUES/);
      assert.match(result.error, /NEW/);
      assert.deepEqual(result.created, []);
    }
    assert.equal(generated.targetIssueKey, 'NEW-7');
    assert.deepEqual(projects.splice(0), ['NEW', 'NEW']);
  }
  assert.equal(createIssue.mock.callCount(), 0);
  assert.equal(linkIssues.mock.callCount(), 0);
  assert.equal(store.kv.size, 0);
  assert.equal(store.properties.size, 1);
});

test('Rovo requires EDIT_ISSUES on the resolved issue before reading, migrating or dispatching', async (t) => {
  const store = memoryStorage();
  store.kv.set('ecn:NEW-7', { bom: seedData.DEMO_BOM, changes: seedData.DEMO_CHANGE_CAN_SWAP });
  const propertyGet = t.mock.fn(store.propertyGet);
  const createIssue = t.mock.fn(async () => ({ key: 'NEW-8' }));
  const linkIssues = t.mock.fn(async () => ({ linked: true }));
  const checks = [];
  for (const response of [
    { ok: true, permissions: ['CREATE_ISSUES', 'ADMINISTER_PROJECTS'] },
    { ok: false, permissions: ['EDIT_ISSUES'] },
    { ok: true, permissions: 'EDIT_ISSUES' },
    null,
  ]) {
    const result = await backend.actionGenerateTasks({ issueKey: 'OLD-1' }, {
      ...store, propertyGet, createIssue, linkIssues,
      lookupIssue: async () => ({ status: 'found', key: 'NEW-7' }),
      verifyPermissions: async (key, scope) => {
        checks.push([key, scope]);
        if (scope === 'project') return { ok: true, permissions: ['CREATE_ISSUES', 'EDIT_ISSUES'] };
        if (!response) throw new Error('Jira unavailable');
        return response;
      },
    });
    assert.equal(result.targetIssueKey, 'NEW-7');
    assert.match(result.error, /EDIT_ISSUES.*NEW-7/);
    assert.deepEqual(result.created, []);
    assert.deepEqual(checks.splice(0), [['NEW', 'project'], ['NEW-7', 'issue']]);
  }
  assert.equal(propertyGet.mock.callCount(), 0);
  assert.equal(createIssue.mock.callCount(), 0);
  assert.equal(linkIssues.mock.callCount(), 0);
  assert.equal(store.properties.size, 0);
  assert.deepEqual([...store.kv.keys()], ['ecn:NEW-7']);
});

test('Jira project permissions fail closed on denied, missing, malformed and unavailable results', async (t) => {
  const createIssue = t.mock.fn(async () => ({ error: 'unexpected create' }));
  const app = t.mock.method(api, 'asApp', () => { throw new Error('unexpected app request'); });
  const paths = [];
  let response;
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path) => {
      paths.push(path.value);
      if (!response) throw new Error('no user context');
      return response;
    },
  }));
  for (response of [
    Response.json({ permissions: { CREATE_ISSUES: { havePermission: false } } }),
    Response.json({ permissions: { CREATE_ISSUES: { havePermission: 'false' } } }),
    Response.json({ permissions: {} }),
    Response.json({ permissions: { CREATE_ISSUES: { havePermission: true } } }, { status: 403 }),
    new Response('unreadable', { status: 503 }),
    null,
  ]) {
    const result = await backend.handleSeedDemoIssues(
      { payload: { projectKey: 'QA' }, context: { accountId: 'acct' } },
      { createIssue },
    );
    assert.match(result.error, /CREATE_ISSUES/);
    assert.equal(paths.pop(), '/rest/api/3/mypermissions?projectKey=QA&permissions=CREATE_ISSUES');
  }
  assert.equal(createIssue.mock.callCount(), 0);
  assert.equal(app.mock.callCount(), 0);
});

test('listProjects returns only caller-visible projects and never falls back to asApp', async (t) => {
  const app = t.mock.method(api, 'asApp', () => ({
    requestJira: async () => Response.json({ values: [{ key: 'HIDDEN', name: 'Hidden' }] }),
  }));
  const responses = [
    Response.json({ values: [{ key: 'TEAM', name: 'Team', simplified: true, style: 'next-gen' }] }),
    Response.json({}, { status: 403 }),
  ];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => {
      if (!responses.length) throw new Error('no user context');
      return responses.shift();
    },
  }));
  assert.deepEqual((await backend.handleListProjects()).projects, [
    { key: 'TEAM', name: 'Team', simplified: true, style: 'next-gen' },
  ]);
  assert.deepEqual((await backend.handleListProjects()).projects, []);
  assert.deepEqual((await backend.handleListProjects()).projects, []);
  assert.equal(app.mock.callCount(), 0);
});

test('Rovo can still resolve a caller-visible issue via the alternate JQL endpoint', async (t) => {
  const app = t.mock.method(api, 'asApp', () => { throw new Error('unexpected app identity'); });
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path) => path.value.startsWith('/rest/api/3/search?')
      ? Response.json({ issues: [{ key: 'ECU-3', fields: { summary: 'Visible' } }] })
      : Response.json({}, { status: 503 }),
  }));
  const result = await backend.resolveActionIssue('ECU-3', {}, { mode: 'write' });
  assert.equal(app.mock.callCount(), 0);
  assert.equal(result.lookupStatus, 'found');
  assert.equal(result.targetIssueKey, 'ECU-3');
});

test('issue creation never retries asApp if Jira denies the POST or loses the user context', async (t) => {
  const app = t.mock.method(api, 'asApp', () => ({
    requestJira: async () => Response.json({ key: 'ECU-999' }),
  }));
  const requests = [];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path) => {
      requests.push(path.value);
      if (path.value.includes('mypermissions')) {
        return Response.json({ permissions: { CREATE_ISSUES: { havePermission: true } } });
      }
      if (requests.length === 2) return Response.json({ errorMessages: ['Forbidden'] }, { status: 403 });
      throw new Error('no user context');
    },
  }));
  const result = await backend.handleSeedDemoIssues(
    { payload: { projectKey: 'ECU' }, context: { accountId: 'acct' } },
    memoryStorage(),
  );
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.failures.map((f) => f.error), ['Forbidden', 'no user context']);
  assert.deepEqual(requests, [
    '/rest/api/3/mypermissions?projectKey=ECU&permissions=CREATE_ISSUES',
    '/rest/api/3/issue',
    '/rest/api/3/issue',
  ]);
  assert.equal(app.mock.callCount(), 0);
});

test('Rovo cannot resolve a denied ECN or suggest hidden candidates by switching to asApp', async (t) => {
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => Response.json({ errorMessages: ['Forbidden'] }, { status: 403 }),
  }));
  const app = t.mock.method(api, 'asApp', () => ({
    requestJira: async () => Response.json({ key: 'HIDDEN-1', issues: [{ key: 'HIDDEN-2' }] }),
  }));
  const result = await backend.actionGenerateTasks({ issueKey: 'HIDDEN-1' }, memoryStorage());
  assert.equal(result.status, 'unverified');
  assert.equal(result.autoSwitchAllowed, false);
  assert.equal(result.targetIssueKey, null);
  assert.equal(result.availableEcnIssues, undefined);
  assert.equal(app.mock.callCount(), 0);
});

test('Rovo checks the canonical project and issue, retries field validation as the user, and respects link denial', async (t) => {
  const store = memoryStorage();
  seedCommittedProperty(store, 'NEW-7', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
  });
  const app = t.mock.method(api, 'asApp', () => { throw new Error('unexpected app identity'); });
  const posts = [];
  const checks = [];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path, request) => {
      const url = path.value;
      if (url.includes('/issue/OLD-1?')) return Response.json({ key: 'NEW-7' });
      if (url.includes('/mypermissions?')) {
        checks.push(url);
        const permission = url.includes('issueKey=NEW-7') ? 'EDIT_ISSUES' : 'CREATE_ISSUES';
        return Response.json({ permissions: { [permission]: { havePermission: true } } });
      }
      if (url === '/rest/api/3/issue/createmeta/NEW/issuetypes') {
        return Response.json({ issueTypes: [{ id: '10', name: 'Tâche', subtask: false }] });
      }
      if (url === '/rest/api/3/issue' && request.method === 'POST') {
        const { fields } = JSON.parse(request.body);
        posts.push(fields);
        if (fields.priority) {
          return Response.json({ errors: { priority: 'hidden', issuetype: 'use id' } }, { status: 400 });
        }
        return Response.json({ key: `NEW-${100 + posts.length}` }, { status: 201 });
      }
      return Response.json({ errorMessages: ['Cannot link issues'] }, { status: 403 });
    },
  }));
  const result = await backend.actionGenerateTasks({ issueKey: 'OLD-1' }, store);
  assert.equal(checks.length, 2);
  assert.equal(checks[0], '/rest/api/3/mypermissions?projectKey=NEW&permissions=CREATE_ISSUES');
  assert.match(checks[1], /^\/rest\/api\/3\/mypermissions\?issueKey=NEW-7&permissions=.*\bEDIT_ISSUES\b/);
  assert.ok(result.created.length > 0);
  assert.equal(posts.length, result.created.length * 2);
  assert.ok(posts.every((fields) => fields.project.key === 'NEW'));
  assert.deepEqual(posts[1].issuetype, { id: '10' });
  assert.equal(posts[1].priority, undefined);
  assert.equal(result.linkFailures.length, result.created.length);
  assert.equal(result.allLinked, false);
  assert.equal(app.mock.callCount(), 0);
});

test('[P1-09 / P2-10] Write action generateDownstreamTasks never auto-switches on missing key and checks issueLink HTTP status per task', async () => {
  const store = memoryStorage();
  const candidates = [{ key: 'ECU-3', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true }];

  // 1) Not-found on WRITE action must forbid auto-switch and require confirmation.
  const missingWrite = await backend.actionGenerateTasks(
    { issueKey: 'XXX-999' },
    {
      ...store,
      siteCloudId: 'demo-cloud-id',
      lookupIssue: async () => ({ status: 'not-found' }),
      searchEcnIssues: async () => candidates,
    },
  );
  assert.equal(missingWrite.status, 'not-found');
  assert.equal(missingWrite.autoSwitchAllowed, false);
  assert.equal(missingWrite.confirmationRequired, true);
  assert.match(missingWrite.instruction, /confirm/i);
  assert.doesNotMatch(missingWrite.instruction, /Immediately call this same action again/i);

  // 2) Valid target issue: creates tasks and tracks HTTP link success vs failure independently.
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-3' } } };
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);

  let counter = 0;
  const dispatched = await backend.actionGenerateTasks(
    { issueKey: 'ECU-3' },
    {
      ...deps,
      createIssue: async () => ({ key: `ECU-${100 + ++counter}` }),
      linkIssues: async (_inward, outward) =>
        outward === 'ECU-102'
          ? { linked: false, error: "No issue link type with name 'Relates' found." }
          : { linked: true, linkType: 'Relates' },
    },
  );
  assert.equal(dispatched.targetIssueKey, 'ECU-3');
  assert.equal(dispatched.created.length, 5);
  assert.equal(dispatched.allLinked, false);
  assert.equal(dispatched.linkFailures.length, 1);
  assert.equal(dispatched.linkFailures[0].taskKey, 'ECU-102');
  const unlinkedTask = dispatched.created.find((t) => t.key === 'ECU-102');
  const linkedTask = dispatched.created.find((t) => t.key === 'ECU-101');
  assert.equal(unlinkedTask.created, true);
  assert.equal(unlinkedTask.linked, false);
  assert.equal(unlinkedTask.linkStatus, 'link-failed');
  assert.equal(linkedTask.created, true);
  assert.equal(linkedTask.linked, true);
  assert.equal(linkedTask.linkStatus, 'linked');
});

test('generateDownstreamTasks deduplicates by ECN revision and domain across retries, audit rollover and cold caches', async () => {
  const store = memoryStorage();
  const context = { accountId: 'acct', extension: { issue: { key: 'ECU-3' } } };
  let attempts = 0;
  const deps = authorizedDeps(store, {
    createIssue: async () => ++attempts === 2 ? { error: 'field rejected' } : { key: `ECU-${100 + attempts}` },
    linkIssues: async (_inward, outward) => ({ linked: outward !== 'ECU-101' }),
  });
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context }, deps);
  const first = await generate();
  assert.equal(first.created.length, 4);
  assert.equal(first.linkFailures.length, 1);
  assert.equal(first.failures.length, 1);
  const retried = await generate();
  assert.deepEqual(retried.created.map((task) => task.domain), [first.failures[0].domain]);
  assert.equal(retried.existing.length, 4);
  assert.equal(retried.allLinked, false);
  assert.equal(attempts, 6);

  for (const k of [...store.kv.keys()]) {
    // Evict caches, retaining the permanent commit evidence and lock history.
    if (!/^(ecn-commit:|ecn-lock:|dispatch:|released:)/.test(k)) store.kv.delete(k);
  }
  const history = Array.from({ length: backend.AUDIT_CAP }, () => ({ action: 'profile-changed' }));
  store.properties.set('ECU-3:specguard-audit', history);
  const repeated = await generate();
  assert.deepEqual(repeated.created, []);
  assert.equal(repeated.existing.length, 5);
  assert.equal(repeated.existing.find((t) => t.key === 'ECU-101').linked, false);
  assert.equal(attempts, 6);
  assert.equal(store.properties.get('ECU-3:specguard-audit'), history);

  // Reapplying the same scenario starts a new engineering revision.
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context }, deps);
  assert.equal((await generate()).created.length, 5);
  assert.equal(attempts, 11);
});

test('generateDownstreamTasks recognizes a pre-upgrade task set until the next ECN change', async (t) => {
  const store = memoryStorage();
  const context = { accountId: 'acct', extension: { issue: { key: 'ECU-3' } } };
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${200 + createIssue.mock.callCount()}` }));
  const deps = authorizedDeps(store, { createIssue, linkIssues: async () => ({ linked: true }) });
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context }, deps);
  const keys = ['ECU-101', 'ECU-102', 'ECU-103', 'ECU-104', 'ECU-105'];
  await backend.appendAudit('ECU-3', { action: 'downstream-tasks-created', tasks: keys, linkedCount: 5 }, deps);
  await backend.appendAudit('ECU-3', { action: 'profile-changed' }, deps);
  const repeated = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.deepEqual(repeated.created, []);
  assert.deepEqual(repeated.existing.map((task) => task.key), keys);
  // Once seen, a legacy dispatch must survive the 50-event audit window.
  const history = Array.from({ length: backend.AUDIT_CAP }, () => ({ action: 'profile-changed' }));
  store.properties.set('ECU-3:specguard-audit', history);
  const afterRollover = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.deepEqual(afterRollover.created, []);
  assert.deepEqual(afterRollover.existing.map((task) => task.key), keys);
  assert.equal(createIssue.mock.callCount(), 0);
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context }, deps);
  assert.equal((await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps)).created.length, 5);
});

function canSwapStore() {
  const store = memoryStorage();
  seedCommittedProperty(store, 'ECU-3', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_CAN_SWAP,
  });
  return store;
}

test('Rovo never escalates a denied POST and blocks retries after an ambiguous Jira response', async (t) => {
  const store = canSwapStore();
  const app = t.mock.method(api, 'asApp', () => { throw new Error('unexpected app identity'); });
  let status = 403;
  const post = t.mock.fn(async () => Response.json({ errorMessages: ['Rejected'] }, { status }));
  t.mock.method(api, 'asUser', () => ({ requestJira: post }));
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, authorizedDeps(store));
  const denied = await generate();
  assert.deepEqual(denied.created, []);
  assert.equal(denied.failures.length, 5);
  assert.equal(app.mock.callCount(), 0);

  status = 504;
  const uncertain = await generate();
  assert.match(uncertain.storageWarning, /confirm/i);
  const attempts = post.mock.callCount();
  assert.match((await generate()).error, /unconfirmed/i);
  assert.equal(post.mock.callCount(), attempts);
  assert.equal(app.mock.callCount(), 0);
});

test('Rovo rechecks permissions on replay before returning any previous task keys', async (t) => {
  const store = canSwapStore();
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${100 + createIssue.mock.callCount()}` }));
  const deps = authorizedDeps(store, { createIssue, linkIssues: async () => ({ linked: true }) });
  const payload = { issueKey: 'ECU-3' };
  assert.equal((await backend.actionGenerateTasks(payload, deps)).created.length, 5);
  const app = t.mock.method(api, 'asApp', () => { throw new Error('unexpected app request'); });
  let edit;
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path) => path.value.includes('projectKey=ECU')
      ? Response.json({ permissions: { CREATE_ISSUES: { havePermission: true } } })
      : Response.json({ permissions: { EDIT_ISSUES: { havePermission: edit } } }),
  }));
  for (edit of [false, 'true', undefined]) {
    const denied = await backend.actionGenerateTasks(payload, { ...deps, verifyPermissions: undefined });
    assert.match(denied.error, /EDIT_ISSUES/);
    assert.deepEqual(denied.created, []);
    assert.equal(denied.existing, undefined);
  }
  assert.equal(createIssue.mock.callCount(), 5);
  assert.equal(app.mock.callCount(), 0);
});

test('a failed final task record write leaves the reservation in place on retry', async (t) => {
  const store = canSwapStore();
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${100 + createIssue.mock.callCount()}` }));
  const deps = authorizedDeps(store, {
    createIssue,
    linkIssues: async () => ({ linked: true }),
    propertySet: async (key, prop, value) => prop.startsWith('specguard-downstream') && !value.pending
      ? { status: 'unavailable' } : store.propertySet(key, prop, value),
  });
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  const first = await generate();
  assert.equal(first.created.length, 5);
  assert.match(first.storageWarning, /confirm/i);
  assert.match((await generate()).error, /unconfirmed/i);
  assert.equal(createIssue.mock.callCount(), 5);
});

test('overlapping generateDownstreamTasks calls cannot create the same task set twice', async (t) => {
  const store = canSwapStore();
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${100 + createIssue.mock.callCount()}` }));
  const linkIssues = t.mock.fn(async () => ({ linked: true }));
  const deps = authorizedDeps(store, { createIssue, linkIssues });
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  const results = await Promise.all([generate(), generate()]);
  assert.equal(results.flatMap((r) => r.created).length, 5);
  assert.equal(createIssue.mock.callCount(), 5);
  assert.equal(linkIssues.mock.callCount(), 5);
  const repeated = await generate();
  assert.equal(repeated.existing.length, 5);
  assert.equal(repeated.allLinked, true);
  assert.deepEqual(repeated.created, []);
  assert.equal(createIssue.mock.callCount(), 5);
});

test('generateDownstreamTasks stops if it cannot check or reserve task creation safely', async (t) => {
  const store = canSwapStore();
  const createIssue = t.mock.fn(async () => ({ error: 'unexpected creation' }));
  const unavailable = async () => ({ status: 'unavailable', error: 'offline' });
  const withRecord = (value) => ({
    propertyGet: async (key, prop) => prop === 'specguard-downstream'
      ? { status: 'found', value } : store.propertyGet(key, prop),
  });
  for (const overrides of [
    { kvsSet: unavailable },
    { propertyGet: async (key, prop) => (prop === 'specguard-ecn' || prop === 'specguard-fence' || prop === 'specguard-abort') ? store.propertyGet(key, prop) : unavailable() },
    { propertyGet: async (key, prop) => prop === 'specguard-audit' ? unavailable() : store.propertyGet(key, prop) },
    // A damaged fingerprint must not turn a pending dispatch into a fresh batch.
    withRecord({ changeRevision: 1, changeFingerprint: '', tasks: [], pending: true }),
    withRecord({ changeRevision: 1, changeFingerprint: 'invalid', tasks: [{}], pending: false }),
    // A delayed invocation must not overwrite the next revision's dispatch.
    withRecord({ changeRevision: 2, changeFingerprint: 'newer', tasks: [], pending: true }),
    { propertySet: unavailable },
  ]) {
    const result = await backend.actionGenerateTasks(
      { issueKey: 'ECU-3' },
      authorizedDeps(store, { createIssue, ...overrides }),
    );
    assert.match(result.error, /task/i);
    assert.deepEqual(result.created, []);
    assert.equal(createIssue.mock.callCount(), 0);
  }
});

test('[E2E] Fresh Jira site flow: listProjects -> seedDemoIssues -> blank issue -> CAN/LDO matrix -> sign-off revoke & stale fingerprint rejection', async () => {
  const store = memoryStorage();
  let seq = 0;
  const createdIssues = new Map();
  const deps = authorizedDeps(store, {
    listProjects: async () => ({
      projects: [
        { key: 'TEAM', name: 'Team Project', style: 'next-gen', simplified: true },
        { key: 'ECU', name: 'Automotive ECU', style: 'classic', simplified: false },
      ],
    }),
    createIssue: async (fields) => {
      const key = `${fields.project.key}-${++seq}`;
      createdIssues.set(key, fields);
      return { key };
    },
    lookupIssue: async (key) =>
      createdIssues.has(key)
        ? { status: 'found', key, summary: createdIssues.get(key).summary }
        : key === 'ECU-99'
          ? { status: 'found', key: 'ECU-99', summary: 'Blank ticket' }
          : { status: 'not-found' },
  });

  const projectsRes = await backend.handleListProjects({}, deps);
  assert.equal(projectsRes.projects.length, 2);

  const seedRes = await backend.handleSeedDemoIssues(
    { payload: { projectKey: 'ECU' }, context: { accountId: 'acct-judge' } },
    deps,
  );
  assert.deepEqual(seedRes.created, ['ECU-1', 'ECU-2']);
  assert.deepEqual(seedRes.failures, []);

  // Blank issue: BLOCKED, scoreTrusted false (panel renders Risk N/A + Not assessed).
  const blankPanel = await backend.handleGetAssessment(
    { context: { extension: { issue: { key: 'ECU-99' } } } },
    deps,
  );
  assert.equal(blankPanel.hasChangeData, false);
  assert.equal(blankPanel.gate.blocked, true);
  assert.equal(blankPanel.gate.scoreTrusted, false);

  // Seeded CAN issue (ECU-1): BLOCKED 100/100 across all 3 profiles.
  for (const profile of ['automotive', 'medical', 'consumer']) {
    await backend.handleSetProfile(
      { payload: { profile }, context: { accountId: 'acct-judge', extension: { issue: { key: 'ECU-1' } } } },
      deps,
    );
    const p = await backend.handleGetAssessment({ context: { extension: { issue: { key: 'ECU-1' } } } }, deps);
    const v = await backend.releaseGateValidator({ issue: { key: 'ECU-1' } }, deps);
    const r = await backend.actionVerifyCompliance({ issueKey: 'ECU-1' }, deps);
    assert.equal(p.gate.releaseReady, false);
    assert.equal(v.result, false);
    assert.equal(r.releaseReady, false);
    assert.equal(r.riskScore, 100);
  }

  // Seeded LDO issue (ECU-2): Consumer + fcc-ce sign-off -> READY, then revoke -> BLOCKED.
  const ldoCtx = { accountId: 'acct-judge', extension: { issue: { key: 'ECU-2' } } };
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ldoCtx }, deps);
  const signed = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ldoCtx },
    deps,
  );
  assert.equal(signed.gate.releaseReady, true);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-2' } }, deps)).result, true);

  const revoked = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', revoke: true }, context: ldoCtx },
    deps,
  );
  assert.equal(revoked.gate.releaseReady, false);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-2' } }, deps)).result, false);

  // Tampered/stale fingerprint sign-off in storage is rejected automatically on load.
  const rawStored = store.properties.get('ECU-2:specguard-ecn');
  store.properties.set('ECU-2:specguard-ecn', {
    ...rawStored,
    manualSignoffs: [
      {
        ruleId: 'fcc-ce',
        approverRole: 'emc-regulatory',
        accountId: 'acct-judge',
        changeRevision: rawStored.changeRevision,
        changeFingerprint: 'sha256:0000000000000000',
        confirmedAt: new Date().toISOString(),
      },
    ],
    confirmedManualIds: ['fcc-ce'],
  });
  const afterTamper = await backend.handleGetAssessment({ context: ldoCtx }, deps);
  assert.deepEqual(afterTamper.ecn.confirmedManualIds, []);
  assert.equal(afterTamper.gate.releaseReady, false);
});

test('unauthorized confirmManualItem fails closed before reading or migrating legacy KVS state', async (t) => {
  const store = memoryStorage();
  store.kv.set('ecn:ECU-21', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
    profile: 'consumer',
  });
  const propertyGet = t.mock.fn(store.propertyGet);
  const propertySet = t.mock.fn(store.propertySet);
  const kvsGet = t.mock.fn(store.kvsGet);
  const readOnlyDeps = {
    ...store,
    propertyGet,
    propertySet,
    kvsGet,
    verifyPermissions: async () => ({ ok: true, permissions: ['BROWSE_PROJECTS'] }),
  };

  for (const context of [
    { extension: { issue: { key: 'ECU-21' } } },
    { accountId: 'acct-readonly', extension: { issue: { key: 'ECU-21' } } },
  ]) {
    const res = await backend.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context },
      readOnlyDeps,
    );
    assert.match(res.error, /accountId|EDIT_ISSUES/i);
  }
  assert.equal(propertyGet.mock.callCount(), 0);
  assert.equal(propertySet.mock.callCount(), 0);
  assert.equal(kvsGet.mock.callCount(), 0);
  assert.equal(store.properties.has('ECU-21:specguard-ecn'), false);
});

test('resolver callbacks fail closed without throwing on missing params, missing issueKey, or seed exceptions', async (t) => {
  const verifyPermissions = t.mock.fn(async () => ({ ok: true, permissions: ['EDIT_ISSUES', 'CREATE_ISSUES'] }));
  const propertyGet = t.mock.fn(async () => ({ status: 'missing' }));

  for (const missingReq of [undefined, null, {}, { context: {} }, { context: { accountId: 'acct', extension: { issue: {} } } }]) {
    const assessRes = await backend.handleGetAssessment(missingReq, { propertyGet });
    assert.match(assessRes.error, /issue key/i);
    assert.equal(assessRes.releaseReady, false);
    assert.equal(assessRes.scoreAvailable, false);

    const profileRes = await backend.handleSetProfile(missingReq, { verifyPermissions });
    assert.match(profileRes.error, /issue key/i);

    const confirmRes = await backend.handleConfirmManualItem(missingReq, { verifyPermissions });
    assert.match(confirmRes.error, /issue key/i);

    const applyRes = await backend.handleApplyDemoChange(missingReq, { verifyPermissions });
    assert.match(applyRes.error, /issue key/i);
  }
  assert.equal(verifyPermissions.mock.callCount(), 0);
  assert.equal(propertyGet.mock.callCount(), 0);

  // handleSeedDemoIssues handles missing req, lowercase context project key, and thrown createIssue cleanly.
  const seedMissing = await backend.handleSeedDemoIssues(undefined, {
    verifyPermissions: async () => ({ ok: false, permissions: [] }),
  });
  assert.match(seedMissing.error, /CREATE_ISSUES/);
  assert.deepEqual(seedMissing.created, []);

  const seedThrown = await backend.handleSeedDemoIssues(
    { payload: {}, context: { accountId: 'acct', extension: { project: { key: ' ecu ' } } } },
    {
      verifyPermissions: async (key, scope) => {
        assert.equal(key, 'ECU');
        assert.equal(scope, 'project');
        return { ok: true, permissions: ['CREATE_ISSUES'] };
      },
      createIssue: async () => { throw new Error('unexpected Jira failure'); },
    },
  );
  assert.equal(seedThrown.projectKey, 'ECU');
  assert.match(seedThrown.error, /unexpected Jira failure/);
  assert.deepEqual(seedThrown.created, []);

  // Whitespace-only validator issue key fails closed without querying storage.
  const blankValidator = await backend.releaseGateValidator({ issue: { key: '   ' } }, { propertyGet });
  assert.equal(blankValidator.result, false);
  assert.equal(propertyGet.mock.callCount(), 0);
});

test('corrupted BOM assemblies, bomLines, or nets fail closed via integrityErrors without crashing assessment', async () => {
  const corruptVariants = [
    { ...seedData.DEMO_BOM, assemblies: [{ id: 'asm-1', name: 'Bad', parentIds: null }] },
    { ...seedData.DEMO_BOM, bomLines: [null] },
    { ...seedData.DEMO_BOM, nets: [{ id: 'net-1', name: 'CAN_TXD', componentIds: null }] },
  ];
  for (const bom of corruptVariants) {
    const store = memoryStorage();
    store.properties.set('ECU-22:specguard-ecn', {
      bom,
      changes: seedData.DEMO_CHANGE_CAN_SWAP,
      profile: 'automotive',
    });
    const assessed = await backend.assessIssue('ECU-22', store);
    assert.ok(assessed.integrityErrors.length > 0);
    assert.equal(assessed.gate.releaseReady, false);
    assert.equal(assessed.gate.integrityBlocked, true);
    assert.equal(assessed.gate.scoreTrusted, false);

    const verdict = await backend.releaseGateValidator({ issue: { key: 'ECU-22' } }, store);
    assert.equal(verdict.result, false);
    assert.match(verdict.errorMessage, /integrity/i);
  }
});

test('dispatchTasks preserves created tasks and reservation warning when final propertySet throws', async (t) => {
  const store = canSwapStore();
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${300 + createIssue.mock.callCount()}` }));
  const deps = authorizedDeps(store, {
    createIssue,
    linkIssues: async () => ({ linked: true }),
    propertySet: async (key, prop, value) => {
      if (prop.startsWith('specguard-downstream') && !value.pending) {
        throw new Error('Jira connection reset');
      }
      return store.propertySet(key, prop, value);
    },
  });
  const first = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.equal(first.created.length, 5);
  assert.match(first.storageWarning, /confirm/i);
  const retry = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.match(retry.error, /unconfirmed/i);
  assert.equal(createIssue.mock.callCount(), 5);
});


// End-to-end regressions from the follow-up review. Interleavings are driven by I/O, not timers.
const reviewContext = { accountId: 'reviewer', extension: { issue: { key: 'ECU-3' } } };
const applyPreset = (deps, variant, expected = {}) =>
  backend.handleApplyDemoChange({ context: reviewContext, payload: { variant, ...expected } }, deps);
const signFcc = (deps, revoke = false) => backend.handleConfirmManualItem({
  context: reviewContext, payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory', revoke },
}, deps);
const canRelease = async (deps) =>
  (await backend.releaseGateValidator({ issue: reviewContext.extension.issue }, deps)).result;

async function consumerLdo(store = memoryStorage()) {
  const deps = authorizedDeps(store);
  await applyPreset(deps, 'ldo');
  const profile = await backend.handleSetProfile({ context: reviewContext, payload: { profile: 'consumer' } }, deps);
  assert.equal(profile.ecn.profile, 'consumer');
  return deps;
}

test('[Review] original Jira ECN stays untrusted and non-dispatchable until upgraded under lock and cannot replace a modern record', async () => {
  const deps = authorizedDeps(memoryStorage());
  const original = {
    bom: seedData.DEMO_BOM, changes: seedData.DEMO_CHANGE_CAN_SWAP, profile: 'automotive',
    changeRevision: 4, changeFingerprint: backend.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_CAN_SWAP),
    manualSignoffs: [], confirmedManualIds: [],
  };
  deps.properties.set('ECU-3:specguard-ecn', original);
  const analyze = () => backend.actionAnalyzeImpact({ issueKey: 'ECU-3' }, deps);
  const beforeAnalyze = await analyze();
  assert.equal(beforeAnalyze.scoreAvailable, false);
  assert.equal(beforeAnalyze.riskScore, null);
  assert.equal(beforeAnalyze.releaseReady, false);
  assert.equal(await canRelease(deps), false);
  const beforeDispatch = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.deepEqual(beforeDispatch.created, []);
  assert.equal(deps.kv.size, 0);
  assert.equal(deps.properties.size, 1);
  const upgraded = await applyPreset(deps, 'ldo');
  assert.equal(upgraded.ecn.changeRevision, 5);
  assert.equal((await analyze()).riskScore, 30);
  deps.properties.set('ECU-3:specguard-ecn', original);
  deps.properties.delete('ECU-3:specguard-fence');
  assert.equal((await analyze()).scoreAvailable, false);
});

test('[Review] old approvals need fresh attestation before release, while profile and audit history survive', async () => {
  const deps = await consumerLdo();
  const signed = await signFcc(deps);
  const { stateVersion, writeToken, ...old } = signed.ecn;
  const legacy = authorizedDeps(memoryStorage());
  legacy.properties.set('ECU-3:specguard-ecn', old);
  legacy.properties.set('ECU-3:specguard-audit', signed.audit);
  assert.equal(await canRelease(legacy), false);
  const renewed = await signFcc(legacy);
  assert.equal(renewed.error, undefined);
  assert.equal(renewed.ecn.profile, 'consumer');
  assert.equal(renewed.audit.length, signed.audit.length + 1);
  assert.equal(await canRelease(legacy), true);
});

test('[Review] revoked approvals and altered profile cannot pass using unchanged commit metadata', async () => {
  const deps = await consumerLdo();
  const signed = await signFcc(deps);
  assert.equal(await canRelease(deps), true);
  await signFcc(deps, true);
  assert.equal(await canRelease(deps), false);
  const valid = deps.properties.get('ECU-3:specguard-ecn');
  for (const change of [
    { manualSignoffs: signed.ecn.manualSignoffs },
    { manualSignoffs: signed.ecn.manualSignoffs, confirmedManualIds: ['fcc-ce'] },
    { profile: 'medical' },
  ]) {
    deps.properties.set('ECU-3:specguard-ecn', { ...valid, ...change });
    assert.equal(await canRelease(deps), false);
    assert.deepEqual((await backend.loadEcn('ECU-3', deps)).ecn.confirmedManualIds, []);
    assert.equal((await backend.actionVerifyCompliance({ issueKey: 'ECU-3' }, deps)).scoreAvailable, false);
    assert.ok((await signFcc(deps)).error);
  }
});

test('[Review] a matching old primary and fence cannot replay a previously READY snapshot', async () => {
  const deps = await consumerLdo();
  await signFcc(deps);
  assert.equal(await canRelease(deps), true);
  const old = structuredClone(deps.properties);
  await applyPreset(deps, 'can');
  assert.equal(await canRelease(deps), false);
  for (const p of ['ECU-3:specguard-ecn', 'ECU-3:specguard-fence']) deps.properties.set(p, old.get(p));
  assert.equal(await canRelease(deps), false);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-3' }, deps)).scoreAvailable, false);
  assert.ok((await signFcc(deps)).error);
  const clean = await applyPreset(deps, 'can');
  assert.equal(clean.ecn.changeRevision, 3);
  assert.equal(clean.impact.riskScore, 100);
});

test('[Review] sign-off and revoke cannot silently overwrite each other during audit append', async () => {
  const deps = await consumerLdo();
  let overlap;
  const signed = await signFcc({
    ...deps,
    propertySet: async (k, p, v) => {
      if (p === 'specguard-audit') overlap = await signFcc(deps, true);
      return deps.propertySet(k, p, v);
    },
  });
  assert.equal(signed.error, undefined);
  assert.equal(overlap.conflict, true);
  assert.equal((await signFcc(deps, true)).error, undefined);
  assert.equal(await canRelease(deps), false);
  assert.deepEqual((await backend.loadAudit('ECU-3', deps)).slice(-2).map(e => e.action),
    ['manual-item-confirmed', 'manual-item-revoked']);
});

test('[Review] both preset buttons send the displayed version and a stale preset cannot overwrite CAN', async () => {
  const deps = await consumerLdo();
  const { ecn } = await backend.loadEcn('ECU-3', deps);
  await applyPreset(deps, 'can');
  const stale = await applyPreset(deps, 'ldo', {
    expectedChangeRevision: ecn.changeRevision, expectedChangeFingerprint: ecn.changeFingerprint,
    expectedStateVersion: ecn.stateVersion,
  });
  assert.equal(stale.conflict, true);
  assert.equal((await backend.assessIssue('ECU-3', deps)).impact.riskScore, 100);
  const panel = readFileSync(new URL('../src/frontend/panel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /invoke\('applyDemoChange', \{ variant, \.\.\.expectedVersion \}\)/);
  for (const variant of ['can', 'ldo']) assert.ok(panel.includes("applyPreset('" + variant + "')"));
});

test('[Review] dispatch refuses a revision changed while acquiring its lock and serializes actual creation', async () => {
  const deps = await consumerLdo();
  let posts = 0;
  let overlap;
  deps.createIssue = async () => {
    if (!posts) overlap = await applyPreset(deps, 'ldo');
    return { key: 'ECU-' + (100 + ++posts) };
  };
  deps.linkIssues = async () => ({ linked: true });
  const first = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, {
    ...deps,
    kvsSet: async (k, v, o) => {
      if (k.startsWith('dispatch:ECU-3:s')) await applyPreset(deps, 'can');
      return deps.kvsSet(k, v, o);
    },
  });
  assert.equal(posts, 0);
  assert.match(first.error, /changed|stale/i);
  assert.equal(deps.properties.has('ECU-3:specguard-downstream'), false);
  const retry = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.equal(retry.created.length, 5);
  assert.equal(overlap.conflict, true);
  assert.equal(deps.properties.get('ECU-3:specguard-downstream').changeRevision, 2);
});

test('[Review] pre-digest commits stay untrusted and non-dispatchable until upgraded, preserving profile without reusing attestations', async () => {
  const store = await consumerLdo();
  const signed = await signFcc(store);
  const deps = authorizedDeps(memoryStorage());
  seedCommittedProperty(deps, 'ECU-3', signed.ecn, { preDigest: true });
  const before = await backend.assessIssue('ECU-3', deps);
  assert.equal(before.gate.scoreTrusted, false);
  assert.equal(before.gate.needsUpgradeBlocked, true);
  assert.deepEqual(before.ecn.manualSignoffs, []);
  assert.equal(await canRelease(deps), false);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-3' }, deps)).scoreAvailable, false);
  assert.deepEqual((await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps)).created, []);
  const upgraded = await signFcc(deps);
  assert.equal(upgraded.ecn.profile, 'consumer');
  assert.equal(upgraded.gate.releaseReady, true);
  assert.equal(upgraded.gate.scoreTrusted, true);
  assert.equal(await canRelease(deps), true);
});

test('[Review] a missing, unreadable or unwritable current commit cannot authorize a release', async () => {
  const deps = await consumerLdo();
  await signFcc(deps);
  const head = 'ecn-commit:head:ECU-3';
  const unavailable = { status: 'unavailable', error: 'simulated outage' };
  const offline = { ...deps, kvsGet: async k => k === head ? unavailable : deps.kvsGet(k) };
  assert.equal(await canRelease(offline), false);
  assert.ok((await applyPreset(offline, 'can')).error);
  assert.equal(await canRelease(deps), true);
  deps.kv.delete(head);
  assert.equal(await canRelease(deps), false);
  assert.ok((await signFcc(deps)).error);
  const failing = { ...deps, kvsSet: async (k, v, o) => k === head ? unavailable : deps.kvsSet(k, v, o) };
  assert.ok((await applyPreset(failing, 'can')).error);
  assert.equal(await canRelease(deps), false);
  assert.equal((await applyPreset(deps, 'can')).impact.riskScore, 100);
});

test('[Review] clean recovery does not certify an unverified compliance profile', async () => {
  const deps = await consumerLdo();
  const raw = deps.properties.get('ECU-3:specguard-ecn');
  deps.properties.set('ECU-3:specguard-ecn', { ...raw, profile: 'medical' });
  assert.equal(await canRelease(deps), false);
  const clean = await applyPreset(deps, 'can');
  assert.equal(clean.ecn.profile, 'automotive');
  assert.equal(clean.impact.riskScore, 100);
});

test('[Review] dispatch stops on lock loss, leaves the pending reservation and preserves the next owner', async () => {
  const deps = await consumerLdo();
  const lock = 'dispatch:ECU-3:s1';
  let posts = 0;
  deps.createIssue = async () => {
    deps.kv.set(lock, { owner: 'another-dispatch' });
    return { key: 'ECU-' + (100 + ++posts) };
  };
  deps.linkIssues = async () => ({ linked: true });
  const result = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
  assert.match(result.error, /lock lost/i);
  assert.equal(posts, 1);
  assert.equal(result.created.length, 1);
  assert.equal(deps.kv.get(lock).owner, 'another-dispatch');
  assert.equal(deps.properties.get('ECU-3:specguard-downstream').pending, true);
  deps.kv.delete(lock);
  assert.match((await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps)).error, /unconfirmed/i);
  assert.equal(posts, 1);
});

test('[Review] a primary change during reservation stops dispatch before the first task POST', async () => {
  const deps = await consumerLdo();
  let posts = 0;
  const result = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, {
    ...deps,
    propertySet: async (k, p, v) => {
      if (p === 'specguard-downstream' && v.pending) deps.properties.delete(k + ':specguard-ecn');
      return deps.propertySet(k, p, v);
    },
    createIssue: async () => ({ key: 'ECU-' + (100 + ++posts) }),
    linkIssues: async () => ({ linked: true }),
  });
  assert.equal(posts, 0);
  assert.match(result.error, /changed|verify/i);
});

test('[Review] losing the lease during audit PUT warns and skips the stale mirror', async () => {
  const deps = await consumerLdo();
  const previous = deps.kv.get('audit:ECU-3');
  const result = await signFcc({
    ...deps,
    propertySet: async (k, p, v) => {
      if (p === 'specguard-audit') deps.kv.delete(heldSlot(deps, 'ecn-lock:ECU-3'));
      return deps.propertySet(k, p, v);
    },
  });
  assert.equal(result.error, undefined);
  assert.match(result.storageWarning, /audit.*lock/i);
  assert.deepEqual(deps.kv.get('audit:ECU-3'), previous);
});

test('[Review] losing the head while acquiring the edit lock cannot silently switch to recovery', async () => {
  const deps = await consumerLdo();
  const result = await applyPreset({
    ...deps,
    kvsSet: async (k, v, o) => {
      if (k.startsWith('ecn-lock:ECU-3:s')) deps.kv.delete('ecn-commit:head:ECU-3');
      return deps.kvsSet(k, v, o);
    },
  }, 'can');
  assert.equal(result.conflict, true);
  assert.equal(deps.properties.get('ECU-3:specguard-ecn').changeRevision, 1);
  assert.equal(await canRelease(deps), false);
});

test('[Final P2] a signed mirror never passes a checklist or authorizes writes during a primary outage', async () => {
  const deps = await consumerLdo();
  await signFcc(deps);
  for (const status of ['missing', 'unavailable']) {
    const fallback = {
      ...deps,
      propertyGet: async (k, p) => p === 'specguard-ecn' ? { status } : deps.propertyGet(k, p),
    };
    const panel = await backend.handleGetAssessment({ context: reviewContext }, fallback);
    const rovo = await backend.actionVerifyCompliance({ issueKey: 'ECU-3' }, fallback);
    assert.equal(panel.dataSource, 'kvs');
    assert.deepEqual(panel.ecn.manualSignoffs, []);
    assert.deepEqual(panel.ecn.confirmedManualIds, []);
    for (const items of [panel.compliance.items, rovo.checklist]) {
      assert.equal(items.find(i => i.ruleId === 'fcc-ce').status, 'manual');
    }
    assert.equal(await canRelease(fallback), false);
    assert.equal(rovo.scoreAvailable, false);
    assert.ok((await signFcc(fallback)).error);
    if (status === 'unavailable') assert.ok((await applyPreset(fallback, 'can')).error);
  }
  assert.equal(await canRelease(deps), true);
});

test('[Final P2] a missing primary can be rebuilt only from a clean preset, ignoring mirror data', async () => {
  const deps = await consumerLdo();
  await signFcc(deps);
  deps.properties.delete('ECU-3:specguard-ecn');
  const mirror = deps.kv.get('ecn:ECU-3');
  const displayed = await backend.loadEcn('ECU-3', deps);
  assert.equal(deps.properties.has('ECU-3:specguard-ecn'), false);
  assert.equal(await canRelease(deps), false);
  deps.kv.set('ecn:ECU-3', { ...mirror, stateVersion: 999, changeRevision: 888, bom: null });
  const stale = await applyPreset(deps, 'can', { expectedStateVersion: displayed.ecn.stateVersion });
  assert.equal(stale.conflict, true);
  const clean = await applyPreset(deps, 'can');
  assert.equal(clean.error, undefined);
  assert.equal(clean.impact.riskScore, 100);
  assert.equal(clean.ecn.profile, 'automotive');
  assert.equal(clean.ecn.changeRevision, 2);
  assert.equal(clean.ecn.stateVersion, 4);
  assert.deepEqual(clean.ecn.manualSignoffs, []);
  assert.equal((await backend.loadEcn('ECU-3', deps)).source, 'issue-property');
});

test('[Final P2] clean recovery cannot overwrite a primary that reappears under the lock', async () => {
  const deps = await consumerLdo();
  const original = deps.properties.get('ECU-3:specguard-ecn');
  deps.properties.delete('ECU-3:specguard-ecn');
  const result = await applyPreset({
    ...deps,
    kvsSet: async (k, v, options) => {
      if (k.startsWith('ecn-lock:ECU-3:s')) deps.properties.set('ECU-3:specguard-ecn', original);
      return deps.kvsSet(k, v, options);
    },
  }, 'can');
  assert.equal(result.conflict, true);
  assert.equal(deps.properties.get('ECU-3:specguard-ecn'), original);
});

test('[Final P2] malformed original sign-offs and inconsistent confirmed IDs block scoring and migration', async () => {
  const signed = await signFcc(await consumerLdo());
  const { stateVersion, writeToken, ...original } = signed.ecn;
  const [approval] = original.manualSignoffs;
  for (const change of [
    { manualSignoffs: [null] }, { manualSignoffs: [{}] }, { manualSignoffs: [approval, approval] },
    { manualSignoffs: [{ ...approval, accountId: ' ' }] },
    { manualSignoffs: [{ ...approval, changeRevision: 9 }] },
    { manualSignoffs: [{ ...approval, verifiedPermissions: [null] }] },
    { manualSignoffs: [{ ...approval, confirmedAt: false }] },
    { confirmedManualIds: [null] }, { confirmedManualIds: [''] }, { confirmedManualIds: ['unknown'] },
    { confirmedManualIds: ['fcc-ce', 'fcc-ce'] }, { confirmedManualIds: [] },
  ]) {
    const deps = authorizedDeps(memoryStorage());
    const damaged = { ...original, ...change };
    deps.properties.set('ECU-3:specguard-ecn', damaged);
    const assessment = await backend.assessIssue('ECU-3', deps);
    assert.equal(assessment.gate.scoreTrusted, false);
    assert.ok(assessment.integrityErrors.length);
    assert.equal(await canRelease(deps), false);
    assert.ok((await signFcc(deps)).error);
    assert.ok((await applyPreset(deps, 'can')).error);
    assert.equal(deps.properties.get('ECU-3:specguard-ecn'), damaged);
  }
});

test('[Final P2] no creation audit when every task fails or is unconfirmed', async () => {
  for (const uncertain of [false, true]) {
    const deps = await consumerLdo();
    const prior = await backend.loadAudit('ECU-3', deps);
    deps.createIssue = async () => ({ error: 'simulated failure', uncertain });
    const result = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
    assert.equal(result.created.length, 0);
    assert.equal(result.failures.length, 3);
    assert.equal(deps.properties.get('ECU-3:specguard-downstream').pending, uncertain);
    assert.deepEqual(await backend.loadAudit('ECU-3', deps), prior);
  }
});

test('[Final P2] a mid-batch ECN change preserves confirmed keys without replacing a newer reservation', async () => {
  for (const newer of [false, true]) {
    const deps = await consumerLdo();
    const next = { changeRevision: 2, changeFingerprint: 'new', pending: true, tasks: [] };
    let posts = 0;
    deps.createIssue = async () => {
      const prop = deps.properties.get('ECU-3:specguard-ecn');
      deps.properties.set('ECU-3:specguard-ecn', { ...prop, changeRevision: 2 });
      if (newer) deps.properties.set('ECU-3:specguard-downstream', next);
      return { key: 'ECU-' + (100 + ++posts) };
    };
    deps.linkIssues = async () => ({ linked: true });
    const result = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
    assert.match(result.error, /changed/i);
    assert.equal(posts, 1);
    assert.equal(result.created[0].key, 'ECU-101');
    const record = deps.properties.get('ECU-3:specguard-downstream');
    if (newer) assert.equal(record, next);
    else {
      assert.equal(record.changeRevision, 1);
      assert.equal(record.pending, true);
      // Because ECN changed during createIssue, pre-link verification skipped linkIssues (linked: false).
      assert.deepEqual(record.tasks, [{ key: 'ECU-101', domain: result.created[0].domain, linked: false }]);
      const audit = (await backend.loadAudit('ECU-3', deps)).at(-1);
      assert.equal(audit.changeRevision, 1);
      assert.deepEqual(audit.tasks, ['ECU-101']);
    }
  }
});

test('[P1-A] concurrent sign-off cannot overwrite a newer CAN engineering change (CAS + lock + stale payload)', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-23' } } };

  // Seed LDO rev 1 under Consumer profile (ready to sign off).
  const ldo = await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  const prof = await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  const staleRev = prof.ecn.changeRevision;
  const staleFp = prof.ecn.changeFingerprint;
  const staleVer = prof.ecn.stateVersion;
  assert.equal(staleRev, 1);

  // 1) Delayed LDO rev 1 sign-off pauses after loadEcn while CAN rev 2 commits.
  let releaseDelayedRead;
  const readGate = new Promise((resolve) => { releaseDelayedRead = resolve; });
  let delayedOnce = false;
  const delayedSignoffDeps = authorizedDeps(store, {
    propertyGet: async (key, prop) => {
      const res = await store.propertyGet(key, prop);
      if (prop === 'specguard-ecn' && !delayedOnce) {
        delayedOnce = true;
        await readGate;
      }
      return res;
    },
  });

  const signoffPromise = backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    delayedSignoffDeps,
  );
  await new Promise((r) => setTimeout(r, 10));

  // Newer engineering change (CAN swap -> rev 2, BLOCKED) commits first.
  const can = await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
  assert.equal(can.error, undefined);
  assert.equal(can.ecn.changeRevision, 2);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-23' } }, deps)).result, false);

  // Release delayed LDO rev 1 sign-off: CAS check must fail closed and never roll back CAN rev 2.
  releaseDelayedRead();
  const staleSignoff = await signoffPromise;
  assert.equal(staleSignoff.conflict, true);
  assert.match(staleSignoff.error, /stale|concurrent/i);
  assert.equal(store.properties.get('ECU-23:specguard-ecn').changeRevision, 2);
  assert.deepEqual(store.properties.get('ECU-23:specguard-ecn').confirmedManualIds, []);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-23' } }, deps)).result, false);

  // 2) Stale UI payload carrying old revision/fingerprint/stateVersion is also rejected.
  const staleUiSignoff = await backend.handleConfirmManualItem(
    {
      payload: {
        ruleId: 'fcc-ce',
        approverRole: 'emc-regulatory',
        expectedChangeRevision: staleRev,
        expectedChangeFingerprint: staleFp,
        expectedStateVersion: staleVer,
      },
      context: ctx,
    },
    deps,
  );
  assert.equal(staleUiSignoff.conflict, true);
  assert.match(staleUiSignoff.error, /revision|reload/i);

  const staleUiProfile = await backend.handleSetProfile(
    { payload: { profile: 'medical', expectedStateVersion: staleVer }, context: ctx },
    deps,
  );
  assert.equal(staleUiProfile.conflict, true);
  assert.match(staleUiProfile.error, /concurrently|reload/i);

  // 3) Overlapping in-flight propertySet is serialized by KVS lock: no silent rollback.
  let releaseInFlightWrite;
  const writeGate = new Promise((resolve) => { releaseInFlightWrite = resolve; });
  let pausedWrite = false;
  const slowWriteDeps = authorizedDeps(store, {
    propertySet: async (key, prop, val) => {
      if (prop === 'specguard-ecn' && !pausedWrite) {
        pausedWrite = true;
        await writeGate;
      }
      return store.propertySet(key, prop, val);
    },
  });
  const inFlight = backend.handleSetProfile({ payload: { profile: 'automotive' }, context: ctx }, slowWriteDeps);
  await new Promise((r) => setTimeout(r, 10));
  const overlapping = await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  assert.equal(overlapping.conflict, true);
  assert.match(overlapping.error, /concurrent/i);
  releaseInFlightWrite();
  const finished = await inFlight;
  assert.equal(finished.error, undefined);
  assert.equal(store.properties.get('ECU-23:specguard-ecn').profile, 'automotive');
  assert.equal(store.properties.get('ECU-23:specguard-ecn').changeRevision, 2);
});

test('[P1-B] stale KVS mirror after failed KVS write never auto-migrates back to primary when primary is missing', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-2', extension: { issue: { key: 'ECU-24' } } };

  // 1) LDO + Consumer + FCC/CE sign-off -> READY (written to primary and mirrored to KVS).
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  const ready = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(ready.gate.releaseReady, true);

  // 2) CAN swap (BLOCKED) acquires lock & saves to primary while secondary KVS mirror write & purge fail,
  // leaving the expired LDO READY record behind in KVS.
  const kvsMirrorFailDeps = authorizedDeps(store, {
    kvsSet: async (key, value, options) =>
      key === 'ecn:ECU-24'
        ? { status: 'unavailable', error: 'KVS mirror timeout' }
        : store.kvsSet(key, value, options),
    kvsDelete: async (key) => {
      if (key === 'ecn:ECU-24') throw new Error('KVS mirror delete timeout');
      return store.kvsDelete(key);
    },
  });
  const can = await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, kvsMirrorFailDeps);
  assert.equal(can.error, undefined);
  assert.match(can.storageWarning, /kvs write failed/i);
  assert.equal(can.gate.releaseReady, false);

  // 3) Primary issue-property disappears (404). Stale LDO READY mirror in KVS must NOT restore to primary!
  store.properties.delete('ECU-24:specguard-ecn');

  const loaded = await backend.loadEcn('ECU-24', deps);
  assert.equal(loaded.source, 'kvs');
  assert.ok(loaded.storageErrors.length > 0);
  assert.equal(store.properties.has('ECU-24:specguard-ecn'), false);

  const verdict = await backend.releaseGateValidator({ issue: { key: 'ECU-24' } }, deps);
  assert.equal(verdict.result, false);
  assert.match(verdict.errorMessage, /Storage error|fail-closed/i);

  const panel = await backend.handleGetAssessment({ context: ctx }, deps);
  assert.equal(panel.gate.releaseReady, false);
  assert.equal(panel.gate.scoreTrusted, false);

  const rovo = await backend.actionVerifyCompliance({ issueKey: 'ECU-24' }, deps);
  assert.equal(rovo.releaseReady, false);
  assert.equal(rovo.scoreAvailable, false);
  assert.equal(store.properties.has('ECU-24:specguard-ecn'), false);

  // 4) Even an unmarked historical mirror with missing audit property cannot auto-restore to READY!
  const untagged = { ...store.kv.get('ecn:ECU-24') };
  delete untagged._mirror;
  store.kv.set('ecn:ECU-24', untagged);
  store.properties.delete('ECU-24:specguard-audit');
  const loadedUntagged = await backend.loadEcn('ECU-24', deps);
  assert.ok(loadedUntagged.storageErrors.length > 0);
  assert.equal(store.properties.has('ECU-24:specguard-ecn'), false);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-24' } }, deps)).result, false);
});

test('[P1-A] independent module instances fail closed when distributed lock is unavailable or expires before/during write', async () => {
  const b1 = await import('../src/index.js?p1a-inst=1');
  const b2 = await import('../src/index.js?p1a-inst=2');

  // Case 1: Independent instances + KVS unavailable -> both writers fail closed (no CAS-only rollback).
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-25' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    const kvsDownDeps = authorizedDeps(store, {
      kvsSet: async () => ({ status: 'unavailable', error: 'KVS offline' }),
    });
    const signRes = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      kvsDownDeps,
    );
    const canRes = await b2.handleApplyDemoChange(
      { payload: { variant: 'can' }, context: ctx },
      kvsDownDeps,
    );
    assert.match(signRes.error, /lock|persist/i);
    assert.match(canRes.error, /lock|persist/i);
    assert.equal(store.properties.get('ECU-25:specguard-ecn').changeRevision, 1);
    assert.deepEqual(store.properties.get('ECU-25:specguard-ecn').confirmedManualIds, []);
  }

  // Case 2: Independent instances + simulated lock expiry after CAS re-read (before propertySet).
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-26' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let release;
    const paused = new Promise((r) => { release = r; });
    let pausedOnce = false;
    const slowAfterCas = authorizedDeps(store, {
      propertyGet: async (k, p) => {
        const res = await store.propertyGet(k, p);
        if (p === 'specguard-ecn' && store.kv.has(heldSlot(store, 'ecn-lock:ECU-26')) && !pausedOnce) {
          pausedOnce = true;
          await paused;
        }
        return res;
      },
    });
    const pSign = b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      slowAfterCas,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Simulate KVS TTL lock expiry, then Instance 2 commits CAN rev 2 (BLOCKED).
    store.kv.delete(heldSlot(store, 'ecn-lock:ECU-26'));
    const can = await b2.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
    assert.equal(can.error, undefined);
    assert.equal(can.ecn.changeRevision, 2);
    release();
    const sign = await pSign;
    assert.equal(sign.conflict, true);
    assert.match(sign.error, /lock|ownership|expired|stale|lags behind/i);
    assert.equal(store.properties.get('ECU-26:specguard-ecn').changeRevision, 2);
    assert.equal((await b2.releaseGateValidator({ issue: { key: 'ECU-26' } }, deps)).result, false);
  }

  // Case 3: Independent instances + lock expiry MID-propertySet -> delayed write lands late,
  // post-write ownership check rejects AND commit fence keeps validator BLOCKED (never READY).
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-27' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let release;
    const paused = new Promise((r) => { release = r; });
    let pausedOnce = false;
    const delayedPut = authorizedDeps(store, {
      propertySet: async (k, p, v) => {
        if (p === 'specguard-ecn' && !pausedOnce) {
          pausedOnce = true;
          await paused;
        }
        return store.propertySet(k, p, v);
      },
    });
    const pSign = b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      delayedPut,
    );
    await new Promise((r) => setTimeout(r, 15));
    // Lock expires mid-flight -> Instance 2 commits CAN rev 2 + commit fence.
    store.kv.delete(heldSlot(store, 'ecn-lock:ECU-27'));
    const can = await b2.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
    assert.equal(can.error, undefined);
    assert.equal(can.ecn.changeRevision, 2);
    // Delayed PUT finally lands in Jira after lock expiry!
    release();
    const sign = await pSign;
    assert.equal(sign.conflict, true);
    assert.match(sign.error, /lock|ownership|expired/i);
    // Commit fence catches stale overwrite across all surfaces -> validator MUST stay BLOCKED!
    const verdict = await b2.releaseGateValidator({ issue: { key: 'ECU-27' } }, deps);
    assert.equal(verdict.result, false);
    assert.match(verdict.errorMessage, /stale overwrite|integrity|conflicts/i);
    const panel = await b2.handleGetAssessment({ context: ctx }, deps);
    assert.equal(panel.gate.releaseReady, false);
    assert.equal(panel.gate.scoreTrusted, false);
  }
});

test('[P1-B] concurrent loadEcn on KVS-only record never writes to primary or overwrites committed CAN rev2', async () => {
  const b1 = await import('../src/index.js?p1b-inst=1');
  const b2 = await import('../src/index.js?p1b-inst=2');
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-28' } } };
  const ldoFp = b1.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_LDO_SECOND_SOURCE);
  store.kv.set('ecn:ECU-28', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
    profile: 'consumer',
    changeRevision: 1,
    changeFingerprint: ldoFp,
    manualSignoffs: [
      {
        ruleId: 'fcc-ce',
        approverRole: 'emc-regulatory',
        accountId: 'acct-1',
        changeRevision: 1,
        changeFingerprint: ldoFp,
        confirmedAt: '2026-12-14T00:00:00Z',
      },
    ],
    confirmedManualIds: ['fcc-ce'],
  });

  // Pause b1.loadEcn right after KVS read while b2 commits CAN rev 2 directly to primary.
  let release;
  const paused = new Promise((r) => { release = r; });
  const slowReadDeps = authorizedDeps(store, {
    kvsGet: async (k) => {
      const r = await store.kvsGet(k);
      if (k === 'ecn:ECU-28') await paused;
      return r;
    },
  });
  const pLoad = b1.loadEcn('ECU-28', slowReadDeps);
  await new Promise((r) => setTimeout(r, 15));
  await b2.saveEcn(
    'ECU-28',
    {
      bom: seedData.DEMO_BOM,
      changes: seedData.DEMO_CHANGE_CAN_SWAP,
      profile: 'automotive',
      changeRevision: 2,
      changeFingerprint: b2.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_CAN_SWAP),
      stateVersion: 2,
      manualSignoffs: [],
      confirmedManualIds: [],
    },
    deps,
  );
  release();
  const loaded = await pLoad;
  assert.ok(loaded.storageErrors.length > 0);
  // Primary CAN rev 2 was never overwritten by legacy auto-migration!
  assert.equal(store.properties.get('ECU-28:specguard-ecn').changeRevision, 2);
  assert.equal((await b2.releaseGateValidator({ issue: { key: 'ECU-28' } }, deps)).result, false);
});

test('[P1-A] commit fence is authoritative: missing/unavailable fence, failed fence commit, and uncommitted property-ahead-of-fence all BLOCK across Validator/Panel/Rovo until clean rewrite under lock', async () => {
  const b1 = await import('../src/index.js?fence-inst=1');
  const b2 = await import('../src/index.js?fence-inst=2');

  const assertAllBlocked = async (issueKey, ctx, readDeps) => {
    const val = await b2.releaseGateValidator({ issue: { key: issueKey } }, readDeps);
    const panel = await b2.handleGetAssessment({ context: ctx }, readDeps);
    const impact = await b2.actionAnalyzeImpact({ issueKey }, readDeps);
    const verify = await b2.actionVerifyCompliance({ issueKey }, readDeps);
    assert.equal(val.result, false);
    assert.equal(panel.gate.releaseReady, false);
    assert.equal(panel.gate.scoreTrusted, false);
    assert.equal(impact.releaseReady, false);
    assert.equal(impact.scoreAvailable, false);
    assert.equal(verify.releaseReady, false);
    assert.equal(verify.scoreAvailable, false);
  };

  // Scenario 1: Fence deleted or unavailable after delayed LDO overwrite of CAN rev 2 -> ALL surfaces BLOCKED.
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-29' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let release;
    const paused = new Promise((r) => { release = r; });
    let once = false;
    const pSign = b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-ecn' && !once) { once = true; await paused; }
          return store.propertySet(k, p, v);
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    store.kv.delete(heldSlot(store, 'ecn-lock:ECU-29'));
    await b2.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
    release();
    await pSign;

    // Fence unavailable on read -> BLOCKED across Validator/Panel/Rovo.
    await assertAllBlocked('ECU-29', ctx, authorizedDeps(store, {
      propertyGet: async (k, p) => p === 'specguard-fence' ? { status: 'unavailable', error: 'Jira 503' } : store.propertyGet(k, p),
    }));
    // Fence deleted -> BLOCKED across Validator/Panel/Rovo.
    store.properties.delete('ECU-29:specguard-fence');
    await assertAllBlocked('ECU-29', ctx, deps);
  }

  // Scenario 2: Fence write failure during CAN rev 2 -> CAN must NOT report success, and even if delayed sign-off
  // overwrites primary, all surfaces stay BLOCKED until a clean rewrite under lock!
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-30' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let release;
    const paused = new Promise((r) => { release = r; });
    let once = false;
    const pSign = b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-ecn' && !once) { once = true; await paused; }
          return store.propertySet(k, p, v);
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    store.kv.delete(heldSlot(store, 'ecn-lock:ECU-30'));
    const can = await b2.handleApplyDemoChange(
      { payload: { variant: 'can' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) =>
          p === 'specguard-fence' ? { status: 'unavailable', error: 'fence write failed' } : store.propertySet(k, p, v),
      }),
    );
    assert.match(can.error, /fence|persist/i);
    release();
    const staleSign = await pSign;
    assert.equal(staleSign.conflict, true);
    await assertAllBlocked('ECU-30', ctx, deps);

    // Clean rewrite under lock recovers the issue cleanly with a committed fence and zero sign-offs.
    const recovered = await b2.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    assert.equal(recovered.error, undefined);
    assert.deepEqual(recovered.ecn.confirmedManualIds, []);
    assert.equal(recovered.gate.scoreTrusted, true);
  }

  // Scenario 3: Lock lost immediately after propertySet -> rejected sign-off leaves property ahead of fence (v3 > v2),
  // which MUST read BLOCKED (uncommitted) across Validator/Panel/Rovo — NEVER READY!
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-31' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          const r = await store.propertySet(k, p, v);
          if (p === 'specguard-ecn') store.kv.delete(heldSlot(store, 'ecn-lock:ECU-31'));
          return r;
        },
      }),
    );
    assert.equal(sign.conflict, true);
    assert.equal(store.properties.get('ECU-31:specguard-ecn').stateVersion, 3);
    assert.equal(store.properties.get('ECU-31:specguard-fence').committed, false);
    await assertAllBlocked('ECU-31', ctx, deps);
  }

  // Scenario 4: Seed path fails closed if fence cannot be established atomically under lock.
  {
    const store = memoryStorage();
    let seq = 0;
    const seeded = await b1.handleSeedDemoIssues(
      { payload: { projectKey: 'ECU' }, context: { accountId: 'acct-seed' } },
      authorizedDeps(store, {
        createIssue: async () => ({ key: `ECU-${400 + ++seq}` }),
        propertySet: async (k, p, v) =>
          p === 'specguard-fence' && v?.committed === true
            ? { status: 'unavailable', error: 'fence offline' }
            : store.propertySet(k, p, v),
      }),
    );
    assert.deepEqual(seeded.created, []);
    assert.equal(seeded.failures.length, 2);
    assert.equal((await b1.releaseGateValidator({ issue: { key: 'ECU-401' } }, store)).result, false);
  }

  // Scenario 5: 4-phase commit-point semantics across Phase 3 (fence) and Phase 4 (permanent KVS commit marker):
  // (a) Lock expires during Phase 3 fence PUT -> Phase 4 marker is NEVER attempted -> REJECTED + all 4 surfaces BLOCK;
  // (b) Concurrent read while lock is still held during Phase 4 is BLOCKED; if lock expires during Phase 4 PUT
  //     after commit marker landed cleanly (no competing writer), caller outcome matches effective state (SUCCESS/READY);
  // (c) If a competing CAN rev 2 writer took over during Phase 4 lock expiry, sign-off is REJECTED + all 4 surfaces BLOCK!
  {
    // (a): Lock expires during Phase 3 fence PUT -> Phase 4 never attempted -> REJECTED + BLOCKED.
    const storeP3 = memoryStorage();
    const depsP3 = authorizedDeps(storeP3);
    const ctxP3 = { accountId: 'acct-1', extension: { issue: { key: 'ECU-32' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxP3 }, depsP3);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxP3 }, depsP3);

    let phase4Attempted = false;
    let readAfterP3LockExpired = null;
    const signP3 = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxP3 },
      authorizedDeps(storeP3, {
        propertySet: async (k, p, v) => {
          const r = await storeP3.propertySet(k, p, v);
          if (p === 'specguard-fence' && v?.committed === true) {
            storeP3.kv.delete(heldSlot(storeP3, 'ecn-lock:ECU-32'));
            // Without Phase 4 commit marker, concurrent read MUST stay BLOCKED even after lock expires.
            readAfterP3LockExpired = (await b2.releaseGateValidator({ issue: { key: 'ECU-32' } }, depsP3)).result;
          }
          return r;
        },
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-commit:ECU-32:') && v?.committed === true) phase4Attempted = true;
          return storeP3.kvsSet(k, v, o);
        },
      }),
    );
    assert.equal(readAfterP3LockExpired, false);
    assert.equal(phase4Attempted, false);
    assert.equal(signP3.conflict, true);
    await assertAllBlocked('ECU-32', ctxP3, depsP3);

    // (b): Lock expires during Phase 4 commit marker PUT -> MUST fail closed (conflict + BLOCKED on all 4 surfaces),
    //      never sealed and never READY!
    const storeP4 = memoryStorage();
    const depsP4 = authorizedDeps(storeP4);
    const ctxP4 = { accountId: 'acct-1', extension: { issue: { key: 'ECU-52' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxP4 }, depsP4);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxP4 }, depsP4);

    let readWhileLockedBlocked = false;
    let readAfterLockExpired = null;
    const signP4 = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxP4 },
      authorizedDeps(storeP4, {
        kvsSet: async (k, v, o) => {
          const r = await storeP4.kvsSet(k, v, o);
          if (k.startsWith('ecn-commit:ECU-52:') && v?.committed === true) {
            // While lock is held, concurrent reads are BLOCKED.
            await assertAllBlocked('ECU-52', ctxP4, depsP4);
            readWhileLockedBlocked = true;
            // Lock expires before final seal -> still BLOCKED (never sealed!).
            storeP4.kv.delete(heldSlot(storeP4, 'ecn-lock:ECU-52'));
            readAfterLockExpired = (await b2.releaseGateValidator({ issue: { key: 'ECU-52' } }, depsP4)).result;
          }
          return r;
        },
      }),
    );
    assert.equal(readWhileLockedBlocked, true);
    assert.equal(readAfterLockExpired, false);
    assert.equal(signP4.conflict, true);
    await assertAllBlocked('ECU-52', ctxP4, depsP4);

    // (c): Lock expires during Phase 4 marker PUT AND competing CAN rev 2 writer overwrites property -> REJECTED + BLOCKED!
    const storeC = memoryStorage();
    const depsC = authorizedDeps(storeC);
    const ctxC = { accountId: 'acct-1', extension: { issue: { key: 'ECU-39' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxC }, depsC);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxC }, depsC);
    const signC = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxC },
      authorizedDeps(storeC, {
        kvsSet: async (k, v, o) => {
          const r = await storeC.kvsSet(k, v, o);
          if (k.startsWith('ecn-commit:ECU-39:')) {
            storeC.kv.delete(heldSlot(storeC, 'ecn-lock:ECU-39'));
            // Competing writer supersedes specguard-ecn with CAN rev 2!
            storeC.properties.set('ECU-39:specguard-ecn', {
              ...storeC.properties.get('ECU-39:specguard-ecn'),
              changes: seedData.DEMO_CHANGE_CAN_SWAP,
              changeRevision: 2,
              changeFingerprint: b2.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_CAN_SWAP),
              stateVersion: 4,
              writeToken: 'competing-can-token',
            });
          }
          return r;
        },
      }),
    );
    assert.equal(signC.conflict, true);
    await assertAllBlocked('ECU-39', ctxC, depsC);
  }

  // Scenario 6: Ambiguous Phase 3 fence PUT (504 timeout) & abort-record consistency:
  // (a) PUT landed remotely then 504 -> readback confirms exact commit + clean abort state -> consistent SUCCESS/READY;
  // (b) PUT did NOT land remotely (fence still committed:false) -> REJECTED, stays BLOCKED even after deleting
  //     specguard-abort and wiping KVS;
  // (c) Abort record already contains token (e.g. remote abort PUT succeeded then 504) -> readback NEVER reports
  //     success, and all 4 subsequent reads BLOCK;
  // (d) Phase 2 lock loss -> abortWriteToken invalidates fence AND specguard-ecn writeToken itself, so deleting
  //     specguard-abort + wiping KVS + failed fence rollback STILL reads BLOCKED permanently!
  {
    // (a) Phase 3 PUT landed remotely then 504 -> consistent SUCCESS/READY.
    const storeA = memoryStorage();
    const depsA = authorizedDeps(storeA);
    const ctxA = { accountId: 'acct-1', extension: { issue: { key: 'ECU-33' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxA }, depsA);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxA }, depsA);
    const signA = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxA },
      authorizedDeps(storeA, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.committed === true) {
            await storeA.propertySet(k, p, v);
            return { status: 'unavailable', error: '504 Gateway Timeout' };
          }
          return storeA.propertySet(k, p, v);
        },
      }),
    );
    assert.equal(signA.error, undefined);
    assert.equal(signA.gate.releaseReady, true);
    assert.equal((await b2.releaseGateValidator({ issue: { key: 'ECU-33' } }, depsA)).result, true);

    // (b) Phase 3 PUT returns 504 before writing (readback sees pending) -> REJECTED + abortWriteToken embeds
    //     `aborted:<token>` into specguard-ecn; even if the delayed Phase 3 PUT lands afterwards AND specguard-abort
    //     is deleted AND KVS is wiped, all 4 surfaces stay BLOCKED permanently!
    const storeB = memoryStorage();
    const depsB = authorizedDeps(storeB);
    const ctxB = { accountId: 'acct-1', extension: { issue: { key: 'ECU-38' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxB }, depsB);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxB }, depsB);
    let delayedCommitPayload = null;
    const signB = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxB },
      authorizedDeps(storeB, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.committed === true) {
            delayedCommitPayload = structuredClone(v);
            return { status: 'unavailable', error: '504 before commit' };
          }
          return storeB.propertySet(k, p, v);
        },
      }),
    );
    assert.match(signB.error, /fence|persist/i);
    assert.match(storeB.properties.get('ECU-38:specguard-ecn').writeToken, /^aborted:/);
    // Simulate delayed Phase 3 commit PUT landing AFTER rejection + abort-property deletion + KVS wipe!
    storeB.properties.set('ECU-38:specguard-fence', delayedCommitPayload);
    storeB.properties.delete('ECU-38:specguard-abort');
    storeB.kv.clear();
    await assertAllBlocked('ECU-38', ctxB, depsB);

    // (c) Abort record already has token when Phase 3 returns 504 -> readback rejects AND embeds `aborted:<token>`
    //     into specguard-ecn + tombstones fence; deleting specguard-abort + wiping KVS STILL keeps all 4 reads BLOCKED!
    const storeC = memoryStorage();
    const depsC = authorizedDeps(storeC);
    const ctxC = { accountId: 'acct-1', extension: { issue: { key: 'ECU-50' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxC }, depsC);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxC }, depsC);
    const signC = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxC },
      authorizedDeps(storeC, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.committed === true) {
            await storeC.propertySet(k, p, v);
            // Simulate remote abort record containing this writeToken.
            storeC.properties.set('ECU-50:specguard-abort', { tokens: [v.writeToken] });
            return { status: 'unavailable', error: '504 timeout' };
          }
          return storeC.propertySet(k, p, v);
        },
      }),
    );
    assert.match(signC.error, /fence|persist/i);
    assert.match(storeC.properties.get('ECU-50:specguard-ecn').writeToken, /^aborted:/);
    storeC.properties.delete('ECU-50:specguard-abort');
    storeC.kv.clear();
    await assertAllBlocked('ECU-50', ctxC, depsC);

    // (d) Phase 2 lock loss with failed fence rollback + deleted specguard-abort + wiped KVS:
    // embedded aborted writeToken in specguard-ecn + pending fence keeps all 4 checks BLOCKED permanently,
    // and clean rewrite under lock recovers it!
    const storeD = memoryStorage();
    const depsD = authorizedDeps(storeD);
    const ctxD = { accountId: 'acct-1', extension: { issue: { key: 'ECU-51' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxD }, depsD);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxD }, depsD);
    const signD = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxD },
      authorizedDeps(storeD, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.aborted === true) {
            return { status: 'unavailable', error: '504 fence rollback failed' };
          }
          const r = await storeD.propertySet(k, p, v);
          if (p === 'specguard-ecn') storeD.kv.delete(heldSlot(storeD, 'ecn-lock:ECU-51'));
          return r;
        },
      }),
    );
    assert.equal(signD.conflict, true);
    assert.match(storeD.properties.get('ECU-51:specguard-ecn').writeToken, /^aborted:/);
    storeD.properties.delete('ECU-51:specguard-abort');
    storeD.kv.clear();
    await assertAllBlocked('ECU-51', ctxD, depsD);

    const recovered = await b2.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxD }, depsD);
    assert.equal(recovered.error, undefined);
    assert.equal(storeD.properties.get('ECU-51:specguard-fence').committed, true);
    assert.deepEqual(recovered.ecn.confirmedManualIds, []);
  }

  // Scenario 7: Exact-match bypass guard — normalization & fence checks require exact untrimmed
  // string/integer equality: any missing, corrupted, wrong-type, or whitespace-padded field BLOCKS all 4 checks.
  {
    const corruptors = [
      (raw) => { delete raw.changeRevision; },
      (raw) => { raw.changeRevision = '1'; },
      (raw) => { raw.changeFingerprint = 'sha256:CORRUPTED'; },
      (raw) => { raw.changeFingerprint = `${raw.changeFingerprint} `; },
      (raw) => { delete raw.stateVersion; },
      (raw) => { delete raw.writeToken; },
      (raw) => { raw.writeToken = `${raw.writeToken} `; },
      (raw) => { raw.writeToken = ` ${raw.writeToken}`; },
    ];
    for (let i = 0; i < corruptors.length; i++) {
      const store = memoryStorage();
      const deps = authorizedDeps(store);
      const issueKey = `ECU-${40 + i}`;
      const ctx = { accountId: 'acct-1', extension: { issue: { key: issueKey } } };
      await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
      await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
      const ok = await b1.handleConfirmManualItem(
        { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
        deps,
      );
      assert.equal(ok.gate.releaseReady, true);

      corruptors[i](store.properties.get(`${issueKey}:specguard-ecn`));
      await assertAllBlocked(issueKey, ctx, deps);
    }
  }
});

test('[P1-A] Phase 4 positive commit marker blocks delayed Phase 3 resurrection, delayed Phase 4 marker after abort, and legacy pre-marker records across all 4 surfaces', async () => {
  const b1 = await import('../src/index.js?phase4-inst=1');
  const b2 = await import('../src/index.js?phase4-inst=2');

  const assertAllBlocked = async (issueKey, ctx, d) => {
    const val = await b2.releaseGateValidator({ issue: { key: issueKey } }, d);
    assert.equal(val.result, false, `validator must block ${issueKey}`);
    const panel = await b2.handleGetAssessment({ context: ctx }, d);
    assert.equal(panel.gate.releaseReady, false, `panel must block ${issueKey}`);
    assert.equal(panel.gate.scoreTrusted, false, `panel score must be untrusted for ${issueKey}`);
    const impact = await b2.actionAnalyzeImpact({ issueKey }, d);
    assert.equal(impact.releaseReady, false, `Rovo impact must block ${issueKey}`);
    assert.equal(impact.scoreAvailable, false, `Rovo impact score must be unavailable for ${issueKey}`);
    const verify = await b2.actionVerifyCompliance({ issueKey }, d);
    assert.equal(verify.releaseReady, false, `Rovo verify must block ${issueKey}`);
    assert.equal(verify.scoreAvailable, false, `Rovo verify score must be unavailable for ${issueKey}`);
  };

  // Regression 1 (GPT re-final h scenario 1):
  // Delayed Phase 3 PUT (`specguard-fence` committed:true) + failed `specguard-ecn` embedding write (503)
  // + `specguard-abort` deletion + KVS wipe -> MUST stay BLOCKED on all 4 surfaces (Phase 4 marker was never written).
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-601' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let delayedFencePayload = null;
    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.committed === true) {
            delayedFencePayload = structuredClone(v);
            return { status: 'unavailable', error: '504 Phase 3 timeout' };
          }
          if (p === 'specguard-ecn' && String(v?.writeToken || '').startsWith('aborted:')) {
            return { status: 'unavailable', error: '503 embedding write failed' };
          }
          return store.propertySet(k, p, v);
        },
      }),
    );
    assert.ok(sign.error, 'sign-off must fail closed');
    assert.ok(delayedFencePayload, 'Phase 3 payload should have been captured');
    // Simulate delayed Phase 3 PUT landing + abort deletion + KVS wipe.
    store.properties.set('ECU-601:specguard-fence', delayedFencePayload);
    store.properties.delete('ECU-601:specguard-abort');
    store.kv.clear();
    await assertAllBlocked('ECU-601', ctx, deps);
  }

  // Regression 2 (GPT re-final h scenario 2):
  // Delayed Phase 3 PUT + completely unavailable abort storage (no deletions at all)
  // -> MUST stay BLOCKED on all 4 surfaces (Phase 4 marker was never written).
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-602' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let delayedFencePayload = null;
    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          if (p === 'specguard-fence' && v?.committed === true) {
            delayedFencePayload = structuredClone(v);
            return { status: 'unavailable', error: '504 Phase 3 timeout' };
          }
          if (p === 'specguard-abort') return { status: 'unavailable', error: '503 abort prop unavailable' };
          if (p === 'specguard-fence' && v?.aborted === true) {
            return { status: 'unavailable', error: '503 fence rollback unavailable' };
          }
          if (p === 'specguard-ecn' && String(v?.writeToken || '').startsWith('aborted:')) {
            return { status: 'unavailable', error: '503 embedding unavailable' };
          }
          return store.propertySet(k, p, v);
        },
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-abort:')) return { status: 'unavailable', error: '503 abort kvs unavailable' };
          return store.kvsSet(k, v, o);
        },
      }),
    );
    assert.ok(sign.error, 'sign-off must fail closed');
    assert.ok(delayedFencePayload);
    // Delayed Phase 3 PUT lands with NO deletions at all.
    store.properties.set('ECU-602:specguard-fence', delayedFencePayload);
    await assertAllBlocked('ECU-602', ctx, deps);
  }

  // Regression 3 (Delayed Phase 4 commit marker PUT landing AFTER abort):
  // Phase 3 verified + lock verified -> Phase 4 marker PUT returns 504 (not landed yet) -> abortWriteToken() runs
  // -> delayed Phase 4 marker PUT lands in KVS afterwards (abort records + embedding intact) -> BLOCKED on all 4 surfaces.
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-603' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let delayedMarkerKey = null;
    let delayedMarkerVal = null;
    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-commit:ECU-603:')) {
            delayedMarkerKey = k;
            delayedMarkerVal = structuredClone(v);
            return { status: 'unavailable', error: '504 Phase 4 marker timeout' };
          }
          return store.kvsSet(k, v, o);
        },
      }),
    );
    assert.match(sign.error, /commit marker|persist/i);
    assert.ok(delayedMarkerKey && delayedMarkerVal);
    // Delayed Phase 4 marker lands in KVS AFTER abortWriteToken() completed.
    store.kv.set(delayedMarkerKey, delayedMarkerVal);
    await assertAllBlocked('ECU-603', ctx, deps);
  }

  // Regression 4 (Ambiguous Phase 4 PUT that actually landed remotely then returned 504):
  // Readback sees marker present & exact match with clean abort state -> consistent SUCCESS/READY on all 4 surfaces.
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-604' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-commit:ECU-604:')) {
            await store.kvsSet(k, v, o);
            return { status: 'unavailable', error: '504 after Phase 4 write landed' };
          }
          return store.kvsSet(k, v, o);
        },
      }),
    );
    assert.equal(sign.error, undefined);
    assert.equal(sign.gate.releaseReady, true);
    assert.equal((await b2.releaseGateValidator({ issue: { key: 'ECU-604' } }, deps)).result, true);
    assert.equal((await b2.handleGetAssessment({ context: ctx }, deps)).gate.releaseReady, true);
    assert.equal((await b2.actionAnalyzeImpact({ issueKey: 'ECU-604' }, deps)).releaseReady, true);
    assert.equal((await b2.actionVerifyCompliance({ issueKey: 'ECU-604' }, deps)).releaseReady, true);
  }

  // Regression 5 (Legacy pre-marker record & KVS commit marker unavailable):
  // Missing or unavailable `ecn-commit:` marker MUST fail closed (BLOCKED) on all 4 surfaces
  // and reject sign-off/profile mutations until a clean rewrite under lock establishes a fresh 4-phase commit.
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-605' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
    const ready = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      deps,
    );
    assert.equal(ready.gate.releaseReady, true);

    // (a) Commit marker unavailable (KVS outage) -> BLOCKED on all 4 surfaces.
    const unavailableDeps = authorizedDeps(store, {
      kvsGet: async (k) =>
        k.startsWith('ecn-commit:') ? { status: 'unavailable', error: 'kvs outage' } : store.kvsGet(k),
    });
    await assertAllBlocked('ECU-605', ctx, unavailableDeps);

    // (b) Legacy pre-marker record (no `ecn-commit:` key in KVS, matching specguard-ecn + specguard-fence)
    //     -> BLOCKED on all 4 surfaces, mutations fail closed.
    const token = store.properties.get('ECU-605:specguard-ecn').writeToken;
    store.kv.delete(`ecn-commit:ECU-605:${token}`);
    await assertAllBlocked('ECU-605', ctx, deps);
    const profileBlocked = await b2.handleSetProfile({ payload: { profile: 'industrial' }, context: ctx }, deps);
    assert.ok(profileBlocked.error);

    // (c) Clean rewrite under lock (`handleApplyDemoChange`) recovers legacy record with a fresh Phase 4 marker.
    const recovered = await b2.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    assert.equal(recovered.error, undefined);
    const newToken = store.properties.get('ECU-605:specguard-ecn').writeToken;
    assert.equal(store.kv.get(`ecn-commit:ECU-605:${newToken}`)?.committed, true);
  }
});

// ---------------------------------------------------------------------------
// Round J regressions for GPT review3i (4 P1 + 4 P2)
// ---------------------------------------------------------------------------

async function assertAllFourBlockedUntrusted(b, issueKey, ctx, d) {
  const val = await b.releaseGateValidator({ issue: { key: issueKey } }, d);
  assert.equal(val.result, false, `validator must block ${issueKey}`);
  const panel = await b.handleGetAssessment({ context: ctx }, d);
  assert.equal(panel.gate.releaseReady, false, `panel must block ${issueKey}`);
  assert.equal(panel.gate.scoreTrusted, false, `panel score must be untrusted for ${issueKey}`);
  const impact = await b.actionAnalyzeImpact({ issueKey }, d);
  assert.equal(impact.releaseReady, false, `Rovo impact must block ${issueKey}`);
  assert.equal(impact.scoreAvailable, false, `Rovo impact score must be unavailable for ${issueKey}`);
  assert.equal(impact.riskScore, null, `Rovo impact riskScore must be null for ${issueKey}`);
  const verify = await b.actionVerifyCompliance({ issueKey }, d);
  assert.equal(verify.releaseReady, false, `Rovo verify must block ${issueKey}`);
  assert.equal(verify.scoreAvailable, false, `Rovo verify score must be unavailable for ${issueKey}`);
  assert.equal(verify.riskScore, null, `Rovo verify riskScore must be null for ${issueKey}`);
}

test('[Review3i P1-1a] delayed commit marker with 100% failed cleanup writes NEVER resurrects READY on any surface', async () => {
  const b1 = await import('../src/index.js?r3i-p1-1a=1');
  const b2 = await import('../src/index.js?r3i-p1-1a=2');
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-701' } } };
  await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

  let delayedMarkerKey = null;
  let delayedMarkerVal = null;
  const sign = await b1.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    authorizedDeps(store, {
      kvsSet: async (k, v, o) => {
        if (k.startsWith('ecn-commit:ECU-701:') && v?.committed === true) {
          delayedMarkerKey = k;
          delayedMarkerVal = structuredClone(v);
          return { status: 'unavailable', error: '504 marker timeout' };
        }
        // Fail EVERY cleanup KVS write (seal preemption, marker preemption, abort marker).
        if (
          k.startsWith('ecn-abort:') ||
          k.startsWith('ecn-commit:seal:') ||
          (k.startsWith('ecn-commit:ECU-701:') && v?.status === 'aborted')
        ) {
          return { status: 'unavailable', error: '503 KVS cleanup failed' };
        }
        return store.kvsSet(k, v, o);
      },
      kvsDelete: async (k) => {
        if (k.startsWith('ecn-commit:ECU-701:')) throw new Error('503 marker delete failed');
        return store.kvsDelete(k);
      },
      propertySet: async (k, p, v) => {
        // Fail EVERY cleanup Jira write (specguard-abort, fence rollback, primary invalidation).
        if (
          p === 'specguard-abort' ||
          (p === 'specguard-fence' && v?.aborted === true) ||
          (p === 'specguard-ecn' && String(v?.writeToken || '').startsWith('aborted:'))
        ) {
          return { status: 'unavailable', error: '503 Jira cleanup failed' };
        }
        return store.propertySet(k, p, v);
      },
    }),
  );

  assert.ok(sign.error);
  assert.ok(delayedMarkerKey && delayedMarkerVal);
  // An unconfirmed exclusion is pending. Simulate TTL expiry before delivering the marker.
  assert.equal(sign.pending, true);
  assert.equal(store.kv.delete(heldSlot(store, 'ecn-lock:ECU-701')), true);
  assert.equal(store.kv.has(heldSlot(store, 'ecn-lock:ECU-701')), false);
  store.kv.set(delayedMarkerKey, delayedMarkerVal);
  await assertAllFourBlockedUntrusted(b2, 'ECU-701', ctx, deps);
});

test('[Review3i P1-1b & 1c] final seal timeout: FAIL_IF_EXISTS preemption blocks late seal; 100% failed cleanup returns pending-reconciliation and holds lock', async () => {
  const b1 = await import('../src/index.js?r3i-p1-1bc=1');
  const b2 = await import('../src/index.js?r3i-p1-1bc=2');

  // (1b) Final seal times out, Jira + other KVS cleanups fail, ONLY atomic FAIL_IF_EXISTS seal preemption succeeds.
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-702' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let delayedSealKey = null;
    let delayedSealVal = null;
    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-commit:seal:ECU-702:') && v?.status === 'committed') {
            delayedSealKey = k;
            delayedSealVal = structuredClone(v);
            return { status: 'unavailable', error: '504 seal timeout' };
          }
          if (k.startsWith('ecn-abort:')) return { status: 'unavailable', error: '503 abort kv fail' };
          return store.kvsSet(k, v, o);
        },
        propertySet: async (k, p, v) => {
          if (
            p === 'specguard-abort' ||
            (p === 'specguard-fence' && v?.aborted === true) ||
            (p === 'specguard-ecn' && String(v?.writeToken || '').startsWith('aborted:'))
          ) {
            return { status: 'unavailable', error: '503 Jira cleanup fail' };
          }
          return store.propertySet(k, p, v);
        },
      }),
    );
    assert.ok(sign.error);
    assert.equal(sign.pending, undefined);
    // Delivering the delayed FAIL_IF_EXISTS seal write is atomically rejected by KVS!
    const lateRes = await store.kvsSet(delayedSealKey, delayedSealVal, { keyPolicy: 'FAIL_IF_EXISTS' });
    assert.notEqual(lateRes.status, 'ok');
    await assertAllFourBlockedUntrusted(b2, 'ECU-702', ctx, deps);
  }

  // (1c) Final seal times out AND 100% of ALL exclusion writes (including seal preemption) fail:
  // handler MUST return explicit pending-reconciliation (NOT claim rejected) and MUST keep lock active!
  {
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-703' } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let delayedSealKey = null;
    let delayedSealVal = null;
    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        kvsSet: async (k, v, o) => {
          if (k.startsWith('ecn-commit:seal:ECU-703:') && v?.status === 'committed') {
            delayedSealKey = k;
            delayedSealVal = structuredClone(v);
            return { status: 'unavailable', error: '504 seal timeout' };
          }
          if (
            k.startsWith('ecn-commit:seal:ECU-703:') ||
            k.startsWith('ecn-abort:') ||
            (k.startsWith('ecn-commit:ECU-703:') && v?.status === 'aborted')
          ) {
            return { status: 'unavailable', error: '503 KVS totally offline' };
          }
          return store.kvsSet(k, v, o);
        },
        propertySet: async (k, p, v) => {
          if (
            p === 'specguard-abort' ||
            (p === 'specguard-fence' && v?.aborted === true) ||
            (p === 'specguard-ecn' && String(v?.writeToken || '').startsWith('aborted:'))
          ) {
            return { status: 'unavailable', error: '503 Jira cleanup fail' };
          }
          return store.propertySet(k, p, v);
        },
      }),
    );
    assert.equal(sign.pending, true);
    assert.equal(sign.status, 'pending-reconciliation');
    assert.equal(store.kv.has(heldSlot(store, 'ecn-lock:ECU-703')), true);
    // Even if delayed seal lands while pending lock is held, all 4 surfaces remain BLOCKED + untrusted!
    store.kv.set(delayedSealKey, delayedSealVal);
    await assertAllFourBlockedUntrusted(b2, 'ECU-703', ctx, deps);
  }
});

test('[Review3i P1-2] lease loss (clock +61s or lock removal) during marker or final seal NEVER authorizes READY', async (t) => {
  const b1 = await import('../src/index.js?r3i-p1-2=1');
  const b2 = await import('../src/index.js?r3i-p1-2=2');

  for (const [idx, trigger] of [
    ['marker-clock-and-delete', 'ecn-commit:ECU-704:'],
    ['seal-clock-and-delete', 'ecn-commit:seal:ECU-705:'],
    ['seal-ownership-loss-only', 'ecn-commit:seal:ECU-706:'],
  ].entries()) {
    const issueKey = `ECU-${704 + idx}`;
    const store = memoryStorage();
    const deps = authorizedDeps(store);
    const ctx = { accountId: 'acct-1', extension: { issue: { key: issueKey } } };
    await b1.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await b1.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let clockOffset = 0;
    const origNow = Date.now;
    t.mock.method(Date, 'now', () => origNow() + clockOffset);

    const sign = await b1.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        kvsSet: async (k, v, o) => {
          const r = await store.kvsSet(k, v, o);
          if (k.startsWith(trigger[1]) && v?.committed === true) {
            if (trigger[0].includes('clock')) clockOffset = 61_000;
            store.kv.delete(heldSlot(store, `ecn-lock:${issueKey}`));
          }
          return r;
        },
      }),
    );
    clockOffset = 0;
    assert.equal(sign.conflict, true, `${trigger[0]} must fail with conflict`);
    assert.ok(sign.error, `${trigger[0]} must return error`);
    await assertAllFourBlockedUntrusted(b2, issueKey, ctx, deps);
  }
});

test('[Review3i P1-3] original legacy LDO record blocks release, withholds trusted score on all 4 surfaces, and blocks dispatch until upgraded', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store, {
    createIssue: async () => ({ key: 'ECU-999' }),
    linkIssues: async () => ({ linked: true }),
  });
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-707' } } };
  const ldoFp = backend.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_LDO_SECOND_SOURCE);
  store.properties.set('ECU-707:specguard-ecn', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
    profile: 'consumer',
    changeRevision: 1,
    changeFingerprint: ldoFp,
    manualSignoffs: [],
    confirmedManualIds: [],
  });

  await assertAllFourBlockedUntrusted(backend, 'ECU-707', ctx, deps);
  const dispatch = await backend.actionGenerateTasks({ issueKey: 'ECU-707' }, deps);
  assert.deepEqual(dispatch.created, []);
  assert.equal(dispatch.scoreAvailable, false);
  // Read left storage untouched
  assert.equal(store.kv.size, 0);
  assert.equal(store.properties.size, 1);

  // Authorized upgrade via fresh sign-off restores trusted score, READY gate, and dispatch
  const upgraded = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(upgraded.error, undefined);
  assert.equal(upgraded.gate.releaseReady, true);
  assert.equal(upgraded.gate.scoreTrusted, true);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-707' }, deps)).riskScore, 30);
});

test('[Review3i P1-4] failed revoke returns untrusted authoritative state, failed lock release never returns READY from mutation, and panel invalidates trust on error', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-708' } } };
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  const signed = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(signed.gate.releaseReady, true);

  // (a) Revoke fails primary PUT after pending fence lands -> error response carries authoritative BLOCKED+untrusted state
  const failedRevoke = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', revoke: true }, context: ctx },
    authorizedDeps(store, {
      propertySet: async (k, p, v) => {
        if (p === 'specguard-ecn' && !String(v?.writeToken || '').startsWith('aborted:')) {
          return { status: 'unavailable', error: '503 primary PUT failed' };
        }
        return store.propertySet(k, p, v);
      },
    }),
  );
  assert.ok(failedRevoke.error);
  assert.equal(failedRevoke.authoritative.gate.releaseReady, false);
  assert.equal(failedRevoke.authoritative.gate.scoreTrusted, false);
  await assertAllFourBlockedUntrusted(backend, 'ECU-708', ctx, deps);

  // (b) Lock release fails after signing -> mutation MUST NOT return READY (matches fresh BLOCKED reads!)
  const storeB = memoryStorage();
  const depsB = authorizedDeps(storeB);
  const ctxB = { accountId: 'acct-1', extension: { issue: { key: 'ECU-709' } } };
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctxB }, depsB);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctxB }, depsB);
  const stuckLockSign = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxB },
    authorizedDeps(storeB, {
      kvsSet: async (k, v, o) => {
        if (k.startsWith('released:ecn-lock:ECU-709:')) throw new Error('503 lock release failed');
        return storeB.kvsSet(k, v, o);
      },
    }),
  );
  assert.equal(stuckLockSign.error, undefined);
  assert.equal(stuckLockSign.gate.releaseReady, false);
  assert.equal(stuckLockSign.gate.scoreTrusted, false);
  assert.match(stuckLockSign.storageWarning, /lock could not be released/i);
  await assertAllFourBlockedUntrusted(backend, 'ECU-709', ctxB, depsB);

  // (c) Verify panel.jsx invalidates displayed trust and refreshes authoritative state on error
  const panelSrc = readFileSync(new URL('../src/frontend/panel.jsx', import.meta.url), 'utf8');
  assert.match(panelSrc, /function invalidateDisplayedTrust/);
  assert.match(panelSrc, /if \(result\?\.error\)[\s\S]*await load\(\)/);
  assert.match(panelSrc, /catch \(err\)[\s\S]*invalidateDisplayedTrust[\s\S]*await load\(\)/);
});

test('[Review3i P2-1] late rev 1 dispatch completion PUT cannot overwrite rev 2 reservation or duplicate rev 2 tasks', async (t) => {
  const store = memoryStorage();
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-710' } } };
  let seq = 0;
  const createIssue = t.mock.fn(async () => ({ key: `ECU-${800 + ++seq}` }));
  const linkIssues = t.mock.fn(async () => ({ linked: true }));
  const deps = authorizedDeps(store, { createIssue, linkIssues });

  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);

  // Hold rev 1's final downstream property PUTs and return timeout
  const delayedRev1Puts = [];
  const rev1Res = await backend.actionGenerateTasks(
    { issueKey: 'ECU-710' },
    authorizedDeps(store, {
      createIssue,
      linkIssues,
      propertySet: async (k, p, v) => {
        if (p.startsWith('specguard-downstream') && !v.pending) {
          delayedRev1Puts.push([k, p, structuredClone(v)]);
          return { status: 'unavailable', error: '504 rev 1 final PUT timeout' };
        }
        return store.propertySet(k, p, v);
      },
    }),
  );
  assert.ok(rev1Res.created.length > 0);
  assert.ok(delayedRev1Puts.length > 0);

  // Apply CAN rev 2 and dispatch 5 CAN tasks
  await backend.handleApplyDemoChange({ payload: { variant: 'can' }, context: ctx }, deps);
  const rev2First = await backend.actionGenerateTasks({ issueKey: 'ECU-710' }, deps);
  assert.equal(rev2First.created.length, 5);
  const callsAfterRev2 = createIssue.mock.callCount();

  // Deliver rev 1's delayed PUTs (both per-revision r1 AND legacy single-key overwrite!)
  for (const [k, p, v] of delayedRev1Puts) {
    store.properties.set(`${k}:${p}`, v);
  }
  store.properties.set('ECU-710:specguard-downstream', delayedRev1Puts[0][2]);

  // Retry rev 2 -> MUST NOT duplicate any tasks; reuses all 5 rev 2 tasks from specguard-downstream-r2!
  const rev2Retry = await backend.actionGenerateTasks({ issueKey: 'ECU-710' }, deps);
  assert.deepEqual(rev2Retry.created, []);
  assert.equal(rev2Retry.existing.length, 5);
  assert.equal(createIssue.mock.callCount(), callsAfterRev2);
});

test('[Review3i P2-2] dispatch checks full commit proof before creates, checks lock before linkIssues, and safe lock release skips delete past lease expiry', async (t) => {
  // (a) Removing ecn-commit:head during reservation blocks all creates and links
  {
    const store = memoryStorage();
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-711' } } };
    const createIssue = t.mock.fn(async () => ({ key: 'ECU-901' }));
    const linkIssues = t.mock.fn(async () => ({ linked: true }));
    const deps = authorizedDeps(store, { createIssue, linkIssues });
    await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);

    const res = await backend.actionGenerateTasks(
      { issueKey: 'ECU-711' },
      authorizedDeps(store, {
        createIssue,
        linkIssues,
        propertySet: async (k, p, v) => {
          const r = await store.propertySet(k, p, v);
          if (p === 'specguard-downstream-r1' && v.pending) {
            store.kv.delete('ecn-commit:head:ECU-711');
          }
          return r;
        },
      }),
    );
    assert.ok(res.error);
    assert.equal(createIssue.mock.callCount(), 0);
    assert.equal(linkIssues.mock.callCount(), 0);
  }

  // (b) Losing dispatch lock during 1st createIssue stops BEFORE linkIssues is called!
  {
    const store = memoryStorage();
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-712' } } };
    const linkIssues = t.mock.fn(async () => ({ linked: true }));
    const deps = authorizedDeps(store, { linkIssues });
    await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);

    let posts = 0;
    const res = await backend.actionGenerateTasks(
      { issueKey: 'ECU-712' },
      authorizedDeps(store, {
        createIssue: async () => {
          store.kv.set('dispatch:ECU-712:s1', { owner: 'successor-dispatcher' });
          return { key: `ECU-${910 + ++posts}` };
        },
        linkIssues,
      }),
    );
    assert.match(res.error, /lock lost/i);
    assert.equal(posts, 1);
    assert.equal(linkIssues.mock.callCount(), 0);
    assert.equal(store.kv.get('dispatch:ECU-712:s1')?.owner, 'successor-dispatcher');
  }

  // (c) Delayed lock release after lease expiry skips kvsDelete so successor's lock is never deleted
  {
    const store = memoryStorage();
    const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-713' } } };
    const deps = authorizedDeps(store);
    await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
    await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);

    let clockOffset = 0;
    const origNow = Date.now;
    t.mock.method(Date, 'now', () => origNow() + clockOffset);

    let lockDeleteAttempted = false;
    await backend.handleConfirmManualItem(
      { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
      authorizedDeps(store, {
        propertySet: async (k, p, v) => {
          const r = await store.propertySet(k, p, v);
          if (p === 'specguard-audit') {
            // Clock passes lease deadline before finally release runs -> must skip kvsDelete!
            clockOffset = 61_000;
            store.kv.set('ecn-lock:ECU-713:s4', { owner: 'successor-writer', expiresAt: origNow() + 120_000 });
          }
          return r;
        },
        kvsDelete: async (k) => {
          if (k.startsWith('ecn-lock:ECU-713')) lockDeleteAttempted = true;
          return store.kvsDelete(k);
        },
      }),
    );
    clockOffset = 0;
    assert.equal(lockDeleteAttempted, false);
    assert.equal(store.kv.get('ecn-lock:ECU-713:s4')?.owner, 'successor-writer');
  }
});

test('[Review3i P2-3] JSON key reordering in component attrs/newAttrs keeps READY; legacy non-canonical fingerprint migrates cleanly', async () => {
  const store = memoryStorage();
  const deps = authorizedDeps(store);
  const ctx = { accountId: 'acct-1', extension: { issue: { key: 'ECU-714' } } };
  await backend.handleApplyDemoChange({ payload: { variant: 'ldo' }, context: ctx }, deps);
  await backend.handleSetProfile({ payload: { profile: 'consumer' }, context: ctx }, deps);
  const ready = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctx },
    deps,
  );
  assert.equal(ready.gate.releaseReady, true);

  // Reverse key order of component attrs, bomLines, nets, and change newAttrs (simulating Jira JSON key reorder)
  const reverseKeys = (obj) =>
    obj && typeof obj === 'object' && !Array.isArray(obj)
      ? Object.fromEntries(Object.entries(obj).reverse().map(([k, v]) => [k, reverseKeys(v)]))
      : Array.isArray(obj)
        ? obj.map(reverseKeys)
        : obj;
  const stored = store.properties.get('ECU-714:specguard-ecn');
  store.properties.set('ECU-714:specguard-ecn', reverseKeys(stored));

  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-714' } }, deps)).result, true);
  assert.equal((await backend.handleGetAssessment({ context: ctx }, deps)).gate.releaseReady, true);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-714' }, deps)).riskScore, 30);
  assert.equal((await backend.actionVerifyCompliance({ issueKey: 'ECU-714' }, deps)).releaseReady, true);

  // Legacy record written with pre-canonicalization fingerprint is flagged needsUpgrade (NOT stranded) and upgrades cleanly!
  const storeL = memoryStorage();
  const depsL = authorizedDeps(storeL);
  const ctxL = { accountId: 'acct-1', extension: { issue: { key: 'ECU-715' } } };
  const legacyFp = backend.computeLegacyChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_LDO_SECOND_SOURCE);
  const canonicalFp = backend.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_LDO_SECOND_SOURCE);
  assert.notEqual(legacyFp, canonicalFp, 'legacy and canonical fingerprints should differ on DEMO_BOM');
  seedCommittedProperty(storeL, 'ECU-715', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE,
    profile: 'consumer',
    changeRevision: 1,
    changeFingerprint: legacyFp,
    stateVersion: 1,
    writeToken: 'legacy-fp-token',
    manualSignoffs: [],
    confirmedManualIds: [],
  });
  await assertAllFourBlockedUntrusted(backend, 'ECU-715', ctxL, depsL);
  const migrated = await backend.handleConfirmManualItem(
    { payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' }, context: ctxL },
    depsL,
  );
  assert.equal(migrated.error, undefined);
  assert.equal(migrated.ecn.changeFingerprint, canonicalFp);
  assert.equal(migrated.gate.releaseReady, true);
  assert.equal((await backend.releaseGateValidator({ issue: { key: 'ECU-715' } }, depsL)).result, true);
});

test('[Review3i P2-4] PRIVACY.md discloses 200-token abort cap, non-expiring KVS abort entries, and Forge diagnostic logging', () => {
  const privacy = readFileSync(new URL('../PRIVACY.md', import.meta.url), 'utf8');
  assert.match(privacy, /200 aborted write tokens/i);
  assert.match(privacy, /ecn-abort:/i);
  assert.match(privacy, /ecn-commit:intent:/i);
  assert.match(privacy, /ecn-commit:seal:/i);
  assert.match(privacy, /specguard-downstream-r/i);
  assert.match(privacy, /forge logs/i);
  assert.match(privacy, /requestedIssueKey/i);
  assert.match(privacy, /riskScore/i);
  assert.match(privacy, /third-party external telemetry/i);
});

// Round K. Exercise exported handlers against independent reads while writes are in flight.
const blockedReviewIssue = (deps) => assertAllFourBlockedUntrusted(backend, 'ECU-3', reviewContext, deps);

function assertPending(result) {
  assert.equal(result.pending, true);
  assert.equal(result.status, 'pending-reconciliation');
  assert.equal(result.authoritative.gate.releaseReady, false);
  assert.equal(result.authoritative.gate.blocked, true);
  assert.equal(result.authoritative.gate.gateStatus, 'BLOCKED');
  assert.equal(result.authoritative.gate.scoreTrusted, false);
  assert.deepEqual(result.authoritative.ecn.manualSignoffs, []);
}

async function assertNoPendingDispatch(deps) {
  let calls = 0;
  const dispatched = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, {
    ...deps,
    createIssue: async () => ({ key: 'ECU-' + ++calls }),
    linkIssues: async () => ({ linked: Boolean(++calls) }),
  });
  assert.deepEqual(dispatched.created, []);
  assert.equal(calls, 0);
}

const offline = { status: 'unavailable', error: 'simulated timeout' };
function failExclusions(store, sealWrite, allowList = false) {
  return {
    ...store,
    kvsSet: async (key, value, options) => {
      if (key.startsWith('ecn-commit:seal:') && value.status === 'committed') {
        return sealWrite(key, structuredClone(value), options);
      }
      if (key.startsWith('ecn-abort:') || value?.status === 'aborted') return offline;
      return store.kvsSet(key, value, options);
    },
    kvsDelete: async () => { throw Error('delete failed'); },
    propertySet: async (key, prop, value) => {
      if ((!allowList && prop === 'specguard-abort') || value.aborted ||
          value.writeToken?.startsWith('aborted:')) return offline;
      return store.propertySet(key, prop, value);
    },
  };
}

test('[Review3j P1-1] older delayed Jira abort list cannot undo the only exclusion and revive a sign-off', async () => {
  const d = await consumerLdo();
  let deliverList;
  const a = await signFcc({
    ...d,
    propertySet: async (k, p, v) => {
      if (p === 'specguard-ecn') return offline;
      if (p === 'specguard-abort') {
        deliverList = () => d.propertySet(k, p, v);
        return offline;
      }
      return d.propertySet(k, p, v);
    },
  });
  assert.ok(a.error);
  assert.equal((await applyPreset(d, 'ldo')).error, undefined);
  assert.equal((await backend.handleSetProfile({ context: reviewContext, payload: { profile: 'consumer' } }, d)).error, undefined);
  let deliverSeal;
  const b = await signFcc(failExclusions(d, (k, v, o) => {
    deliverSeal = () => d.kvsSet(k, v, o);
    return offline;
  }, true));
  assertPending(b);
  const token = d.properties.get('ECU-3:specguard-ecn').writeToken;
  assert.ok(d.properties.get('ECU-3:specguard-abort').tokens.includes(token));
  d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
  assert.equal((await deliverSeal()).status, 'ok');
  await blockedReviewIssue(d);
  await deliverList();
  assert.equal(d.properties.get('ECU-3:specguard-abort').tokens.includes(token), false);
  await blockedReviewIssue(d);
  await assertNoPendingDispatch(d);
});

test('[Review3j P1-2] seal landing at expiry or either side of TTL remains pending across readers and dispatch', async () => {
  for (const timing of ['at-expiry', 'before', 'after', 'preemption']) {
    const d = await consumerLdo();
    const now = Date.now;
    const expire = () => {
      Date.now = () => now() + 61000;
      d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
    };
    let deliver;
    try {
      const fault = failExclusions(d, async (k, v, o) => {
        deliver = () => d.kvsSet(k, v, o);
        if (timing !== 'at-expiry') return offline;
        expire();
        return deliver();
      });
      const set = fault.kvsSet;
      fault.kvsSet = async (k, v, o) => {
        if (timing === 'preemption' && k.startsWith('ecn-commit:seal:') && v.status === 'aborted') {
          await deliver();
          return d.kvsSet(k, v, o);
        }
        if (k.startsWith('ecn-commit:intent:')) assert.equal(o.ttl, undefined);
        return set(k, v, o);
      };
      assertPending(await signFcc(fault));
      if (timing === 'before') await deliver();
      await blockedReviewIssue(d);
      expire();
      if (timing === 'after') await deliver();
      await blockedReviewIssue(d);
      await assertNoPendingDispatch(d);
      assert.ok((await signFcc(d)).error);
      const reset = await applyPreset(d, 'can');
      assert.equal(reset.error, undefined);
      assert.deepEqual(reset.ecn.manualSignoffs, []);
      assert.equal(reset.gate.scoreTrusted, true);
    } finally {
      Date.now = now;
    }
  }
});

test('[Review3j P1-3] readers racing cleanup or final seal readback cannot authorize an expired writer', async () => {
  for (const phase of ['seal', 'readback']) {
    const d = await consumerLdo();
    const now = Date.now;
    let expired = false;
    let checked = false;
    const expire = () => {
      expired = true;
      Date.now = () => now() + 61000;
      d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
    };
    try {
      const result = await signFcc({
        ...d,
        kvsSet: async (k, v, o) => {
          if (expired && !checked && v.status === 'aborted') {
            await blockedReviewIssue(d);
            checked = true;
          }
          const saved = await d.kvsSet(k, v, o);
          if (phase === 'seal' && k.startsWith('ecn-commit:seal:') && v.status === 'committed') expire();
          return saved;
        },
        kvsGet: async (k) => {
          const res = await d.kvsGet(k);
          if (phase === 'readback' && k.startsWith('ecn-commit:seal:') && res.value?.stateVersion === 3) expire();
          return res;
        },
      });
      assert.equal(checked, true);
      assert.equal(result.conflict, true);
      await blockedReviewIssue(d);
    } finally {
      Date.now = now;
    }
  }
});

test('[Review3j P1-2/3] a timed-out intent removal cannot publish on late delivery or affect a successor', async () => {
  for (const successorFirst of [true, false]) {
    const d = await consumerLdo();
    let deliver;
    const result = await signFcc({
      ...d,
      kvsDelete: async (k) => {
        if (!k.startsWith('ecn-commit:intent:')) return d.kvsDelete(k);
        deliver = () => d.kvsDelete(k);
        throw Error('timeout');
      },
    });
    assertPending(result);
    d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
    await blockedReviewIssue(d);
    if (!successorFirst) {
      await deliver();
      await blockedReviewIssue(d);
      await assertNoPendingDispatch(d);
    }
    const reset = await applyPreset(d, 'ldo');
    assert.equal(reset.error, undefined);
    assert.deepEqual(reset.ecn.confirmedManualIds, []);
    if (successorFirst) await deliver();
    const current = await backend.handleGetAssessment({ context: reviewContext }, d);
    assert.equal(current.ecn.writeToken, reset.ecn.writeToken);
    assert.equal(current.gate.scoreTrusted, true);
    assert.equal(current.gate.releaseReady, false);
  }
});

test('[Review3j P2-1] neither lock schedules a plain DELETE that could land on the successor', async () => {
  for (const prefix of ['ecn-lock:', 'dispatch:']) {
    for (const conditional of [false, true]) {
      const d = await consumerLdo();
      const base = prefix + 'ECU-3';
      const key = base + (prefix === 'ecn-lock:' ? ':s3' : ':s1');
      const successor = { owner: 'next-owner', expiresAt: Date.now() + 60000 };
      let deletes = 0;
      let seq = 0;
      const deps = {
        ...d,
        ...(conditional && { kvsDeleteIfOwner: async () => { deletes++; return false; } }),
        kvsDelete: async (k) => {
          if (k.startsWith(base)) deletes++;
          return d.kvsDelete(k);
        },
        kvsSet: async (k, v, o) => {
          if (conditional && k.startsWith('released:' + base + ':')) d.kv.set(key, successor);
          return d.kvsSet(k, v, o);
        },
        createIssue: async () => ({ key: 'ECU-' + ++seq }),
        linkIssues: async () => ({ linked: true }),
      };
      if (prefix === 'ecn-lock:') {
        const saved = await signFcc(deps);
        assert.equal(saved.error, undefined);
        assert.equal(saved.gate.scoreTrusted, !conditional);
        if (conditional) await blockedReviewIssue(d);
      } else {
        assert.ok((await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps)).created.length);
      }
      assert.equal(deletes, 0);
      if (!conditional) {
        const lock = d.kv.get(key);
        assert.ok(lock.expiresAt > Date.now());
        assert.equal(d.kv.get('released:' + base + ':' + lock.owner), true);
        if (prefix === 'ecn-lock:') assert.equal(await canRelease(d), true);
        d.kv.set(key, successor);
      }
      assert.equal(d.kv.get(key), successor);
    }
  }
});

test('[Review3j P2-2] losing dispatch ownership during the last legacy read stops create and link', async () => {
  for (const beforeLink of [false, true]) {
    const d = await consumerLdo();
    let creates = 0;
    let links = 0;
    let lost = false;
    const result = await backend.actionGenerateTasks({ issueKey: 'ECU-3' }, {
      ...d,
      propertyGet: async (k, p) => {
        const r = await d.propertyGet(k, p);
        if (p === 'specguard-downstream' && r.value?.pending && creates === Number(beforeLink)) {
          lost = d.kv.delete(heldSlot(d, 'dispatch:ECU-3'));
        }
        return r;
      },
      createIssue: async () => ({ key: 'ECU-' + ++creates }),
      linkIssues: async () => ({ linked: Boolean(++links) }),
    });
    assert.equal(lost, true);
    assert.match(result.error, /lock lost/i);
    assert.equal(creates, Number(beforeLink));
    assert.equal(links, 0);
    assert.equal(d.properties.get('ECU-3:specguard-downstream-r1').pending, true);
  }
});

test('[Review3j P2-3] pre-seal reordered component keys migrate only with matching canonical proof', async () => {
  for (const tampered of [false, true]) {
    const d = authorizedDeps(memoryStorage());
    const bom = structuredClone(seedData.DEMO_BOM);
    const changes = seedData.DEMO_CHANGE_LDO_SECOND_SOURCE;
    const record = seedCommittedProperty(d, 'ECU-3', {
      bom, changes, profile: 'consumer', changeRevision: 1,
      changeFingerprint: backend.computeLegacyChangeFingerprint(bom, changes),
      manualSignoffs: [], confirmedManualIds: [],
    });
    const proof = d.properties.get('ECU-3:specguard-fence');
    delete proof.requiresSeal;
    delete proof.requiresPublication;
    d.kv.delete('ecn-commit:seal:ECU-3:' + record.writeToken);
    d.kv.delete('ecn-commit:publication:ECU-3:' + record.writeToken);
    for (const component of bom.components) {
      component.attrs = Object.fromEntries(Object.entries(component.attrs).reverse());
    }
    assert.notEqual(backend.computeLegacyChangeFingerprint(bom, changes), record.changeFingerprint);
    assert.equal(canonicalDigest(record), proof.stateDigest);
    if (tampered) bom.components[0].mpn += '-changed';
    await blockedReviewIssue(d);
    const result = await signFcc(d);
    if (tampered) {
      assert.ok(result.error);
      await blockedReviewIssue(d);
    } else {
      assert.equal(result.error, undefined);
      assert.equal(result.ecn.changeFingerprint, backend.computeChangeFingerprint(bom, changes));
      assert.equal(result.ecn.profile, 'consumer');
      assert.equal(await canRelease(d), true);
    }
  }
});

test('[Review3j P2-4] incomplete, nonfinite or unordered seals fail even with a matching receipt', async () => {
  const d = await consumerLdo();
  const signed = await signFcc(d);
  assert.equal(signed.gate.releaseReady, true);
  const key = 'ecn-commit:seal:ECU-3:' + signed.ecn.writeToken;
  const seal = d.kv.get(key);
  const receipt = d.kv.get('ecn-commit:publication:ECU-3:' + signed.ecn.writeToken);
  for (const fields of [
    { lockOwner: undefined }, { sealedAt: undefined }, { leaseDeadline: undefined },
    { sealedAt: NaN }, { leaseDeadline: Infinity }, { sealedAt: seal.leaseDeadline },
    { sealedAt: seal.leaseDeadline + 1 }, { lockOwner: 'someone-else' },
  ]) {
    d.kv.set(key, { ...seal, ...fields });
    receipt.sealDigest = canonicalDigest(d.kv.get(key));
    d.kv.get('ecn-commit:confirmation:ECU-3:' + signed.ecn.writeToken).receiptDigest = canonicalDigest(receipt);
    await blockedReviewIssue(d);
    assert.ok((await backend.loadEcn('ECU-3', d)).integrityErrors.some((e) => /commit seal/i.test(e)));
  }
});

test('[Review3j P2-5] pending seeds retain both created issue keys and direct the console to verify first', async () => {
  const d = authorizedDeps(memoryStorage());
  let seq = 0;
  const result = await backend.handleSeedDemoIssues({ payload: { projectKey: 'ECU' } }, {
    ...failExclusions(d, async () => offline),
    createIssue: async () => ({ key: 'ECU-' + ++seq }),
  });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.pending.map((row) => row.issueKey), ['ECU-1', 'ECU-2']);
  for (const item of result.pending) {
    assert.equal(item.pending, true);
    assert.equal(item.status, 'pending-reconciliation');
    assert.match(item.message, /verify/i);
    assert.doesNotMatch(item.message, /apply demo/i);
  }
  const source = readFileSync(new URL('../src/frontend/global.jsx', import.meta.url), 'utf8');
  assert.match(source, /pending.map/);
  assert.match(source, /verify ECN status first/i);
});

test('[Review3j P1-2] previous sealed records without the publication protocol require an authorized upgrade', async () => {
  const d = await consumerLdo();
  const signed = await signFcc(d);
  const token = signed.ecn.writeToken;
  delete d.properties.get('ECU-3:specguard-fence').requiresPublication;
  for (const k of ['ecn-commit:head:ECU-3', 'ecn-commit:ECU-3:' + token, 'ecn-commit:seal:ECU-3:' + token]) {
    delete d.kv.get(k).requiresPublication;
  }
  d.kv.delete('ecn-commit:publication:ECU-3:' + token);
  assert.equal((await backend.loadEcn('ECU-3', d)).needsUpgrade, true);
  await blockedReviewIssue(d);
  await assertNoPendingDispatch(d);
  const upgraded = await signFcc(d);
  assert.notEqual(upgraded.ecn.writeToken, token);
  assert.equal(upgraded.gate.releaseReady, true);
});

test('[Review3j P1-3] expired intent removal or receipt storage cannot publish even inside the last await', async () => {
  for (const stage of ['delete', 'receipt']) {
    const d = await consumerLdo();
    const now = Date.now;
    let checked = false;
    const expire = () => {
      Date.now = () => now() + 61000;
      d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
    };
    try {
      const result = await signFcc({
        ...d,
        kvsDelete: async (k) => {
          const outcome = await d.kvsDelete(k);
          if (stage === 'delete' && k.startsWith('ecn-commit:intent:')) {
            expire();
            await blockedReviewIssue(d);
            checked = true;
          }
          return outcome;
        },
        kvsSet: async (k, v, o) => {
          if (!k.startsWith('ecn-commit:publication:')) return d.kvsSet(k, v, o);
          assert.equal(stage, 'receipt');
          assert.equal(o.keyPolicy, 'FAIL_IF_EXISTS');
          expire();
          const outcome = await d.kvsSet(k, v, o);
          await blockedReviewIssue(d);
          checked = true;
          return outcome;
        },
      });
      assert.equal(checked, true);
      assertPending(result);
      await blockedReviewIssue(d);
      await assertNoPendingDispatch(d);
    } finally {
      Date.now = now;
    }
  }
});

test('[Review3j P1-2] ambiguous receipt inserts settle by exact readback or immutable exclusion', async () => {
  for (const timing of ['ack-lost', 'delayed', 'unreadable', 'late']) {
    const d = await consumerLdo();
    let deliver;
    let target;
    const now = Date.now;
    try {
      const result = await signFcc({
        ...d,
        kvsSet: async (k, v, o) => {
          if (!k.startsWith('ecn-commit:publication:')) return d.kvsSet(k, v, o);
          if (v.status === 'aborted') return timing === 'late' ? offline : d.kvsSet(k, v, o);
          target = k;
          deliver = () => d.kvsSet(k, v, o);
          if (timing === 'late') Date.now = () => now() + 10000;
          if (timing === 'ack-lost' || timing === 'unreadable') await deliver();
          return offline;
        },
        kvsGet: async (k) => timing === 'unreadable' && k === target ? offline : d.kvsGet(k),
      });
      if (timing === 'ack-lost') {
        assert.equal(result.gate.releaseReady, true);
      } else if (timing === 'unreadable') {
        assert.equal(result.status, 'verification-unavailable');
        assert.doesNotMatch(result.error, /rejected|not saved/i);
        assert.equal(result.authoritative.gate.scoreTrusted, false);
        Date.now = () => now() + 61_000;
        assert.equal(await canRelease(d), true);
      } else {
        assertPending(result);
        d.kv.delete(heldSlot(d, 'ecn-lock:ECU-3'));
        assert.equal((await deliver()).status === 'ok', timing === 'late');
        await blockedReviewIssue(d);
        await assertNoPendingDispatch(d);
      }
    } finally {
      Date.now = now;
    }
  }
});

test('[Review3j P1-2] live or unreadable intent vetoes even a valid publication receipt', async () => {
  const d = await consumerLdo();
  const signed = await signFcc(d);
  const key = 'ecn-commit:intent:ECU-3:' + signed.ecn.writeToken;
  const unreadable = { ...d, kvsGet: async (k) => k === key ? offline : d.kvsGet(k) };
  await blockedReviewIssue(unreadable);
  await assertNoPendingDispatch(unreadable);
  assert.ok((await applyPreset(unreadable, 'can')).error);
  d.kv.set(key, { owner: signed.ecn.writeToken });
  await blockedReviewIssue(d);
  await assertNoPendingDispatch(d);
});

test('[Review3j P2-5] a later seed exception preserves the already-created pending issue', async () => {
  const d = authorizedDeps(memoryStorage());
  let first = true;
  const result = await backend.handleSeedDemoIssues({}, {
    ...failExclusions(d, async () => offline),
    createIssue: async () => {
      if (!first) throw Error('second issue unavailable');
      first = false;
      return { key: 'ECU-1' };
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.pending[0].issueKey, 'ECU-1');
  assert.equal(result.pending[0].pending, true);
  assert.equal(result.failures.length, 1);
});

test('[Review3j P2-1] TTL cleanup lag uses server expiry for reads and never overwrites a lingering lock', async () => {
  const d = await consumerLdo();
  const key = 'ecn-lock:ECU-3';
  const saved = await signFcc(d);
  assert.equal(saved.gate.scoreTrusted, true);
  // A fixed-key lock left by an earlier build still blocks while live.
  const owner = 'previous-build';
  d.kv.set(key, { owner });
  const withExpiry = (expireTime) => ({
    ...d,
    kvsGet: async (k) => k === key ? { ...await d.kvsGet(k), expireTime } : d.kvsGet(k),
  });
  await blockedReviewIssue(withExpiry('invalid'));
  await blockedReviewIssue(withExpiry(new Date(Date.now() + 60000).toISOString()));
  const expired = withExpiry(new Date(Date.now() - 1000).toISOString());
  assert.equal(await canRelease(expired), true);
  const applied = await applyPreset(expired, 'can');
  assert.equal(applied.error, undefined);
  assert.equal(applied.gate.releaseReady, false);
  assert.equal(d.kv.get(key).owner, owner);
  d.kv.delete(key);
  d.kv.set('dispatch:ECU-3', { owner: 'expired-dispatch' });
  const recovered = await applyPreset({
    ...d,
    kvsGet: async (k) => k === 'dispatch:ECU-3'
      ? { ...await d.kvsGet(k), expireTime: new Date(Date.now() - 1000).toISOString() }
      : d.kvsGet(k),
  }, 'can');
  assert.equal(recovered.error, undefined);
  assert.equal(d.kv.get('dispatch:ECU-3').owner, 'expired-dispatch');
});

test('[Round L] production storage supports the entire demo, revoke, dispatch and edit without advancing time', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let seq = 1;
  const d = authorizedDeps(memoryStorage(), {
    createIssue: async () => ({ key: 'ECU-' + ++seq }),
    linkIssues: async () => ({ linked: true }),
  });
  assert.equal('kvsDeleteIfOwner' in d, false);
  const seed = await backend.handleSeedDemoIssues({}, d);
  assert.deepEqual(seed.created, ['ECU-2', 'ECU-3']);
  assert.equal(seed.warnings, undefined);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-2' }, d)).riskScore, 100);
  assert.equal((await backend.actionAnalyzeImpact({ issueKey: 'ECU-3' }, d)).riskScore, 30);
  const profile = await backend.handleSetProfile({ context: reviewContext, payload: { profile: 'consumer' } }, d);
  assert.equal(profile.error, undefined);
  assert.equal(profile.gate.scoreTrusted, true);
  assert.equal(profile.gate.releaseReady, false);
  const signed = await signFcc(d);
  assert.equal(signed.storageWarning, null);
  assert.equal(signed.gate.releaseReady, true);
  assert.equal(await canRelease(d), true);
  const panel = await backend.handleGetAssessment({ context: reviewContext }, d);
  assert.equal(panel.gate.releaseReady, true);
  assert.equal(panel.gate.scoreTrusted, true);
  for (const action of [backend.actionAnalyzeImpact, backend.actionVerifyCompliance]) {
    const result = await action({ issueKey: 'ECU-3' }, d);
    assert.equal(result.releaseReady, true);
    assert.equal(result.scoreAvailable, true);
    assert.equal(result.riskScore, 30);
  }
  const revoked = await signFcc(d, true);
  assert.equal(revoked.error, undefined);
  assert.equal(revoked.gate.releaseReady, false);
  assert.equal(await canRelease(d), false);
  assert.equal((await signFcc(d)).gate.releaseReady, true);
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, d);
  const first = await generate();
  assert.ok(first.created.length > 0);
  assert.equal((await generate()).existing.length, first.created.length);
  const edited = await applyPreset(d, 'can');
  assert.equal(edited.error, undefined);
  assert.equal(edited.gate.releaseReady, false);
  assert.equal(edited.ecn.changeRevision, 2);
});

test('[Round L] ownership loss during receipt or confirmation storage cannot publish or mirror the sign-off', async () => {
  for (const stage of ['publication', 'confirmation']) {
    for (const replace of [false, true]) await loseLock(stage, replace);
  }

  async function loseLock(stage, replace) {
    const d = await consumerLdo();
    const before = d.kv.get('ecn:ECU-3');
    const audit = d.properties.get('ECU-3:specguard-audit');
    let slot;
    let checked = false;
    const result = await signFcc({
      ...d,
      kvsSet: async (k, v, o) => {
        if (k.startsWith('ecn-lock:')) slot = k;
        const outcome = await d.kvsSet(k, v, o);
        if (k.startsWith('ecn-commit:' + stage + ':') && !v.status) {
          if (replace) d.kv.set(slot, { owner: 'successor' });
          else d.kv.delete(slot);
          await blockedReviewIssue(d);
          checked = true;
        }
        return outcome;
      },
    });
    assert.equal(checked, true);
    assert.ok(result.error);
    assert.equal(result.conflict, true);
    assert.equal(result.authoritative.gate.scoreTrusted, false);
    assert.equal(d.kv.get('ecn:ECU-3'), before);
    assert.equal(d.properties.get('ECU-3:specguard-audit'), audit);
    if (replace) {
      assert.equal(d.kv.get(slot).owner, 'successor');
      d.kv.delete(slot);
    }
    await blockedReviewIssue(d);
    await assertNoPendingDispatch(d);
  }
});

test('[Round L] delayed release cannot retire an active successor after either lease expires', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  for (const dispatch of [false, true]) {
    const d = await consumerLdo();
    const base = dispatch ? 'dispatch:ECU-3' : 'ecn-lock:ECU-3';
    let seq = 0;
    d.createIssue = async () => ({ key: 'ECU-' + ++seq });
    d.linkIssues = async () => ({ linked: true });
    const generate = (deps) => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
    let deliver;
    const delayed = {
      ...d,
      kvsSet: async (k, v, o) => {
        if (!k.startsWith('released:' + base + ':')) return d.kvsSet(k, v, o);
        assert.deepEqual(o, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 10, unit: 'MINUTES' } });
        deliver = () => d.kvsSet(k, v, o);
        return offline;
      },
    };
    if (dispatch) {
      const result = await generate(delayed);
      assert.ok(result.created.length);
      assert.match(result.storageWarning, /dispatch lock release/i);
    } else {
      assert.equal((await signFcc(delayed)).gate.scoreTrusted, false);
    }
    const prior = heldSlot(d, base);
    const old = d.kv.get(prior);
    assert.ok(old.expiresAt > clock);
    assert.equal((await applyPreset(d, 'can')).conflict, true);
    clock = old.expiresAt + 1;
    if (!dispatch) assert.equal(await canRelease(d), true);
    let checked = false;
    const successor = {
      ...d,
      kvsSet: async (k, v, o) => {
        const result = await d.kvsSet(k, v, o);
        if (k.startsWith(base + ':s')) {
          assert.deepEqual(o, { keyPolicy: 'FAIL_IF_EXISTS' });
          assert.notEqual(k, prior);
          assert.equal(d.kv.get(prior), old);
          assert.equal((await deliver()).status, 'ok');
          assert.equal(d.expiresAt.get('released:' + base + ':' + old.owner), clock + 600_000);
          assert.equal((await deliver()).status, 'unavailable');
          assert.equal(d.kv.get(k), v);
          assert.equal(d.kv.has('released:' + base + ':' + v.owner), false);
          if (!dispatch) await blockedReviewIssue(d);
          assert.equal((await applyPreset(d, 'can')).conflict, true);
          const competing = await generate(d);
          assert.deepEqual(competing.created, []);
          if (dispatch) assert.match(competing.error, /reserve task creation/i);
          else assert.equal(competing.scoreAvailable, false);
          checked = true;
        }
        return result;
      },
    };
    if (dispatch) assert.ok((await generate(successor)).existing.length);
    else assert.equal((await signFcc(successor, true)).gate.releaseReady, false);
    assert.equal(checked, true);
    assert.equal((await applyPreset(d, 'can')).error, undefined);
  }
});

test('[Round L] a successor appearing during release lookup or commit verification blocks the reader', async () => {
  for (const phase of ['release', 'commit']) {
    const d = await consumerLdo();
    const signed = await signFcc(d);
    const token = signed.ecn.writeToken;
    const target = phase === 'release' ? 'released:ecn-lock:ECU-3:' + token : 'ecn-abort:ECU-3:' + token;
    let inserted = false;
    const verdict = await canRelease({
      ...d,
      kvsGet: async (key) => {
        const result = await d.kvsGet(key);
        if (key === target && !inserted) {
          d.kv.set('ecn-lock:ECU-3:s4', { owner: 'next', expiresAt: Date.now() + 60000 });
          inserted = true;
        }
        return result;
      },
    });
    assert.equal(inserted, true);
    assert.equal(verdict, false);
    await blockedReviewIssue(d);
  }
});

test('[Round L] confirmation is insert-only, bound to the receipt and invalid after lease expiry', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  for (const timing of ['lost-ack', 'late', 'missing', 'unreadable']) {
    const d = await consumerLdo();
    const mirror = d.kv.get('ecn:ECU-3');
    let deliver;
    let key;
    const saved = await signFcc({
      ...d,
      kvsSet: async (k, v, o) => {
        if (!k.startsWith('ecn-commit:confirmation:')) return d.kvsSet(k, v, o);
        assert.deepEqual(o, { keyPolicy: 'FAIL_IF_EXISTS' });
        key = k;
        deliver = () => d.kvsSet(k, v, o);
        if (timing === 'lost-ack' || timing === 'unreadable') await deliver();
        return offline;
      },
      kvsGet: async (k) => timing === 'unreadable' && k === key ? offline : d.kvsGet(k),
    });
    assert.ok(key);
    if (timing === 'lost-ack') {
      assert.equal(saved.gate.releaseReady, true);
      assert.equal((await deliver()).status, 'unavailable');
      d.kv.get(key).receiptDigest = 'wrong';
      await blockedReviewIssue(d);
      continue;
    }
    assert.equal(saved.status, 'verification-unavailable');
    assert.equal(saved.authoritative.gate.scoreTrusted, false);
    assert.equal(d.kv.get('ecn:ECU-3'), mirror);
    clock += 61_000;
    if (timing === 'unreadable') {
      assert.equal(await canRelease(d), true);
      continue;
    }
    if (timing === 'late') assert.equal((await deliver()).status, 'ok');
    await blockedReviewIssue(d);
    await assertNoPendingDispatch(d);
    assert.equal((await applyPreset(d, 'can')).error, undefined);
  }
});

test('[Round L] concurrent instances racing for one free slot produce one owner and one conflict', async () => {
  const peer = await import('../src/index.js?round-l-peer');
  const d = await consumerLdo();
  const attempts = [];
  const barrier = Promise.withResolvers();
  const deps = {
    ...d,
    kvsSet: async (k, v, o) => {
      if (k.startsWith('ecn-lock:ECU-3:s')) {
        attempts.push([k, v.owner, o.keyPolicy]);
        if (attempts.length === 2) barrier.resolve();
        await barrier.promise;
      }
      return d.kvsSet(k, v, o);
    },
  };
  const results = await Promise.all([backend, peer].map((b) => b.handleConfirmManualItem({
    context: reviewContext, payload: { ruleId: 'fcc-ce', approverRole: 'emc-regulatory' },
  }, deps)));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0][0], attempts[1][0]);
  assert.notEqual(attempts[0][1], attempts[1][1]);
  assert.ok(attempts.every(([, , policy]) => policy === 'FAIL_IF_EXISTS'));
  assert.equal(results.filter((r) => r.conflict).length, 1);
  const winner = results.find((r) => !r.error);
  assert.equal(winner.gate.releaseReady, true);
  assert.equal(d.kv.get(attempts[0][0]).owner, winner.ecn.writeToken);
  assert.equal(await canRelease(d), true);
  assert.equal((await signFcc(d, true)).gate.releaseReady, false);
});

test('[Round L] panel keeps a successful save warning and clears it on the next clean save', async () => {
  // Run the actual load/action handlers with in-memory hooks and a warning-free assessment.
  const src = readFileSync(new URL('../src/frontend/panel.jsx', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('function App() {'), src.indexOf('  if (loadError)'));
  const App = new Function('useState', 'useEffect', 'invoke',
    body + 'return { act, load }; } return App();');
  const states = [];
  const useState = (initial) => {
    const i = states.push(initial) - 1;
    return [initial, (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
  };
  const fresh = { gate: { releaseReady: true } };
  const { act, load } = App(useState, () => {}, async () => fresh);
  await load();
  await act(async () => ({ ...fresh, storageWarning: 'Saved with audit warning' }));
  assert.equal(states[0].storageWarning, 'Saved with audit warning');
  assert.equal(states[0].gate.releaseReady, true);
  await act(async () => fresh);
  assert.equal(states[0].storageWarning, null);
});

test('[Round L] original reordered attributes migrate only for verified preset content and fingerprint', async () => {
  for (const mode of ['sign', 'apply', 'changed', 'wrong-hash']) {
    const d = authorizedDeps(memoryStorage());
    const bom = structuredClone(seedData.DEMO_BOM);
    const changes = seedData.DEMO_CHANGE_LDO_SECOND_SOURCE;
    const changeFingerprint = backend.computeLegacyChangeFingerprint(bom, changes);
    for (const c of bom.components) c.attrs = Object.fromEntries(Object.entries(c.attrs).reverse());
    assert.notEqual(backend.computeLegacyChangeFingerprint(bom, changes), changeFingerprint);
    if (mode === 'changed') bom.components[0].mpn += '-modified';
    d.properties.set('ECU-3:specguard-ecn', {
      bom, changes, profile: 'consumer', changeRevision: 4, manualSignoffs: [], confirmedManualIds: [],
      changeFingerprint: mode === 'wrong-hash' ? 'sha256:0000000000000000' : changeFingerprint,
    });
    await blockedReviewIssue(d);
    await assertNoPendingDispatch(d);
    if (mode === 'changed' || mode === 'wrong-hash') {
      assert.ok((await signFcc(d)).error);
      assert.ok((await applyPreset(d, 'ldo')).error);
      await blockedReviewIssue(d);
      continue;
    }
    const upgraded = mode === 'sign' ? await signFcc(d) : await applyPreset(d, 'ldo');
    assert.equal(upgraded.error, undefined);
    assert.equal(upgraded.ecn.changeFingerprint, backend.computeChangeFingerprint(bom, changes));
    assert.equal(upgraded.ecn.profile, 'consumer');
    assert.equal(upgraded.ecn.changeRevision, mode === 'sign' ? 4 : 5);
    assert.equal(upgraded.ecn.manualSignoffs.length, mode === 'sign' ? 1 : 0);
    assert.equal(await canRelease(d), mode === 'sign');
  }
});

function reorderedEmptyOriginal() {
  const bom = structuredClone(seedData.DEMO_BOM);
  const changeFingerprint = backend.computeLegacyChangeFingerprint(bom, []);
  for (const c of bom.components) c.attrs = Object.fromEntries(Object.entries(c.attrs).reverse());
  assert.notEqual(backend.computeLegacyChangeFingerprint(bom, []), changeFingerprint);
  return {
    bom, changes: [], profile: 'consumer', changeRevision: 0, changeFingerprint,
    manualSignoffs: [], confirmedManualIds: [],
  };
}

test('[Round M P2-1] an authorized preset upgrades a reordered profile-only original without trusting reads', async () => {
  const d = authorizedDeps(memoryStorage());
  const original = reorderedEmptyOriginal();
  d.properties.set('ECU-3:specguard-ecn', structuredClone(original));
  const loaded = await backend.loadEcn('ECU-3', d);
  assert.deepEqual(loaded.integrityErrors, []);
  assert.equal(loaded.needsUpgrade, true);
  assert.equal(loaded.legacyFingerprint, true);
  await blockedReviewIssue(d);
  await assertNoPendingDispatch(d);
  const denied = await applyPreset({ ...d, verifyPermissions: async () => ({ ok: false }) }, 'ldo');
  assert.match(denied.error, /EDIT_ISSUES/);
  assert.deepEqual(d.properties.get('ECU-3:specguard-ecn'), original);
  assert.equal(d.kv.size, 0);
  const upgraded = await applyPreset(d, 'ldo', {
    expectedChangeRevision: 0, expectedStateVersion: 0, expectedChangeFingerprint: original.changeFingerprint,
  });
  assert.equal(upgraded.error, undefined);
  assert.equal(upgraded.ecn.profile, 'consumer');
  assert.equal(upgraded.ecn.changeRevision, 1);
  assert.equal(upgraded.ecn.stateVersion, 1);
  assert.equal(upgraded.ecn.changeFingerprint,
    backend.computeChangeFingerprint(seedData.DEMO_BOM, seedData.DEMO_CHANGE_LDO_SECOND_SOURCE));
  assert.equal(upgraded.gate.scoreTrusted, true);
  assert.equal(upgraded.gate.releaseReady, false);
  assert.equal((await signFcc(d)).gate.releaseReady, true);
});

test('[Round M P2-1] a changed BOM, wrong fingerprint or nonzero revision cannot use the empty preset', async () => {
  for (const mode of ['bom', 'name', 'fingerprint', 'revision']) {
    const d = authorizedDeps(memoryStorage());
    const original = reorderedEmptyOriginal();
    if (mode === 'bom') original.bom.components[0].mpn += '-modified';
    // The engineering fingerprint omits names. The full preset comparison must cover them.
    if (mode === 'name') original.bom.components[0].name += '-modified';
    if (mode === 'fingerprint') original.changeFingerprint = 'sha256:0000000000000000';
    if (mode === 'revision') original.changeRevision = 1;
    d.properties.set('ECU-3:specguard-ecn', structuredClone(original));
    const loaded = await backend.loadEcn('ECU-3', d);
    assert.equal(loaded.legacyFingerprint, false, mode);
    assert.match(loaded.integrityErrors.join(' '), /changeFingerprint/, mode);
    assert.ok((await applyPreset(d, 'ldo')).error, mode);
    await blockedReviewIssue(d);
    assert.deepEqual(d.properties.get('ECU-3:specguard-ecn'), original);
    assert.equal(d.kv.size, 0);
  }
});

test('[Round M P2-2] immediate or lagged release-marker expiry never retires a live edit or dispatch', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  for (const lag of [0, 48 * 3_600_000]) {
    for (const dispatch of [false, true]) {
      const d = await consumerLdo(memoryStorage(lag));
      let seq = 0;
      d.createIssue = async () => ({ key: 'ECU-' + ++seq });
      d.linkIssues = async () => ({ linked: true });
      const generate = (deps) => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, deps);
      assert.equal((await signFcc(d)).gate.releaseReady, true);
      if (dispatch) assert.ok((await generate(d)).created.length);
      const base = dispatch ? 'dispatch:ECU-3' : 'ecn-lock:ECU-3';
      const slot = base + (dispatch ? ':s1' : ':s3');
      const old = d.kv.get(slot);
      const marker = 'released:' + base + ':' + old.owner;
      const expiry = d.expiresAt.get(marker);
      assert.equal(expiry, clock + 600_000);
      assert.ok(expiry > old.expiresAt + 10_000);
      assert.ok([...d.expiresAt.keys()].every((k) => k.startsWith('released:')));

      clock = expiry + lag - 1;
      assert.equal((await d.kvsGet(marker)).status, 'found');
      assert.equal(await canRelease(d), true);
      // Leave a successor active across physical removal of the old marker.
      const held = {
        ...d, kvsSet: async (k, v, o) => k.startsWith('released:' + base + ':') ? offline : d.kvsSet(k, v, o),
      };
      if (dispatch) assert.ok((await generate(held)).existing.length);
      else assert.equal((await signFcc(held, true)).gate.scoreTrusted, false);
      const next = d.kv.get(heldSlot(d, base));
      assert.notEqual(next.owner, old.owner);
      clock++;
      assert.equal((await d.kvsGet(marker)).status, 'missing');
      assert.equal((await d.kvsGet(slot)).value, old);
      assert.ok(next.expiresAt > clock);
      const assertActive = async () => {
        if (!dispatch) await blockedReviewIssue(d);
        assert.equal((await applyPreset(d, 'can')).conflict, true);
        const competing = await generate(d);
        assert.deepEqual(competing.created, []);
        if (dispatch) assert.match(competing.error, /reserve task creation/i);
      };
      await assertActive();
      // A duplicate of the original release can now land again, but only for the old UUID.
      const replay = await d.kvsSet(marker, true, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 10, unit: 'MINUTES' } });
      assert.equal(replay.status, 'ok');
      assert.equal(d.kv.has('released:' + base + ':' + next.owner), false);
      await assertActive();
      clock = next.expiresAt;
      assert.equal((await applyPreset(d, 'can')).error, undefined);
    }
  }
});

function proofKeys(token) {
  return ['', 'seal:', 'publication:', 'confirmation:'].map((part) => 'ecn-commit:' + part + 'ECU-3:' + token);
}

test('[Round M P2-2] a reader spanning revocation fails closed while fresh readers use only the new proofs', async () => {
  const d = await consumerLdo();
  const signed = await signFcc(d);
  const old = proofKeys(signed.ecn.writeToken);
  assert.ok(old.every((k) => d.kv.has(k)));
  // The reader has the old primary, fence and head. Finish a revoke before its proof GETs.
  let revoke;
  const stale = await backend.handleGetAssessment({ context: reviewContext }, {
    ...d,
    kvsGet: async (k) => {
      if (old.includes(k)) {
        revoke ??= signFcc(d, true);
        await revoke;
      }
      return d.kvsGet(k);
    },
  });
  const current = await revoke;
  assert.equal(current.error, undefined);
  assert.ok(old.every((k) => !d.kv.has(k)));
  assert.ok(proofKeys(current.ecn.writeToken).every((k) => d.kv.has(k)));
  assert.equal(stale.gate.scoreTrusted, false);
  assert.equal(stale.gate.releaseReady, false);
  assert.deepEqual(stale.ecn.confirmedManualIds, []);
  const reads = [];
  const fresh = await backend.handleGetAssessment({ context: reviewContext }, {
    ...d, kvsGet: async (k) => { reads.push(k); return d.kvsGet(k); },
  });
  assert.equal(reads.some((k) => old.includes(k)), false);
  assert.equal(fresh.gate.scoreTrusted, true);
  assert.equal(fresh.gate.releaseReady, false);
  assert.equal((await signFcc(d)).gate.releaseReady, true);
});

test('[Round M P2-2] failed or delayed cleanup cannot change a save or delete successor proofs', async () => {
  const d = await consumerLdo();
  const old = proofKeys(d.properties.get('ECU-3:specguard-ecn').writeToken);
  const attempts = [];
  const signed = await signFcc({
    ...d,
    kvsDelete: (k) => {
      if (k.startsWith('ecn-commit:intent:')) return d.kvsDelete(k);
      attempts.push(k);
      if (k === old[0]) throw Error('failed before sending');
      if (k === old[1]) return Promise.reject(Error('lost response'));
      return Promise.resolve(offline);
    },
  });
  assert.deepEqual(attempts.sort(), old.sort());
  assert.equal(signed.error, undefined);
  assert.equal(signed.storageWarning, null);
  assert.equal(signed.gate.releaseReady, true);
  assert.equal(await canRelease(d), true);
  const revoked = await signFcc(d, true);
  assert.equal(revoked.error, undefined);
  for (const k of attempts) await d.kvsDelete(k);
  assert.ok(proofKeys(revoked.ecn.writeToken).every((k) => d.kv.has(k)));
  assert.equal(await canRelease(d), false);
  assert.equal((await backend.handleGetAssessment({ context: reviewContext }, d)).gate.scoreTrusted, true);
});

test('[Round M P2-2] pending writes and recovery never prune the last good proofs or unresolved intent', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const d = await consumerLdo();
  const old = proofKeys(d.properties.get('ECU-3:specguard-ecn').writeToken);
  const pending = await signFcc({ ...d, kvsDelete: async () => false });
  assertPending(pending);
  const token = d.properties.get('ECU-3:specguard-ecn').writeToken;
  const keep = [...old, 'ecn-commit:intent:ECU-3:' + token, ...proofKeys(token).slice(0, 2)];
  assert.ok(keep.every((k) => d.kv.has(k)));
  clock += 61_000;
  await blockedReviewIssue(d);
  const recovered = await applyPreset(d, 'ldo');
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.gate.releaseReady, false);
  assert.ok(keep.every((k) => d.kv.has(k)));
});

test('[Round M P2-2] a crash during cleanup leaves the revoke intact and a partial old proof cannot replay', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const d = await consumerLdo();
  const signed = await signFcc(d);
  const old = proofKeys(signed.ecn.writeToken);
  assert.equal(await canRelease(d), true);
  const ready = structuredClone(d.properties);
  const head = 'ecn-commit:head:ECU-3';
  const oldHead = d.kv.get(head);
  const crash = authorizedDeps(memoryStorage());
  await signFcc({
    ...d,
    kvsDelete: async (k) => {
      if (old.includes(k) && !crash.kv.size) {
        // Fork persistent storage at the first cleanup request, before lock release.
        for (const name of ['kv', 'properties', 'createdAt', 'expiresAt']) {
          for (const [key, value] of structuredClone(d[name])) crash[name].set(key, value);
        }
      }
      return d.kvsDelete(k);
    },
  }, true);
  assert.ok(old.every((k) => crash.kv.has(k)));
  const interrupted = (missing) => ({
    ...crash, kvsGet: async (k) => missing.includes(k) ? { status: 'missing' } : crash.kvsGet(k),
  });
  const oneDeleted = interrupted([old[0]]);
  await blockedReviewIssue(oneDeleted);
  clock += 61_000;
  const after = await backend.handleGetAssessment({ context: reviewContext }, oneDeleted);
  assert.equal(after.gate.scoreTrusted, true);
  assert.equal(after.gate.releaseReady, false);
  assert.deepEqual(after.ecn.confirmedManualIds, []);
  // Even replaying both Jira records and the old head needs every positive proof.
  for (const p of ['ECU-3:specguard-ecn', 'ECU-3:specguard-fence']) crash.properties.set(p, ready.get(p));
  crash.kv.set(head, oldHead);
  for (let mask = 1; mask < 2 ** old.length; mask++) {
    const partial = interrupted(old.filter((_, i) => mask & (1 << i)));
    await blockedReviewIssue(partial);
    await assertNoPendingDispatch(partial);
  }
});

test('[Round M P2-2] lost ownership or incomplete final readback skips cleanup without authorizing a write', async () => {
  for (const fault of ['successor', 'primary', 'confirmation', 'read-error']) {
    const d = await consumerLdo();
    const old = proofKeys(d.properties.get('ECU-3:specguard-ecn').writeToken);
    let failRead = false;
    const signed = await signFcc({
      ...d,
      kvsSet: async (k, v, o) => {
        if (k === 'audit:ECU-3') {
          const current = d.properties.get('ECU-3:specguard-ecn');
          if (fault === 'successor') d.kv.set('ecn-lock:ECU-3:s4', { owner: 'next', expiresAt: Date.now() + 60_000 });
          if (fault === 'primary') d.properties.set('ECU-3:specguard-ecn', { ...current, profile: 'medical' });
          if (fault === 'confirmation') d.kv.delete('ecn-commit:confirmation:ECU-3:' + current.writeToken);
          if (fault === 'read-error') failRead = true;
        }
        return d.kvsSet(k, v, o);
      },
      propertyGet: async (k, p) => {
        if (failRead && p === 'specguard-ecn') {
          failRead = false;
          throw Error('cleanup read unavailable');
        }
        return d.propertyGet(k, p);
      },
    });
    assert.equal(signed.error, undefined, fault);
    assert.ok(old.every((k) => d.kv.has(k)), fault);
    if (fault === 'read-error') assert.equal(signed.gate.releaseReady, true);
    else await blockedReviewIssue(d);
  }
});

test('[Round M P2-2] stalled cleanup reads and deletes cannot hold the edit lease until expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stall of ['read', 'delete']) {
    const d = await consumerLdo();
    const old = proofKeys(d.properties.get('ECU-3:specguard-ecn').writeToken);
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let audited = false;
    const save = signFcc({
      ...d,
      kvsSet: async (k, v, o) => {
        if (k === 'audit:ECU-3') audited = true;
        return d.kvsSet(k, v, o);
      },
      propertyGet: async (k, p) => {
        if (audited && stall === 'read' && p === 'specguard-ecn') {
          audited = false;
          started.resolve();
          await resume.promise;
        }
        return d.propertyGet(k, p);
      },
      kvsDelete: async (k) => {
        if (stall === 'delete' && old.includes(k)) {
          started.resolve();
          await resume.promise;
        }
        return d.kvsDelete(k);
      },
    });
    await started.promise;
    await blockedReviewIssue(d);
    t.mock.timers.tick(1000);
    assert.equal((await save).gate.releaseReady, true);
    assert.equal((await signFcc(d, true)).gate.releaseReady, false);
    resume.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(old.every((k) => d.kv.has(k) === (stall === 'read')));
    assert.equal(await canRelease(d), false);
  }
});

test('[Round M P2-2] a verified replacement preserves abort exclusions and pre-confirmation evidence', async () => {
  const d = await consumerLdo();
  const failed = await signFcc({
    ...d,
    kvsSet: async (k, v, o) => k.startsWith('ecn-commit:seal:') && v.status === 'committed'
      ? offline : d.kvsSet(k, v, o),
  });
  assert.ok(failed.error);
  const token = d.kv.get('ecn-commit:head:ECU-3').writeToken;
  const keep = [...proofKeys(token).slice(0, 2), 'ecn-abort:ECU-3:' + token, 'ecn-commit:intent:ECU-3:' + token];
  assert.equal(d.kv.get(keep[1]).status, 'aborted');
  assert.equal((await applyPreset(d, 'ldo')).error, undefined);
  assert.ok(keep.every((k) => d.kv.has(k)));

  const legacy = authorizedDeps(memoryStorage());
  const prior = seedCommittedProperty(legacy, 'ECU-3', {
    bom: seedData.DEMO_BOM, changes: seedData.DEMO_CHANGE_LDO_SECOND_SOURCE, profile: 'consumer',
  });
  assert.equal((await signFcc(legacy)).gate.releaseReady, true);
  assert.ok(proofKeys(prior.writeToken).slice(0, 3).every((k) => legacy.kv.has(k)));
});

test('[Round M P2-2] clean writes keep contiguous slots and only the current proof set after TTL removal', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  let seq = 0;
  const d = authorizedDeps(memoryStorage(), {
    createIssue: async () => ({ key: 'ECU-' + ++seq }),
    linkIssues: async () => ({ linked: true }),
  });
  const writes = 17;
  for (let i = 0; i < writes; i++) assert.equal((await applyPreset(d, 'ldo')).error, undefined);
  const generate = () => backend.actionGenerateTasks({ issueKey: 'ECU-3' }, d);
  assert.ok((await generate()).created.length);
  assert.ok((await generate()).existing.length);
  assert.equal(d.expiresAt.size, writes + 2);
  clock += 600_000;
  for (const k of d.kv.keys()) await d.kvsGet(k);
  const current = d.properties.get('ECU-3:specguard-ecn');
  assert.deepEqual(new Set(d.kv.keys()), new Set([
    ...Array.from({ length: writes }, (_, i) => 'ecn-lock:ECU-3:s' + (i + 1)),
    'dispatch:ECU-3:s1', 'dispatch:ECU-3:s2', 'ecn-commit:head:ECU-3', 'ecn:ECU-3', 'audit:ECU-3',
    ...proofKeys(current.writeToken),
  ]));
  assert.equal((await backend.handleGetAssessment({ context: reviewContext }, d)).gate.scoreTrusted, true);
  assert.equal((await applyPreset(d, 'can')).error, undefined);
  assert.ok(d.kv.has('ecn-lock:ECU-3:s' + (writes + 1)));
});
