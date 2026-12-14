// SpecGuard ECN — core domain types.
// Pure data model shared by the impact engine, compliance engine and the
// Forge backend. No Forge imports here: this layer must stay testable
// outside Atlassian (runs on Atlassian, zero egress, deterministic).

export type TempGrade = 'commercial' | 'industrial' | 'automotive';
export type Lifecycle = 'active' | 'nrnd' | 'eol';
export type RiskLevel = 'critical' | 'major' | 'minor';
export type IndustryProfileId = 'automotive' | 'medical' | 'consumer';
export type DomainId =
  | 'firmware'
  | 'pcb-layout'
  | 'emc-lab'
  | 'procurement'
  | 'test-validation'
  | 'compliance';

export interface ComponentAttrs {
  /** Logic / IO voltage domain in volts, e.g. 3.3 or 1.8. Null for passives. */
  logicVoltage: number | null;
  /** Supply voltage range [min, max] in volts. */
  supplyRange: [number, number] | null;
  tempGrade: TempGrade;
  aecQ100: boolean;
  rohs: boolean;
  reach: boolean;
  lifecycle: Lifecycle;
  /** Package footprint code, e.g. "SOIC-8", "QFN-32". */
  packageCode: string;
  /** Bus addresses / identifiers, e.g. I2C 7-bit address "0x48". */
  busAddresses: string[];
  /** Interfaces the part exposes, e.g. ["I2C", "SPI", "CAN"]. */
  interfaces: string[];
}

export interface Component {
  id: string;
  mpn: string;
  name: string;
  category: 'power' | 'mcu' | 'transceiver' | 'sensor' | 'memory' | 'passive' | 'other';
  attrs: ComponentAttrs;
}

export interface Assembly {
  id: string;
  name: string;
  /** Assemblies this assembly is contained in (parent boards / products). */
  parentIds: string[];
}

export interface BomLine {
  assemblyId: string;
  componentId: string;
  refdes: string;
  quantity: number;
}

/** A shared electrical net connecting component IO pins. */
export interface Net {
  id: string;
  name: string;
  componentIds: string[];
}

export interface BomModel {
  components: Component[];
  assemblies: Assembly[];
  bomLines: BomLine[];
  nets: Net[];
}

/** One engineering change: replace a component's attributes (substitution). */
export interface ComponentChange {
  componentId: string;
  /** New MPN after substitution; omit for attribute-only changes. */
  newMpn?: string;
  /** Partial attribute overrides applied on top of the current attrs. */
  newAttrs: Partial<ComponentAttrs>;
  reason: string;
}

export interface Finding {
  id: string;
  level: RiskLevel;
  domain: DomainId;
  title: string;
  detail: string;
  componentIds: string[];
  assemblyIds: string[];
}

export interface ImpactResult {
  changedComponentIds: string[];
  affectedAssemblyIds: string[];
  affectedDomains: DomainId[];
  findings: Finding[];
  /** Highest finding level, or 'minor' when there are no findings. */
  overallRisk: RiskLevel;
  /** Deterministic 0–100 score: higher = more release risk. */
  riskScore: number;
}

export interface ChecklistItem {
  id: string;
  ruleId: string;
  label: string;
  level: RiskLevel;
  status: 'pass' | 'fail' | 'manual';
  detail: string;
  componentIds: string[];
}

export interface ComplianceResult {
  profile: IndustryProfileId;
  items: ChecklistItem[];
  /** True when no critical fail and no unconfirmed major item blocks release. */
  releaseReady: boolean;
  blockingItemIds: string[];
}
