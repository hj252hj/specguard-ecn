// SpecGuard ECN — Forge backend.
//
// Plain JavaScript on purpose: the deterministic engine lives in
// src/engine/*.ts, is compiled to dist/ by `npm run build:engine`, and is
// imported here. Keeping resolvers in JS avoids the known UI Kit
// TypeScript resolver issue and keeps the bundle predictable.
//
// Hard rules for this file:
//  - No Forge LLM calls anywhere (zero free quota; a stray call bills the
//    developer and can get the app suspended during judging).
//  - No external fetch / egress. All reasoning is the local engine + Rovo.

import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';

import { analyzeImpact } from '../dist/engine/bom-graph.js';
import { evaluateCompliance, PROFILES } from '../dist/engine/compliance.js';
import { generateDownstreamTasks } from '../dist/engine/tasks.js';
import { DEMO_BOM, DEMO_CHANGE_CAN_SWAP, DEMO_CHANGE_LDO_SECOND_SOURCE } from '../dist/engine/seed-data.js';

const resolver = new Resolver();

const ecnKey = (issueKey) => `ecn:${issueKey}`;
const auditKey = (issueKey) => `audit:${issueKey}`;

async function loadEcn(issueKey) {
  const stored = await kvs.get(ecnKey(issueKey));
  if (stored) return stored;
  // Default: demo BOM with no changes yet, automotive profile.
  return { bom: DEMO_BOM, changes: [], profile: 'automotive', confirmedManualIds: [] };
}

async function saveEcn(issueKey, ecn) {
  await kvs.set(ecnKey(issueKey), ecn);
}

async function appendAudit(issueKey, entry) {
  const log = (await kvs.get(auditKey(issueKey))) ?? [];
  log.push({ ...entry, at: new Date().toISOString() });
  await kvs.set(auditKey(issueKey), log);
}

function assess(ecn) {
  const impact = analyzeImpact(ecn.bom, ecn.changes);
  const compliance = evaluateCompliance(ecn.bom, ecn.changes, ecn.profile, ecn.confirmedManualIds);
  return { impact, compliance };
}

// ---------------------------------------------------------------------------
// UI resolvers
// ---------------------------------------------------------------------------

resolver.define('getAssessment', async ({ context }) => {
  const issueKey = context.extension.issue.key;
  const ecn = await loadEcn(issueKey);
  const { impact, compliance } = assess(ecn);
  const audit = (await kvs.get(auditKey(issueKey))) ?? [];
  return { issueKey, ecn, impact, compliance, audit, profiles: Object.keys(PROFILES) };
});

resolver.define('setProfile', async ({ payload, context }) => {
  const issueKey = context.extension.issue.key;
  const ecn = await loadEcn(issueKey);
  ecn.profile = payload.profile;
  await saveEcn(issueKey, ecn);
  await appendAudit(issueKey, { action: 'profile-changed', profile: payload.profile });
  return assess(ecn);
});

resolver.define('confirmManualItem', async ({ payload, context }) => {
  const issueKey = context.extension.issue.key;
  const ecn = await loadEcn(issueKey);
  if (!ecn.confirmedManualIds.includes(payload.ruleId)) {
    ecn.confirmedManualIds.push(payload.ruleId);
  }
  await saveEcn(issueKey, ecn);
  await appendAudit(issueKey, {
    action: 'manual-item-confirmed',
    ruleId: payload.ruleId,
    by: context.accountId,
  });
  return assess(ecn);
});

resolver.define('applyDemoChange', async ({ payload, context }) => {
  const issueKey = context.extension.issue.key;
  const ecn = await loadEcn(issueKey);
  ecn.changes = payload.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
  await saveEcn(issueKey, ecn);
  await appendAudit(issueKey, { action: 'demo-change-applied', variant: payload.variant });
  return assess(ecn);
});

