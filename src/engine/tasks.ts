// Downstream task generation.
//
// Turns impact findings + compliance blockers into concrete Jira task specs
// (one per affected domain, with acceptance criteria). The Forge backend
// creates real Jira issues from these specs; the Rovo action
// `generateDownstreamTasks` exposes the same generation to the agent.

import type { ComplianceResult, DomainId, Finding, ImpactResult } from './types.ts';

export interface TaskSpec {
  domain: DomainId;
  summary: string;
  description: string;
  acceptanceCriteria: string[];
  priority: 'Highest' | 'High' | 'Medium';
  labels: string[];
}

const DOMAIN_OWNER: Record<DomainId, string> = {
  firmware: 'Firmware team',
  'pcb-layout': 'PCB layout team',
  'emc-lab': 'EMC lab',
  procurement: 'Procurement / component engineering',
  'test-validation': 'Test & validation',
  compliance: 'Compliance / quality',
};

const DOMAIN_ACTION: Record<DomainId, string> = {
  firmware: 'Adapt firmware to the component change and re-run driver regression',
  'pcb-layout': 'Update PCB layout, footprints and assembly outputs for the change',
  'emc-lab': 'Run EMC pre-compliance re-test for the changed board revision',
  procurement: 'Resolve sourcing risk introduced by the substitute part',
  'test-validation': 'Re-run affected validation test cases on the new revision',
  compliance: 'Close compliance gaps introduced by the change',
};

function priorityFor(findings: Finding[]): TaskSpec['priority'] {
  if (findings.some((f) => f.level === 'critical')) return 'Highest';
  if (findings.some((f) => f.level === 'major')) return 'High';
  return 'Medium';
}

/**
 * Build one task per affected domain from an impact result, plus a
 * compliance task when the compliance gate has blockers.
 */
export function generateDownstreamTasks(
  impact: ImpactResult,
  compliance?: ComplianceResult,
): TaskSpec[] {
  const byDomain = new Map<DomainId, Finding[]>();
  for (const f of impact.findings) {
    const list = byDomain.get(f.domain) ?? [];
    list.push(f);
    byDomain.set(f.domain, list);
  }

  const tasks: TaskSpec[] = [];
  for (const [domain, findings] of [...byDomain.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    tasks.push({
      domain,
      summary: `[ECN sync] ${DOMAIN_ACTION[domain]}`,
      description:
        `Owner: ${DOMAIN_OWNER[domain]}.\n\n` +
        findings.map((f) => `- [${f.level.toUpperCase()}] ${f.title}: ${f.detail}`).join('\n'),
      acceptanceCriteria: findings.map((f) => `Resolve: ${f.title}`),
      priority: priorityFor(findings),
      labels: ['specguard-sync-task', `domain-${domain}`],
    });
  }

  if (compliance && !compliance.releaseReady) {
    const blockers = compliance.items.filter((i) => compliance.blockingItemIds.includes(i.id));
    if (!byDomain.has('compliance')) {
      tasks.push({
        domain: 'compliance',
        summary: `[ECN sync] ${DOMAIN_ACTION.compliance}`,
        description:
          `Owner: ${DOMAIN_OWNER.compliance}.\n\n` +
          blockers.map((i) => `- [${i.level.toUpperCase()}] ${i.label}: ${i.detail}`).join('\n'),
        acceptanceCriteria: blockers.map((i) => `Close: ${i.label}`),
        priority: blockers.some((i) => i.level === 'critical') ? 'Highest' : 'High',
        labels: ['specguard-sync-task', 'domain-compliance', `profile-${compliance.profile}`],
      });
    }
  }

  return tasks;
}
