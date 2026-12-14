// BOM impact-radius engine.
//
// Given a BOM model and a set of component changes, compute:
//  - which assemblies are affected (reverse containment traversal),
//  - which engineering domains are impacted and why (findings),
//  - electrical conflicts introduced on shared nets (logic-level mismatch),
//  - an overall risk level and a deterministic 0–100 risk score.
//
// Everything is pure and deterministic: same input → same output, so the
// Forge UI, the workflow validator and the Rovo actions all agree.

import type {
  BomModel,
  Component,
  ComponentChange,
  DomainId,
  Finding,
  ImpactResult,
  RiskLevel,
} from './types.ts';

const LEVEL_WEIGHT: Record<RiskLevel, number> = { critical: 40, major: 15, minor: 4 };
const LEVEL_ORDER: Record<RiskLevel, number> = { critical: 3, major: 2, minor: 1 };

function indexById<T extends { id: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((i) => [i.id, i]));
}

/** Apply a change to a component, returning the post-change component. */
export function applyChange(component: Component, change: ComponentChange): Component {
  return {
    ...component,
    mpn: change.newMpn ?? component.mpn,
    attrs: { ...component.attrs, ...change.newAttrs },
  };
}

/** Assemblies that directly contain any of the given components. */
function directAssemblies(model: BomModel, componentIds: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const line of model.bomLines) {
    if (componentIds.has(line.componentId)) out.add(line.assemblyId);
  }
  return out;
}

/** All ancestors of the given assemblies via parentIds (BFS upward). */
function ancestorAssemblies(model: BomModel, start: Set<string>): Set<string> {
  const byId = indexById(model.assemblies);
  const seen = new Set<string>(start);
  const queue = [...start];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    const asm = byId.get(current);
    if (!asm) continue;
    for (const parentId of asm.parentIds) {
      if (!seen.has(parentId)) {
        seen.add(parentId);
        queue.push(parentId);
      }
    }
  }
  return seen;
}

function finding(
  id: string,
  level: RiskLevel,
  domain: DomainId,
  title: string,
  detail: string,
  componentIds: string[],
  assemblyIds: string[],
): Finding {
  return { id, level, domain, title, detail, componentIds, assemblyIds };
}

/**
 * Filter a raw change list down to entries the engine can safely evaluate:
 * known component ids only, with object-shaped newAttrs. Malformed entries
 * (stale storage, hand-edited data, partial writes) are dropped instead of
 * crashing the assessment — callers surface the drop via `droppedIds`.
 */
const VALID_TEMP_GRADES = new Set(['commercial', 'industrial', 'automotive']);
const VALID_LIFECYCLES = new Set(['active', 'nrnd', 'eol']);

function isValidPartialAttrs(raw: unknown): raw is Partial<Component['attrs']> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    switch (key) {
      case 'logicVoltage':
        if (!(v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0))) return false;
        break;
      case 'supplyRange':
        if (
          !(
            v === null ||
            (Array.isArray(v) &&
              v.length === 2 &&
              typeof v[0] === 'number' &&
              typeof v[1] === 'number' &&
              Number.isFinite(v[0]) &&
              Number.isFinite(v[1]) &&
              v[0] <= v[1])
          )
        ) {
          return false;
        }
        break;
      case 'tempGrade':
        if (typeof v !== 'string' || !VALID_TEMP_GRADES.has(v)) return false;
        break;
      case 'aecQ100':
      case 'rohs':
      case 'reach':
        if (typeof v !== 'boolean') return false;
        break;
      case 'lifecycle':
        if (typeof v !== 'string' || !VALID_LIFECYCLES.has(v)) return false;
        break;
      case 'packageCode':
        if (typeof v !== 'string' || v.trim().length === 0) return false;
        break;
      case 'busAddresses':
      case 'interfaces':
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

export function sanitizeChanges(
  model: BomModel,
  changes: unknown,
): { changes: ComponentChange[]; droppedIds: string[] } {
  const known = new Set(model.components.map((c) => c.id));
  const clean: ComponentChange[] = [];
  const droppedIds: string[] = [];
  if (!Array.isArray(changes)) return { changes: clean, droppedIds };
  for (const raw of changes) {
    const entry = raw as Partial<ComponentChange> | null;
    const id = typeof entry?.componentId === 'string' ? entry.componentId : '';
    if (!id || !known.has(id) || !isValidPartialAttrs(entry?.newAttrs)) {
      droppedIds.push(id || '(missing id)');
      continue;
    }
    clean.push({
      componentId: id,
      newMpn: typeof entry.newMpn === 'string' ? entry.newMpn : undefined,
      newAttrs: entry.newAttrs,
      reason: typeof entry.reason === 'string' ? entry.reason : '',
    });
  }
  return { changes: clean, droppedIds };
}

/**
 * Analyse the blast radius of a set of component changes.
 * Throws on unknown component ids so callers surface bad input early.
 */
