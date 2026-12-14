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

test('resolveActionIssue suggests the best-matching seeded issue for auto-retry', async () => {
  const candidates = [
    { key: 'KAN-9', summary: '任务 1', hasChangeData: false },
    { key: 'KAN-2', summary: 'ECU-103: Qualify second-source LDO', hasChangeData: true },
    { key: 'KAN-1', summary: 'ECU-102: Switch CAN transceiver', hasChangeData: true },
  ];
  const resolved = await backend.resolveActionIssue('ECU-3', {
    siteCloudId: 'blindtest-cloud-id',
    lookupIssue: async () => ({ status: 'not-found' }),
    searchEcnIssues: async () => candidates,
  });
  assert.equal(resolved.suggestedIssueKey, 'KAN-2');
  assert.match(resolved.error, /suggestedIssueKey KAN-2/);
  assert.match(resolved.error, /do not ask the user to confirm/i);
});

test('no-data analysis points the agent at issues that do have data', async () => {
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
  assert.equal(impact.hasChangeData, false);
  assert.equal(impact.riskScore, null);
  assert.equal(impact.suggestedIssueKey, 'KAN-1');
  assert.equal(impact.availableEcnIssues.length, 2);
  assert.match(impact.note, /Do NOT report this as 0\/100/);
  assert.match(impact.note, /suggestedIssueKey KAN-1/);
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
