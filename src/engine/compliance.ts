// Compliance rules engine.
//
// Three built-in industry profiles turn a post-change BOM into a release
// checklist. Rules are data, not code paths, so new standards are added by
// appending a rule object. The workflow validator consumes `releaseReady`
// and `blockingItemIds` to hard-block manufacturing release.

import type {
  BomModel,
  ChecklistItem,
  Component,
  ComponentChange,
  ComplianceResult,
  IndustryProfileId,
  RiskLevel,
} from './types.ts';
import { applyChange } from './bom-graph.ts';

interface Rule {
  id: string;
  label: string;
  level: RiskLevel;
  /** Component categories the rule applies to; empty = all. */
  categories: Component['category'][];
  /** Returns offenders, or 'manual' when a human must confirm. */
  check: (components: Component[]) => { offenders: string[]; manual?: boolean; detail: string };
}

const icCategories: Component['category'][] = ['power', 'mcu', 'transceiver', 'sensor', 'memory'];

function rule(
  id: string,
  label: string,
  level: RiskLevel,
  categories: Component['category'][],
  predicate: (c: Component) => boolean,
  failDetail: (names: string) => string,
  passDetail: string,
): Rule {
  return {
    id,
    label,
    level,
    categories,
    check: (components) => {
      const scoped = categories.length === 0
        ? components
        : components.filter((c) => categories.includes(c.category));
      const offenders = scoped.filter((c) => !predicate(c)).map((c) => c.id);
      const names = scoped.filter((c) => !predicate(c)).map((c) => c.mpn).join(', ');
      return { offenders, detail: offenders.length > 0 ? failDetail(names) : passDetail };
    },
  };
}

const rohsRule = rule(
  'rohs',
  'RoHS compliance (all components)',
  'critical',
  [],
  (c) => c.attrs.rohs,
  (names) => `Non-RoHS parts on BOM: ${names}. Product cannot ship to RoHS markets.`,
  'Every BOM component is RoHS compliant.',
);

const reachRule = rule(
  'reach',
  'REACH SVHC declarations on file',
  'major',
  [],
  (c) => c.attrs.reach,
  (names) => `Missing REACH declarations: ${names}. Obtain supplier SVHC statements.`,
  'REACH declarations on file for all components.',
);

const aecQ100Rule = rule(
  'aec-q100',
  'AEC-Q100 qualification (all ICs)',
  'critical',
  icCategories,
  (c) => c.attrs.aecQ100,
  (names) => `ICs without AEC-Q100 qualification: ${names}. Automotive release blocked.`,
  'All ICs are AEC-Q100 qualified.',
);

const automotiveTempRule = rule(
  'temp-automotive',
  'Automotive temperature grade −40°C…+125°C (all ICs)',
  'critical',
  icCategories,
  (c) => c.attrs.tempGrade === 'automotive',
  (names) => `ICs below automotive grade: ${names}. Not qualified for the vehicle operating range.`,
  'All ICs meet the automotive temperature grade.',
);

const industrialTempRule = rule(
  'temp-industrial',
  'Industrial temperature grade −40°C…+85°C minimum (all ICs)',
  'major',
  icCategories,
  (c) => c.attrs.tempGrade !== 'commercial',
  (names) => `Commercial-grade ICs: ${names}. Confirm the device environment stays within commercial limits.`,
  'All ICs meet at least the industrial temperature grade.',
);

const lifecycleRule = rule(
  'lifecycle',
  'No end-of-life parts on BOM',
  'major',
  [],
  (c) => c.attrs.lifecycle !== 'eol',
  (names) => `EOL parts still on BOM: ${names}. Secure last-time-buy or redesign before release.`,
  'No EOL parts on the BOM.',
);

function manualRule(id: string, label: string, level: RiskLevel, detail: string): Rule {
  return {
    id,
    label,
    level,
    categories: [],
    check: () => ({ offenders: [], manual: true, detail }),
  };
}

