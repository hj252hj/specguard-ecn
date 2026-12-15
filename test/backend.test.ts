// Backend smoke tests: importing src/index.js must not throw, and the
// workflow validator must return a well-formed gate verdict (never throw)
// even outside the Forge runtime, where KVS is unavailable.
//
// Regression guard for the 2026-12-09 outage: `new Resolver()` threw
// "out_namespaceObject is not a constructor" at module load (CJS/ESM
// interop), which 500'd the panel, seed, validator and Rovo actions.
// Run `npm run build:engine` before this suite (npm run deploy does).

import { test } from 'node:test';
import assert from 'node:assert/strict';

const backend = await import('../src/index.js');

test('backend module loads and exports a resolver handler', () => {
  assert.equal(typeof backend.handler, 'function');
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

function memoryStorage() {
  const properties = new Map();
  const kv = new Map();
  return {
    properties,
    kv,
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
    kvsGet: async (key) =>
      kv.has(key) ? { status: 'found', value: kv.get(key) } : { status: 'missing' },
    kvsSet: async (key, value) => {
      kv.set(key, value);
      return { status: 'ok' };
    },
  };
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

test('legacy KVS-only record migrates onto the issue property on read', async () => {
  const store = memoryStorage();
  store.kv.set('ecn:ECU-3', {
    bom: seedData.DEMO_BOM,
    changes: seedData.DEMO_CHANGE_CAN_SWAP,
    profile: 'automotive',
    confirmedManualIds: [],
  });

  const first = await backend.loadEcn('ECU-3', store);
  assert.equal(first.source, 'kvs');
  assert.equal(first.ecn.changes.length, 1);
  assert.equal(store.properties.has('ECU-3:specguard-ecn'), true);

  const second = await backend.loadEcn('ECU-3', {
    ...store,
    kvsGet: async () => ({ status: 'missing' }),
  });
  assert.equal(second.source, 'issue-property');
  assert.equal(second.ecn.changes.length, 1);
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
  assert.equal(saved.errors.length, 2);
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
      // Agent context: KVS partition miss must not matter any more.
      kvsGet: async () => ({ status: 'missing' }),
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
    verifyPermissions: async () => ({
      ok: true,
      permissions: ['EDIT_ISSUES', 'TRANSITION_ISSUES', 'RESOLVE_ISSUES'],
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

test('[P1-03] Manual sign-offs enforce role authorization, Jira permissions, and invalidate on engineering change', async () => {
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
  assert.match(wrongRole.error, /not authorized/i);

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

  // Authorized EMC role succeeds and makes gate READY.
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

  // Primary propertySet fails while KVS succeeds -> MUST fail so primary store never holds stale state.
  const primaryWriteFailDeps = authorizedDeps(store, {
    propertySet: async () => ({ status: 'unavailable', error: 'Jira 32KB / 500' }),
  });
  const failedSave = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    primaryWriteFailDeps,
  );
  assert.match(failedSave.error, /persist/i);

  // Primary propertySet succeeds while KVS cache fails -> succeeds with explicit storageWarning + fresh audit.
  const kvsFailDeps = authorizedDeps(store, {
    kvsSet: async () => ({ status: 'unavailable', error: 'KVS partition timeout' }),
  });
  const warnSave = await backend.handleApplyDemoChange(
    { payload: { variant: 'ldo' }, context: ctx },
    kvsFailDeps,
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
