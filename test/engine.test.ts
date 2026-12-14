import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeImpact, applyChange, sanitizeChanges } from '../src/engine/bom-graph.ts';
import { evaluateCompliance } from '../src/engine/compliance.ts';
import { generateDownstreamTasks } from '../src/engine/tasks.ts';
import { DEMO_BOM, DEMO_CHANGE_CAN_SWAP, DEMO_CHANGE_LDO_SECOND_SOURCE } from '../src/engine/seed-data.ts';

test('applyChange overrides attrs and MPN without mutating the original', () => {
  const can = DEMO_BOM.components.find((c) => c.id === 'u2-can')!;
  const after = applyChange(can, DEMO_CHANGE_CAN_SWAP[0]);
  assert.equal(after.mpn, 'SN65HVD230DR');
  assert.equal(after.attrs.logicVoltage, 1.8);
  assert.equal(can.attrs.logicVoltage, 3.3);
});

test('CAN swap: blast radius reaches board and product assemblies', () => {
  const impact = analyzeImpact(DEMO_BOM, DEMO_CHANGE_CAN_SWAP);
  assert.deepEqual(impact.changedComponentIds, ['u2-can']);
  assert.deepEqual(impact.affectedAssemblyIds, ['asm-ecu-board', 'asm-ecu-product']);
});

test('CAN swap: critical findings for logic voltage, AEC-Q100, temp grade, net conflict', () => {
  const impact = analyzeImpact(DEMO_BOM, DEMO_CHANGE_CAN_SWAP);
  const ids = impact.findings.map((f) => f.id);
  assert.ok(ids.includes('logic-voltage:u2-can'), ids.join(','));
  assert.ok(ids.includes('aec-q100:u2-can'));
  assert.ok(ids.includes('temp-grade:u2-can'));
  assert.ok(ids.includes('net-conflict:net-can-txd'));
  assert.ok(ids.includes('emc-retest:u2-can'));
  assert.equal(impact.overallRisk, 'critical');
  assert.ok(impact.riskScore > 60, `score=${impact.riskScore}`);
  for (const d of ['firmware', 'pcb-layout', 'compliance', 'emc-lab'] as const) {
    assert.ok(impact.affectedDomains.includes(d), `missing domain ${d}`);
  }
});

test('CAN swap: automotive compliance gate blocks release', () => {
  const result = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_CAN_SWAP, 'automotive');
  assert.equal(result.releaseReady, false);
  assert.ok(result.blockingItemIds.includes('automotive:aec-q100'));
  assert.ok(result.blockingItemIds.includes('automotive:temp-automotive'));
  // RoHS still passes — the substitute is RoHS compliant.
  const rohs = result.items.find((i) => i.ruleId === 'rohs')!;
  assert.equal(rohs.status, 'pass');
});

test('baseline BOM already fails automotive AEC-Q100 via the NRND EEPROM', () => {
  // The seed BOM intentionally contains one unqualified EEPROM so the demo
  // shows a pre-existing gap the ECN process must also close.
  const result = evaluateCompliance(DEMO_BOM, [], 'automotive');
  const aec = result.items.find((i) => i.ruleId === 'aec-q100')!;
  assert.equal(aec.status, 'fail');
  assert.deepEqual(aec.componentIds, ['u5-eeprom']);
});

test('LDO second-source: only package + EMC findings, no criticals', () => {
  const impact = analyzeImpact(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE);
  const ids = impact.findings.map((f) => f.id);
  assert.ok(ids.includes('package:u3-ldo'));
  assert.ok(ids.includes('emc-retest:u3-ldo'));
  assert.equal(impact.findings.some((f) => f.level === 'critical'), false);
  assert.equal(impact.overallRisk, 'major');
});

test('no changes: empty impact, zero score', () => {
  const impact = analyzeImpact(DEMO_BOM, []);
  assert.deepEqual(impact.findings, []);
  assert.equal(impact.riskScore, 0);
  assert.deepEqual(impact.affectedAssemblyIds, []);
});

test('unknown component id throws', () => {
  assert.throws(
    () => analyzeImpact(DEMO_BOM, [{ componentId: 'nope', newAttrs: {}, reason: 'x' }]),
    /Unknown component id/,
  );
});

test('bus address change is critical for firmware', () => {
  const impact = analyzeImpact(DEMO_BOM, [
    {
      componentId: 'u4-temp-sensor',
      newMpn: 'TMP117AIDRVR',
      newAttrs: { busAddresses: ['0x49'] },
      reason: 'TMP102 allocation issue',
    },
  ]);
  const f = impact.findings.find((x) => x.id === 'bus-address:u4-temp-sensor');
  assert.ok(f);
  assert.equal(f.level, 'critical');
  assert.equal(f.domain, 'firmware');
});

test('consumer profile: manual items block until confirmed, minor never blocks', () => {
  const open = evaluateCompliance(DEMO_BOM, [], 'consumer');
  assert.equal(open.releaseReady, false);
  assert.ok(open.blockingItemIds.includes('consumer:fcc-ce'));
  assert.equal(open.blockingItemIds.includes('consumer:battery-un383'), false);

  const confirmed = evaluateCompliance(DEMO_BOM, [], 'consumer', ['fcc-ce']);
  assert.equal(confirmed.releaseReady, true);
});

test('downstream tasks: one per affected domain with acceptance criteria', () => {
  const impact = analyzeImpact(DEMO_BOM, DEMO_CHANGE_CAN_SWAP);
  const compliance = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_CAN_SWAP, 'automotive');
  const tasks = generateDownstreamTasks(impact, compliance);
  const domains = tasks.map((t) => t.domain).sort();
  assert.deepEqual(domains, ['compliance', 'emc-lab', 'firmware', 'pcb-layout', 'test-validation']);
  const fw = tasks.find((t) => t.domain === 'firmware')!;
  assert.equal(fw.priority, 'Highest');
  assert.ok(fw.acceptanceCriteria.length >= 1);
  assert.ok(fw.description.includes('Logic voltage domain changed'));
  for (const t of tasks) {
    assert.ok(t.labels.includes('specguard-sync-task'));
    assert.equal(t.labels.includes('specguard-ecn'), false);
  }
});

