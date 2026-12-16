import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Select,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const LEVEL_APPEARANCE = { critical: 'removed', major: 'inprogress', minor: 'default' };
const STATUS_APPEARANCE = { pass: 'success', fail: 'removed', manual: 'inprogress' };
const DOMAIN_LABEL = {
  firmware: 'Firmware',
  'pcb-layout': 'PCB Layout',
  'emc-lab': 'EMC Lab',
  procurement: 'Procurement',
  'test-validation': 'Test & Validation',
  compliance: 'Compliance',
};
const LEVEL_ORDER = { critical: 0, major: 1, minor: 2 };

const DEFAULT_ROLE_LABELS = {
  'emc-regulatory': 'EMC / RF Regulatory Engineer',
  'functional-safety': 'Functional Safety Engineer (ISO 26262)',
  'quality-regulatory': 'Quality & Regulatory Assurance Lead',
  'compliance-lead': 'Chief Compliance Officer / Project Admin',
};

const DEFAULT_RULE_ROLES = {
  'iso26262-asil': ['functional-safety', 'compliance-lead'],
  ppap: ['quality-regulatory', 'compliance-lead'],
  'emc-cispr25': ['emc-regulatory', 'compliance-lead'],
  'iec60601-safety': ['quality-regulatory', 'compliance-lead'],
  'iso14971-risk': ['quality-regulatory', 'compliance-lead'],
  'dhf-traceability': ['quality-regulatory', 'compliance-lead'],
  'fcc-ce': ['emc-regulatory', 'compliance-lead'],
  'battery-un383': ['quality-regulatory', 'emc-regulatory', 'compliance-lead'],
};

function riskBand(score, scoreTrusted) {
  if (!scoreTrusted) return { label: 'Not assessed', appearance: 'default' };
  if (score >= 75) return { label: 'Severe release risk', appearance: 'removed' };
  if (score >= 40) return { label: 'Elevated release risk', appearance: 'inprogress' };
  if (score > 0) return { label: 'Low release risk', appearance: 'default' };
  return { label: 'Minimal impact risk', appearance: 'default' };
}

function formatAuditEntry(entry) {
  const parts = [`${entry.at} — ${entry.action}`];
  if (entry.variant) parts.push(`scenario=${entry.variant}`);
  if (entry.profile) parts.push(`profile=${entry.profile}`);
  if (entry.ruleId) parts.push(`rule=${entry.ruleId}`);
  if (entry.approverRole) parts.push(`role=${entry.approverRole}`);
  if (entry.changeRevision) parts.push(`rev=#${entry.changeRevision}`);
  if (entry.invalidatedSignoffs) parts.push(`invalidated=${entry.invalidatedSignoffs}`);
  if (Array.isArray(entry.tasks) && entry.tasks.length > 0) {
    parts.push(`tasks=${entry.tasks.join(',')}`);
  }
  if (entry.by) parts.push(`by=${entry.by}`);
  return parts.join(' · ');
}

function invalidateDisplayedTrust(prev, reason) {
  if (!prev) return prev;
  const detail = reason || 'Last action failed or returned an unresolved outcome; refreshing authoritative state (fail-closed).';
  return {
    ...prev,
    ecn: prev.ecn
      ? {
          ...prev.ecn,
          manualSignoffs: [],
          confirmedManualIds: [],
        }
      : prev.ecn,
    storageErrors: [...(prev.storageErrors ?? []), detail],
    gate: {
      ...(prev.gate ?? {}),
      releaseReady: false,
      blocked: true,
      gateStatus: 'BLOCKED',
      scoreTrusted: false,
      blockingReasons: [detail],
    },
  };
}