export function analyzeImpact(model: BomModel, changes: ComponentChange[]): ImpactResult {
  const components = indexById(model.components);
  const changedIds = new Set<string>();
  const postChange = new Map<string, Component>();

  for (const change of changes) {
    const original = components.get(change.componentId);
    if (!original) throw new Error(`Unknown component id: ${change.componentId}`);
    changedIds.add(change.componentId);
    postChange.set(change.componentId, applyChange(original, change));
  }

  const direct = directAssemblies(model, changedIds);
  const affectedAssemblies = ancestorAssemblies(model, direct);
  const affectedAssemblyIds = [...affectedAssemblies].sort();

  const findings: Finding[] = [];
  const domains = new Set<DomainId>();

  const add = (f: Finding) => {
    findings.push(f);
    domains.add(f.domain);
  };

  for (const change of changes) {
    const before = components.get(change.componentId) as Component;
    const after = postChange.get(change.componentId) as Component;
    const asmIds = [...directAssemblies(model, new Set([change.componentId]))].sort();
    const tag = `${before.mpn} → ${after.mpn}`;

    // Logic voltage domain change: firmware pinmux/thresholds + PCB level shifting.
    if (before.attrs.logicVoltage !== after.attrs.logicVoltage) {
      add(finding(
        `logic-voltage:${change.componentId}`,
        'critical',
        'firmware',
        `Logic voltage domain changed (${tag})`,
        `IO logic level moves from ${before.attrs.logicVoltage}V to ${after.attrs.logicVoltage}V. ` +
          'Firmware GPIO thresholds, pinmux and any level shifters must be re-validated before release.',
        [change.componentId],
        asmIds,
      ));
      add(finding(
        `logic-voltage-pcb:${change.componentId}`,
        'major',
        'pcb-layout',
        `Level-shifting review required (${tag})`,
        'Check every net touching this part for level-shifter needs and pull-up rail changes.',
        [change.componentId],
        asmIds,
      ));
    }

    // Package change: footprint, stencil, SMT line.
    if (before.attrs.packageCode !== after.attrs.packageCode) {
      add(finding(
        `package:${change.componentId}`,
        'major',
        'pcb-layout',
        `Package footprint changed (${tag})`,
        `Footprint moves from ${before.attrs.packageCode} to ${after.attrs.packageCode}. ` +
          'PCB layout, solder stencil and SMT placement must be updated and re-spun.',
        [change.componentId],
        asmIds,
      ));
    }

    // Bus address change: firmware drivers silently break.
    const addrBefore = [...before.attrs.busAddresses].sort().join(',');
    const addrAfter = [...after.attrs.busAddresses].sort().join(',');
    if (addrBefore !== addrAfter) {
      add(finding(
        `bus-address:${change.componentId}`,
        'critical',
        'firmware',
        `Bus address changed (${tag})`,
        `Bus address changes from [${addrBefore || 'none'}] to [${addrAfter || 'none'}]. ` +
          'Firmware drivers using the old address will fail at runtime with no compile-time error.',
        [change.componentId],
        asmIds,
      ));
    }

    // Interface set change: driver and test coverage impact.
    const ifBefore = [...before.attrs.interfaces].sort().join(',');
    const ifAfter = [...after.attrs.interfaces].sort().join(',');
    if (ifBefore !== ifAfter) {
      add(finding(
        `interfaces:${change.componentId}`,
        'major',
        'test-validation',
        `Interface set changed (${tag})`,
        `Interfaces change from [${ifBefore || 'none'}] to [${ifAfter || 'none'}]. ` +
          'Driver coverage and interface test cases must be re-run.',
        [change.componentId],
        asmIds,
      ));
    }

    // Temperature grade downgrade: qualification risk.
    const gradeRank = { commercial: 0, industrial: 1, automotive: 2 } as const;
    if (gradeRank[after.attrs.tempGrade] < gradeRank[before.attrs.tempGrade]) {
      add(finding(
        `temp-grade:${change.componentId}`,
        'critical',
        'compliance',
        `Temperature grade downgraded (${tag})`,
        `Grade drops from ${before.attrs.tempGrade} to ${after.attrs.tempGrade}. ` +
          'The substitute is not qualified for the original operating range.',
        [change.componentId],
        asmIds,
      ));
    }

    // AEC-Q100 loss.
    if (before.attrs.aecQ100 && !after.attrs.aecQ100) {
      add(finding(
        `aec-q100:${change.componentId}`,
        'critical',
        'compliance',
        `AEC-Q100 qualification lost (${tag})`,
        'Substitute is not AEC-Q100 qualified. Automotive release is blocked until a qualified part is chosen.',
        [change.componentId],
        asmIds,
      ));
    }

    // RoHS / REACH loss.
    if (before.attrs.rohs && !after.attrs.rohs) {
      add(finding(
        `rohs:${change.componentId}`,
        'critical',
        'compliance',
        `RoHS compliance lost (${tag})`,
        'Substitute is not RoHS compliant; the product cannot ship to RoHS markets.',
        [change.componentId],
        asmIds,
      ));
    }
    if (before.attrs.reach && !after.attrs.reach) {
      add(finding(
        `reach:${change.componentId}`,
        'major',
        'compliance',
        `REACH declaration missing (${tag})`,
        'Substitute has no REACH SVHC declaration on file; obtain supplier declaration before release.',
        [change.componentId],
        asmIds,
      ));
    }

    // Lifecycle: substituting toward EOL is a procurement trap.
    if (after.attrs.lifecycle === 'eol' && before.attrs.lifecycle !== 'eol') {
      add(finding(
        `lifecycle-eol:${change.componentId}`,
        'major',
        'procurement',
        `Substitute is end-of-life (${tag})`,
        'The replacement part is already EOL. This trades one shortage for the next; pick an active part.',
        [change.componentId],
        asmIds,
      ));
    } else if (after.attrs.lifecycle === 'nrnd' && before.attrs.lifecycle === 'active') {
      add(finding(
        `lifecycle-nrnd:${change.componentId}`,
        'minor',
        'procurement',
        `Substitute is NRND (${tag})`,
        'Replacement is Not Recommended for New Designs; plan a second-source before volume ramp.',
        [change.componentId],
        asmIds,
      ));
    }

    // Supply range narrowing can starve the part on the existing rail.
    if (before.attrs.supplyRange && after.attrs.supplyRange) {
      const [bMin, bMax] = before.attrs.supplyRange;
      const [aMin, aMax] = after.attrs.supplyRange;
      if (aMin > bMin || aMax < bMax) {
        add(finding(
          `supply-range:${change.componentId}`,
          'major',
          'test-validation',
          `Supply range narrowed (${tag})`,
          `Supply window narrows from ${bMin}–${bMax}V to ${aMin}–${aMax}V. ` +
            'Verify the existing rail stays inside the new window across tolerance and temperature.',
          [change.componentId],
          asmIds,
        ));
      }
    }
  }

  // Net-level conflicts after all changes are applied: components sharing a
  // net must agree on logic voltage, otherwise the net is electrically broken.
  const effective = new Map<string, Component>();
  for (const c of model.components) effective.set(c.id, postChange.get(c.id) ?? c);

  for (const net of model.nets) {
    const voltages = new Map<number, string[]>();
    for (const cid of net.componentIds) {
      const comp = effective.get(cid);
      if (!comp || comp.attrs.logicVoltage === null) continue;
      const list = voltages.get(comp.attrs.logicVoltage) ?? [];
      list.push(cid);
      voltages.set(comp.attrs.logicVoltage, list);
    }
    if (voltages.size > 1) {
      const involved = [...voltages.values()].flat().sort();
      const touchesChange = involved.some((cid) => changedIds.has(cid));
      if (touchesChange) {
        add(finding(
          `net-conflict:${net.id}`,
          'critical',
          'pcb-layout',
          `Logic-level conflict on net ${net.name}`,
          `Net ${net.name} now mixes ${[...voltages.keys()].map((v) => `${v}V`).join(' and ')} logic domains. ` +
            'Direct connection will overstress inputs or fail to register logic highs; a level shifter or rail change is required.',
          involved,
          affectedAssemblyIds,
        ));
      }
    }
  }

  // EMC: any transceiver/power change re-opens EMC qualification.
  for (const change of changes) {
    const before = components.get(change.componentId) as Component;
    if (before.category === 'transceiver' || before.category === 'power') {
      add(finding(
        `emc-retest:${change.componentId}`,
        'major',
        'emc-lab',
        `EMC re-test required (${before.mpn})`,
        `${before.category === 'power' ? 'Power stage' : 'Transceiver'} changes alter conducted/radiated emissions. ` +
          'Schedule EMC pre-compliance scan before manufacturing release.',
        [change.componentId],
        [...directAssemblies(model, new Set([change.componentId]))].sort(),
      ));
    }
  }

  findings.sort((a, b) => LEVEL_ORDER[b.level] - LEVEL_ORDER[a.level] || a.id.localeCompare(b.id));

  const overallRisk: RiskLevel = findings.length === 0
    ? 'minor'
    : findings.reduce<RiskLevel>(
        (acc, f) => (LEVEL_ORDER[f.level] > LEVEL_ORDER[acc] ? f.level : acc),
        'minor',
      );

  const riskScore = Math.min(
    100,
    findings.reduce((sum, f) => sum + LEVEL_WEIGHT[f.level], 0),
  );

  return {
    changedComponentIds: [...changedIds].sort(),
    affectedAssemblyIds,
    affectedDomains: [...domains].sort(),
    findings,
    overallRisk,
    riskScore,
  };
}