test('risk score is capped at 100', () => {
  const impact = analyzeImpact(DEMO_BOM, [
    ...DEMO_CHANGE_CAN_SWAP,
    { componentId: 'u4-temp-sensor', newAttrs: { busAddresses: ['0x49'], rohs: false }, reason: 'x' },
    { componentId: 'u1-mcu', newAttrs: { logicVoltage: 1.8, packageCode: 'BGA-100' }, reason: 'y' },
  ]);
  assert.equal(impact.riskScore, 100);
});

// Regression: an issue with no seeded component data (e.g. manually created)
// must produce an explicit, well-formed assessment — never throw.
test('no-data issue: full assessment path returns explicit empty result', () => {
  const { changes, droppedIds } = sanitizeChanges(DEMO_BOM, undefined);
  assert.deepEqual(changes, []);
  assert.deepEqual(droppedIds, []);

  const impact = analyzeImpact(DEMO_BOM, changes);
  assert.deepEqual(impact.findings, []);
  assert.equal(impact.riskScore, 0);
  assert.equal(impact.overallRisk, 'minor');

  const compliance = evaluateCompliance(DEMO_BOM, changes, 'automotive');
  assert.equal(compliance.releaseReady, false); // baseline gaps + manual items
  assert.ok(compliance.items.length > 0);

  const tasks = generateDownstreamTasks(impact, compliance);
  assert.ok(Array.isArray(tasks));
});

test('sanitizeChanges drops unknown ids and malformed entries, keeps valid ones', () => {
  const raw = [
    { componentId: 'u2-can', newAttrs: { logicVoltage: 1.8 }, reason: 'swap' },
    { componentId: 'ghost-part', newAttrs: {}, reason: 'stale storage' },
    { componentId: 'u3-ldo', newAttrs: null, reason: 'broken write' },
    { newAttrs: {}, reason: 'no id' },
    'not-an-object',
    null,
  ];
  const { changes, droppedIds } = sanitizeChanges(DEMO_BOM, raw);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].componentId, 'u2-can');
  assert.deepEqual(droppedIds, ['ghost-part', 'u3-ldo', '(missing id)', '(missing id)', '(missing id)']);

  // Sanitized output is always safe to feed into the engine.
  const impact = analyzeImpact(DEMO_BOM, changes);
  assert.ok(impact.findings.some((f) => f.id === 'logic-voltage:u2-can'));
});

test('sanitizeChanges tolerates non-array storage values', () => {
  for (const raw of [undefined, null, 42, 'changes', { componentId: 'u2-can' }]) {
    const { changes, droppedIds } = sanitizeChanges(DEMO_BOM, raw);
    assert.deepEqual(changes, []);
    assert.deepEqual(droppedIds, []);
  }
});

test('sanitizeChanges drops array newAttrs and malformed inner attribute types or enums', () => {
  const raw = [
    { componentId: 'u2-can', newAttrs: [], reason: 'array is not attrs object' },
    { componentId: 'u2-can', newAttrs: { rohs: 'false' }, reason: 'string boolean bypass' },
    { componentId: 'u2-can', newAttrs: { tempGrade: 'COMMERCIAL' }, reason: 'invalid enum case' },
    { componentId: 'u2-can', newAttrs: { lifecycle: 'EOL' }, reason: 'invalid lifecycle enum' },
    { componentId: 'u4-temp-sensor', newAttrs: { busAddresses: '0x49' }, reason: 'non-array addresses' },
    { componentId: 'u2-can', newAttrs: { supplyRange: [5.5, 3.0] }, reason: 'inverted range' },
    { componentId: 'u3-ldo', newAttrs: { packageCode: 'SOT-23-5' }, reason: 'valid entry' },
  ];
  const { changes, droppedIds } = sanitizeChanges(DEMO_BOM, raw);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].componentId, 'u3-ldo');
  assert.deepEqual(droppedIds, ['u2-can', 'u2-can', 'u2-can', 'u2-can', 'u4-temp-sensor', 'u2-can']);
});

test('LDO second-source profile matrix: Automotive stays blocked by baseline EEPROM, Consumer/Medical clear on sign-off', () => {
  const impact = analyzeImpact(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE);
  assert.equal(impact.riskScore, 30);
  assert.deepEqual(
    impact.findings.map((f) => f.id).sort(),
    ['emc-retest:u3-ldo', 'package:u3-ldo'],
  );

  const autoSigned = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE, 'automotive', [
    'iso26262-asil',
    'ppap',
    'emc-cispr25',
  ]);
  assert.equal(autoSigned.releaseReady, false);
  assert.ok(autoSigned.blockingItemIds.includes('automotive:aec-q100'));
  assert.ok(autoSigned.blockingItemIds.includes('automotive:temp-automotive'));

  const consumerOpen = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE, 'consumer');
  assert.equal(consumerOpen.releaseReady, false);
  const consumerSigned = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE, 'consumer', ['fcc-ce']);
  assert.equal(consumerSigned.releaseReady, true);

  const medicalSigned = evaluateCompliance(DEMO_BOM, DEMO_CHANGE_LDO_SECOND_SOURCE, 'medical', [
    'iec60601-safety',
    'iso14971-risk',
    'dhf-traceability',
  ]);
  assert.equal(medicalSigned.releaseReady, true);
});
