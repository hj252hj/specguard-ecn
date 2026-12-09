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
  const impact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-1' });
  assert.equal(impact.hasChangeData, false);
  assert.deepEqual(impact.findings, []);
  assert.match(impact.note, /No component changes/);

  const compliance = await backend.actionVerifyCompliance({ issueKey: 'ECU-1' });
  assert.equal(compliance.releaseReady, false);
  assert.ok(Array.isArray(compliance.checklist) && compliance.checklist.length > 0);

  const tasks = await backend.actionGenerateTasks({ issueKey: 'ECU-1' });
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
  const impact = await backend.actionAnalyzeImpact({ issueKey: 'ECU-1' });
  assert.equal(impact.hasChangeData, false);
  assert.equal(impact.riskScore, null);
  assert.equal(impact.overallRisk, 'unknown');
  assert.match(impact.note, /Do NOT report this as 0\/100/);

  const compliance = await backend.actionVerifyCompliance({ issueKey: 'ECU-1' });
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

test('resolveActionIssue degrades to the requested key when Jira lookup is unavailable', async () => {
  const resolved = await backend.resolveActionIssue('ecu-9', {
    siteCloudId: null,
    lookupIssue: async () => ({ status: 'unavailable', error: 'no runtime' }),
    searchEcnIssues: async () => null,
  });
  assert.equal(resolved.issueKey, 'ECU-9');
  assert.equal(resolved.lookupStatus, 'unavailable');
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