export const PROFILES: Record<IndustryProfileId, { name: string; rules: Rule[] }> = {
  automotive: {
    name: 'Automotive electronics (AEC-Q100 / ISO 26262)',
    rules: [
      aecQ100Rule,
      automotiveTempRule,
      rohsRule,
      reachRule,
      lifecycleRule,
      manualRule(
        'iso26262-asil',
        'ISO 26262 ASIL impact assessment signed off',
        'major',
        'Functional-safety engineer must confirm the change does not alter the ASIL decomposition or safety goals.',
      ),
      manualRule(
        'ppap',
        'PPAP / customer change notification submitted',
        'major',
        'Automotive customers must be notified of component changes before shipment (PPAP Level 3 evidence).',
      ),
      manualRule(
        'emc-cispr25',
        'CISPR 25 EMC re-test passed',
        'major',
        'Power/transceiver changes require a CISPR 25 conducted/radiated emissions re-test report.',
      ),
    ],
  },
  medical: {
    name: 'Medical electronics (IEC 60601)',
    rules: [
      rohsRule,
      reachRule,
      industrialTempRule,
      lifecycleRule,
      manualRule(
        'iec60601-safety',
        'IEC 60601-1 electrical safety re-evaluation',
        'critical',
        'Any change in the patient-connected or power path requires safety re-evaluation by the regulatory owner.',
      ),
      manualRule(
        'iso14971-risk',
        'ISO 14971 risk file updated for this change',
        'major',
        'Update the risk management file: new hazards, residual risk acceptance, and traceability to verification.',
      ),
      manualRule(
        'dhf-traceability',
        'Design History File traceability updated',
        'major',
        'Link this ECN to requirements, verification protocols and results in the DHF before release.',
      ),
    ],
  },
  consumer: {
    name: 'Consumer / IoT hardware',
    rules: [
      rohsRule,
      reachRule,
      lifecycleRule,
      manualRule(
        'fcc-ce',
        'FCC / CE radio & EMC certificates still valid',
        'major',
        'Confirm RF-affecting changes do not invalidate existing FCC/CE certifications; re-test if the radio path changed.',
      ),
      manualRule(
        'battery-un383',
        'Battery UN38.3 / IEC 62133 evidence current (if battery-powered)',
        'minor',
        'Only applies to battery-powered variants; mark N/A with a note when the product has no battery.',
      ),
    ],
  },
};

/** Components after applying all changes (unchanged parts pass through). */
export function postChangeComponents(model: BomModel, changes: ComponentChange[]): Component[] {
  const byId = new Map(changes.map((c) => [c.componentId, c]));
  return model.components.map((c) => {
    const change = byId.get(c.id);
    return change ? applyChange(c, change) : c;
  });
}

/**
 * Evaluate a BOM against an industry profile.
 * `confirmedManualIds` lists manual checklist ids a human has signed off;
 * unconfirmed critical/major manual items block release.
 */
export function evaluateCompliance(
  model: BomModel,
  changes: ComponentChange[],
  profile: IndustryProfileId,
  confirmedManualIds: string[] = [],
): ComplianceResult {
  const components = postChangeComponents(model, changes);
  const confirmed = new Set(confirmedManualIds);
  const items: ChecklistItem[] = [];

  for (const r of PROFILES[profile].rules) {
    const { offenders, manual, detail } = r.check(components);
    let status: ChecklistItem['status'];
    if (manual) {
      status = confirmed.has(r.id) ? 'pass' : 'manual';
    } else {
      status = offenders.length > 0 ? 'fail' : 'pass';
    }
    items.push({
      id: `${profile}:${r.id}`,
      ruleId: r.id,
      label: r.label,
      level: r.level,
      status,
      detail: manual && status === 'pass' ? 'Confirmed by reviewer sign-off.' : detail,
      componentIds: offenders,
    });
  }

  const blockingItemIds = items
    .filter((i) => i.status === 'fail' || (i.status === 'manual' && i.level !== 'minor'))
    .map((i) => i.id);

  return {
    profile,
    items,
    releaseReady: blockingItemIds.length === 0,
    blockingItemIds,
  };
}