resolver.define('seedDemoIssues', async ({ context }) => {
  const projectKey = context.extension.project?.key ?? 'ECU';
  const created = [];
  const seeds = [
    {
      summary: 'ECU-102: Switch CAN transceiver & 3.3V->1.8V logic (shortage substitute)',
      description:
        'Broker offered SN65HVD230DR as a pin-compatible substitute for TJA1042T/3. ' +
        'Open the SpecGuard ECN panel and apply the demo change to see the blast radius.',
      variant: 'can',
    },
    {
      summary: 'ECU-103: Qualify second-source 3.3V LDO (package change only)',
      description:
        'Second-source the 3.3V rail with TLV76033QDBVRQ1. Same electrical spec, SOT-23-5 package. ' +
        'Open the SpecGuard ECN panel and apply the LDO demo change.',
      variant: 'ldo',
    },
  ];
  for (const seed of seeds) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: seed.summary,
          description: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: seed.description }] }],
          },
          issuetype: { name: 'Task' },
          labels: ['specguard-ecn', 'demo'],
        },
      }),
    });
    const body = await res.json();
    if (body.key) {
      const ecn = await loadEcn(body.key);
      ecn.changes = seed.variant === 'ldo' ? DEMO_CHANGE_LDO_SECOND_SOURCE : DEMO_CHANGE_CAN_SWAP;
      await saveEcn(body.key, ecn);
      created.push(body.key);
    }
  }
  return { created };
});

// ---------------------------------------------------------------------------
// Workflow validator: hard manufacturing-release gate
// ---------------------------------------------------------------------------

export async function releaseGateValidator({ issue }) {
  const ecn = await loadEcn(issue.key);
  const { impact, compliance } = assess(ecn);
  const criticalFindings = impact.findings.filter((f) => f.level === 'critical');

  if (criticalFindings.length === 0 && compliance.releaseReady) {
    return { result: true };
  }

  const blockers = [
    ...criticalFindings.map((f) => `Critical: ${f.title}`),
    ...compliance.items
      .filter((i) => compliance.blockingItemIds.includes(i.id))
      .map((i) => `${i.label} — ${i.detail}`),
  ];
  return {
    result: false,
    errorMessage:
      'SpecGuard ECN blocked this release transition. Resolve the following before manufacturing release: ' +
      blockers.join(' | '),
  };
}

// ---------------------------------------------------------------------------
// Rovo / MCP actions
// ---------------------------------------------------------------------------

export async function actionAnalyzeImpact(payload) {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  const ecn = await loadEcn(issueKey);
  const { impact } = assess(ecn);
  return {
    issueKey,
    overallRisk: impact.overallRisk,
    riskScore: impact.riskScore,
    affectedAssemblies: impact.affectedAssemblyIds,
    affectedDomains: impact.affectedDomains,
    findings: impact.findings.map((f) => ({
      level: f.level,
      domain: f.domain,
      title: f.title,
      detail: f.detail,
    })),
  };
}

export async function actionVerifyCompliance(payload) {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  const ecn = await loadEcn(issueKey);
  if (payload.profile) ecn.profile = payload.profile;
  const { compliance } = assess(ecn);
  return {
    issueKey,
    profile: compliance.profile,
    releaseReady: compliance.releaseReady,
    blockers: compliance.items
      .filter((i) => compliance.blockingItemIds.includes(i.id))
      .map((i) => ({ label: i.label, level: i.level, status: i.status, detail: i.detail })),
    checklist: compliance.items.map((i) => ({ label: i.label, status: i.status, level: i.level })),
  };
}

export async function actionGenerateTasks(payload) {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey;
  const ecn = await loadEcn(issueKey);
  const { impact, compliance } = assess(ecn);
  const specs = generateDownstreamTasks(impact, compliance);
  const projectKey = issueKey.split('-')[0];
  const created = [];

  for (const spec of specs) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: spec.summary,
          description: {
            type: 'doc',
            version: 1,
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: spec.description }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Acceptance criteria:' }] },
              ...spec.acceptanceCriteria.map((c) => ({
                type: 'paragraph',
                content: [{ type: 'text', text: `- ${c}` }],
              })),
            ],
          },
          issuetype: { name: 'Task' },
          priority: { name: spec.priority },
          labels: spec.labels,
        },
      }),
    });
    const body = await res.json();
    if (body.key) {
      created.push({ key: body.key, domain: spec.domain, summary: spec.summary });
      await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: { name: 'Relates' },
          inwardIssue: { key: issueKey },
          outwardIssue: { key: body.key },
        }),
      });
    }
  }

  await appendAudit(issueKey, { action: 'downstream-tasks-created', tasks: created.map((c) => c.key) });
  return { issueKey, created };
}

export const handler = resolver.getDefinitions();