function App() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [approverRole, setApproverRole] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoadError(null);
    try {
      const result = await invoke('getAssessment');
      if (result?.error) {
        setData((prev) => invalidateDisplayedTrust(prev, result.error));
        setLoadError(result.error);
        return;
      }
      setData(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setData((prev) => invalidateDisplayedTrust(prev, msg));
      setLoadError(msg);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const act = async (fn) => {
    setBusy(true);
    setActionError(null);
    try {
      const result = await fn();
      if (result?.error) {
        setActionError(result.error);
        // Immediately invalidate displayed READY/trusted state so a failed revoke or
        // pending mutation can never leave a stale READY badge on screen, then refresh.
        if (result.authoritative && !result.authoritative.error) {
          setData(result.authoritative);
        } else {
          setData((prev) => invalidateDisplayedTrust(prev, result.error));
        }
        await load();
        return;
      }
      // Successful mutations already include a fresh authoritative assessment.
      // Keep the save warning with it until the next action or manual reload.
      setData((prev) => ({
        ...prev,
        ...result,
        storageWarning: result.storageWarning ?? null,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      setData((prev) => invalidateDisplayedTrust(prev, msg));
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <Stack space="space.200">
        <SectionMessage appearance="error" title="SpecGuard assessment failed to load">
          <Text>{loadError}</Text>
          <Text>
            The release gate stays closed (fail-closed) while the panel cannot load. Retry, and if
            the error persists, check the app logs (forge logs) for this issue.
          </Text>
        </SectionMessage>
        <Button appearance="primary" onClick={load}>
          Retry
        </Button>
      </Stack>
    );
  }

  if (!data) return <Text>Loading SpecGuard assessment…</Text>;

  const { impact, compliance, ecn } = data;
  const expectedVersion = {
    expectedChangeRevision: ecn.changeRevision,
    expectedChangeFingerprint: ecn.changeFingerprint,
    expectedStateVersion: ecn.stateVersion,
  };
  const applyPreset = (variant) => act(() => invoke('applyDemoChange', { variant, ...expectedVersion }));
  const storageErrors = data.storageErrors ?? [];
  const integrityErrors = data.integrityErrors ?? [];
  const droppedChangeIds = data.droppedChangeIds ?? [];
  const hasChangeData = data.hasChangeData ?? (ecn.changes?.length ?? 0) > 0;
  const criticalFindings = impact.findings.filter((f) => f.level === 'critical');

  const gate = data.gate;
  const scoreTrusted = gate
    ? gate.scoreTrusted
    : hasChangeData &&
      storageErrors.length === 0 &&
      integrityErrors.length === 0 &&
      droppedChangeIds.length === 0;
  const blocked = gate
    ? gate.blocked
    : !scoreTrusted || !compliance.releaseReady || criticalFindings.length > 0;
  const band = riskBand(impact.riskScore, scoreTrusted);

  const roleLabels = data.approverRoles ?? DEFAULT_ROLE_LABELS;
  const manualRuleRoles = data.manualRuleRoles ?? DEFAULT_RULE_ROLES;
  const signoffByRule = new Map((ecn.manualSignoffs ?? []).map((s) => [s.ruleId, s]));

  const componentById = new Map((ecn.bom?.components ?? []).map((c) => [c.id, c]));
  const assemblyById = new Map((ecn.bom?.assemblies ?? []).map((a) => [a.id, a]));
  const refdesByComponent = new Map();
  for (const line of ecn.bom?.bomLines ?? []) {
    const list = refdesByComponent.get(line.componentId) ?? [];
    list.push(line.refdes);
    refdesByComponent.set(line.componentId, list);
  }
  const affectedAssemblies = (impact.affectedAssemblyIds ?? [])
    .map((id) => assemblyById.get(id)?.name ?? id)
    .join(' → ');

  const fallbackReasons = [];
  if (storageErrors.length > 0) fallbackReasons.push(`storage error (${storageErrors.join('; ')})`);
  if (integrityErrors.length > 0)
    fallbackReasons.push(`record integrity error (${integrityErrors.join('; ')})`);
  if (droppedChangeIds.length > 0)
    fallbackReasons.push(`${droppedChangeIds.length} invalid/unknown change entry(s) dropped`);
  if (!hasChangeData) fallbackReasons.push('no component changes recorded on this issue yet');
  if (criticalFindings.length > 0)
    fallbackReasons.push(`${criticalFindings.length} critical impact finding(s) open`);
  if (!compliance.releaseReady)
    fallbackReasons.push(`${compliance.blockingItemIds.length} compliance item(s) blocking release`);
  const blockingReasons = gate?.blockingReasons ?? fallbackReasons;

  const findingsByDomain = [...impact.findings].sort(
    (a, b) =>
      (DOMAIN_LABEL[a.domain] ?? a.domain).localeCompare(DOMAIN_LABEL[b.domain] ?? b.domain) ||
      LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level],
  );

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Heading size="medium">Manufacturing release gate</Heading>
        <Lozenge appearance={blocked ? 'removed' : 'success'}>
          {blocked ? 'BLOCKED' : 'READY'}
        </Lozenge>
        <Badge>{scoreTrusted ? `Risk ${impact.riskScore}/100` : 'Risk N/A'}</Badge>
        <Lozenge appearance={band.appearance}>{band.label}</Lozenge>
      </Inline>
      <Text>
        {blocked
          ? `Release is blocked because ${blockingReasons.join('; ')}. When attached to a company-managed workflow transition, the validator enforces this exact fail-closed gate.`
          : 'All impact findings are non-critical, storage/integrity checks passed, and every required compliance item passes or is signed off for this change revision. This ECN may proceed to Approved for Manufacturing.'}
      </Text>
      <Text>
        Reference BOM (preset prototype dataset): Automotive ECU main board Rev B (includes baseline
        NRND EEPROM CAT24C256WI-GT3).
      </Text>

      {actionError && (
        <SectionMessage appearance="error" title="Action blocked">
          <Text>{actionError}</Text>
          <Button isDisabled={busy} onClick={load}>
            Reload latest state
          </Button>
        </SectionMessage>
      )}

      {data.storageWarning && (
        <SectionMessage appearance="warning" title="Storage / audit cache warning">
          <Text>{data.storageWarning}</Text>
        </SectionMessage>
      )}

      {(storageErrors.length > 0 || integrityErrors.length > 0) && (
        <SectionMessage appearance="error" title="Storage or record integrity error (gate fail-closed)">
          <Text>{[...storageErrors, ...integrityErrors].join(' | ')}</Text>
          {!actionError && (
            <Button isDisabled={busy} onClick={load}>
              Reload latest state
            </Button>
          )}
        </SectionMessage>
      )}

      {droppedChangeIds.length > 0 && (
        <SectionMessage appearance="error" title="Invalid component changes dropped (gate fail-closed)">
          <Text>
            {`Malformed or unknown component change entries were dropped (${droppedChangeIds.join(', ')}). The release gate stays blocked until a clean ECN scenario is applied.`}
          </Text>
        </SectionMessage>
      )}

      {!hasChangeData && (
        <SectionMessage appearance="information" title="No ECN scenario applied on this issue yet">
          <Text>
            No component changes are recorded on this issue yet, so risk is Not assessed (Risk N/A)
            and the release gate stays BLOCKED. Apply one of the preset ECU ECN scenarios below to
            evaluate blast radius and compliance gating against the reference ECU BOM.
          </Text>
        </SectionMessage>
      )}

      <Inline space="space.100" alignBlock="center">
        <Text>Industry profile:</Text>
        <Select
          options={[
            { label: 'Automotive (AEC-Q100 / ISO 26262)', value: 'automotive' },
            { label: 'Medical (IEC 60601)', value: 'medical' },
            { label: 'Consumer / IoT', value: 'consumer' },
          ]}
          value={ecn.profile}
          onChange={(v) =>
            v?.value &&
            act(() =>
              invoke('setProfile', {
                profile: v.value,
                ...expectedVersion,
              }),
            )
          }
        />
      </Inline>

      <Inline space="space.100">
        <Button
          isDisabled={busy}
          onClick={() => applyPreset('can')}
        >
          Apply preset: CAN transceiver swap
        </Button>
        <Button
          isDisabled={busy}
          onClick={() => applyPreset('ldo')}
        >
          Apply preset: LDO second-source
        </Button>
      </Inline>

      {hasChangeData && (
        <Stack space="space.100">
          <Heading size="small">Blast radius</Heading>
          <Text>
            {`Change rev #${ecn.changeRevision ?? 1} (${ecn.changeFingerprint ?? 'unversioned'}) · ${impact.changedComponentIds.length} component(s) changed · ${impact.affectedAssemblyIds.length} assembl${impact.affectedAssemblyIds.length === 1 ? 'y' : 'ies'} affected · ${impact.affectedDomains.length} engineering domain(s) impacted · ${impact.findings.length} finding(s) (${criticalFindings.length} critical)`}
          </Text>
          {affectedAssemblies && <Text>{`Affected assemblies: ${affectedAssemblies}`}</Text>}
          <Inline space="space.100" alignBlock="center">
            <Text>Impacted teams:</Text>
            {impact.affectedDomains.map((d) => (
              <Lozenge key={d} appearance="inprogress">
                {DOMAIN_LABEL[d] ?? d}
              </Lozenge>
            ))}
          </Inline>
          {(ecn.changes ?? []).map((change, i) => {
            const comp = componentById.get(change.componentId);
            const refdes = (refdesByComponent.get(change.componentId) ?? []).join(', ');
            return (
              <Box key={i} padding="space.100">
                <Text>
                  {`${refdes ? `${refdes} · ` : ''}${comp?.name ?? change.componentId}: ${comp?.mpn ?? '?'}${change.newMpn ? ` → ${change.newMpn}` : ''}`}
                </Text>
                <Text>{`Reason: ${change.reason}`}</Text>
              </Box>
            );
          })}
        </Stack>
      )}

      <Heading size="small">Impact findings</Heading>
      {impact.findings.length === 0 && (
        <Text>No ECN scenario applied yet. Apply a preset scenario above to compute impact findings.</Text>
      )}
      {findingsByDomain.map((f) => (
        <Box key={f.id} padding="space.100">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={LEVEL_APPEARANCE[f.level]}>{f.level.toUpperCase()}</Lozenge>
            <Lozenge appearance="default">{DOMAIN_LABEL[f.domain] ?? f.domain}</Lozenge>
            <Text>{f.title}</Text>
          </Inline>
          <Text>{f.detail}</Text>
        </Box>
      ))}

      <Heading size="small">Compliance checklist</Heading>
      <Text>
        {`${compliance.items.filter((i) => i.status === 'pass').length}/${compliance.items.length} items passing · ${compliance.blockingItemIds.length} blocking · Sign-offs bind to current change revision and invalidate automatically when the ECN changes.`}
      </Text>
      <Inline space="space.100" alignBlock="center">
        <Text>Your discipline (self-declared):</Text>
        <Select
          options={[
            { label: 'Select your discipline (recorded in audit trail)…', value: '' },
            { label: 'EMC / RF Regulatory Engineer (CISPR 25, FCC/CE)', value: 'emc-regulatory' },
            { label: 'Functional Safety Engineer (ISO 26262 ASIL)', value: 'functional-safety' },
            {
              label: 'Quality & Regulatory Assurance Lead (PPAP, IEC 60601, ISO 14971, DHF, UN38.3)',
              value: 'quality-regulatory',
            },
            {
              label: 'Chief Compliance Officer / Project Admin (Requires Jira Project Admin)',
              value: 'compliance-lead',
            },
          ]}
          value={approverRole}
          onChange={(v) => setApproverRole(v?.value ?? '')}
        />
      </Inline>
      {compliance.items.map((item) => {
        const signoff = signoffByRule.get(item.ruleId);
        const allowedRoles = (manualRuleRoles[item.ruleId] ?? [])
          .map((r) => roleLabels[r] ?? r)
          .join(' or ');
        return (
          <Box key={item.id} padding="space.100">
            <Inline space="space.100" alignBlock="center">
              <Lozenge appearance={STATUS_APPEARANCE[item.status]}>{item.status.toUpperCase()}</Lozenge>
              <Text>{item.label}</Text>
              {item.status === 'manual' && (
                <Button
                  isDisabled={busy || !hasChangeData}
                  onClick={() =>
                    act(() =>
                      invoke('confirmManualItem', {
                        ruleId: item.ruleId,
                        approverRole,
                        ...expectedVersion,
                      }),
                    )
                  }
                >
                  Confirm sign-off
                </Button>
              )}
              {item.status === 'pass' && signoff && (
                <Button
                  isDisabled={busy}
                  onClick={() =>
                    act(() =>
                      invoke('confirmManualItem', {
                        ruleId: item.ruleId,
                        revoke: true,
                        ...expectedVersion,
                      }),
                    )
                  }
                >
                  Revoke sign-off
                </Button>
              )}
            </Inline>
            <Text>{item.detail}</Text>
            {item.status === 'manual' && allowedRoles && (
              <Text>{`Suggested discipline: ${allowedRoles}. Your role is self-declared and recorded in the audit trail; Jira Edit + Transition/Resolve permission is verified.`}</Text>
            )}
            {item.status === 'pass' && signoff && (
              <Text>
                {`Signed off on rev #${signoff.changeRevision} (${signoff.changeFingerprint}) by ${signoff.accountId} as self-declared ${signoff.approverRoleLabel}.`}
              </Text>
            )}
          </Box>
        );
      })}

      <Heading size="small">Audit trail</Heading>
      <Text>
        {`This best-effort audit log retains the latest ${data.auditCap ?? 50} events on this issue. `}
        See the SpecGuard ECN Console for separate lock and commit proof retention.
      </Text>
      {(data.audit ?? []).length === 0 && <Text>No audit entries yet.</Text>}
      {(data.audit ?? []).map((entry, i) => (
        <Text key={i}>{formatAuditEntry(entry)}</Text>
      ))}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
