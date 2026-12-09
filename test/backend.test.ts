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
