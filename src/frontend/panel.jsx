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

function riskBand(score) {
  if (score >= 75) return { label: 'Severe release risk', appearance: 'removed' };
  if (score >= 40) return { label: 'Elevated release risk', appearance: 'inprogress' };
  if (score > 0) return { label: 'Low release risk', appearance: 'default' };
  return { label: 'No release risk detected', appearance: 'success' };
}

function App() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoadError(null);
    try {
      const result = await invoke('getAssessment');
      if (result?.error) {
        setLoadError(result.error);
        return;
      }
      setData(result);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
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
        return;
      }
      setData((prev) => ({ ...prev, ...result }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
            The release gate stays closed while the panel cannot load. Retry, and if the error
            persists, check the app logs (forge logs) for this issue.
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
  const hasChangeData = data.hasChangeData ?? (ecn.changes?.length ?? 0) > 0;
  const criticalFindings = impact.findings.filter((f) => f.level === 'critical');
  const blocked = !hasChangeData || !compliance.releaseReady || criticalFindings.length > 0;
  const band = riskBand(impact.riskScore);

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

  const blockingReasons = [];
  if (!hasChangeData) blockingReasons.push('no component changes recorded on this issue yet');
  if (criticalFindings.length > 0)
    blockingReasons.push(`${criticalFindings.length} critical impact finding(s) open`);
  if (!compliance.releaseReady)
    blockingReasons.push(`${compliance.blockingItemIds.length} compliance item(s) blocking release`);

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
        <Badge>{`Risk ${impact.riskScore}/100`}</Badge>
        <Lozenge appearance={band.appearance}>{band.label}</Lozenge>
      </Inline>
      <Text>
        {blocked
          ? `Release is blocked because ${blockingReasons.join('; ')}. The workflow validator enforces the same gate on release transitions.`
          : 'All impact findings are non-critical and every compliance item passes or is signed off. This ECN may proceed to Approved for Manufacturing.'}
      </Text>

      {actionError && (
        <SectionMessage appearance="error" title="Action failed">
          <Text>{actionError}</Text>
        </SectionMessage>
      )}

      {!hasChangeData && (
        <SectionMessage appearance="information" title="No change data on this issue yet">
          <Text>
            This issue has no recorded component changes, so there is no blast radius to evaluate
            and the release gate stays blocked. Apply one of the demo changes below (or record the
            real ECN change) to run the analysis. The compliance checklist still evaluates the
            baseline BOM.
          </Text>
        </SectionMessage>
      )}

      {(data.droppedChangeIds ?? []).length > 0 && (
        <SectionMessage appearance="warning" title="Some stored changes were ignored">
          <Text>
            {`Change entries for unknown components were dropped during evaluation: ${data.droppedChangeIds.join(', ')}. Re-record those changes against the current BOM.`}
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
          onChange={(v) => act(() => invoke('setProfile', { profile: v.value }))}
        />
      </Inline>

      <Inline space="space.100">
        <Button isDisabled={busy} onClick={() => act(() => invoke('applyDemoChange', { variant: 'can' }))}>
          Apply demo: CAN transceiver swap
        </Button>
        <Button isDisabled={busy} onClick={() => act(() => invoke('applyDemoChange', { variant: 'ldo' }))}>
          Apply demo: LDO second-source
        </Button>
      </Inline>

      {hasChangeData && (
        <Stack space="space.100">
          <Heading size="small">Blast radius</Heading>
          <Text>
            {`${impact.changedComponentIds.length} component(s) changed · ${impact.affectedAssemblyIds.length} assembl${impact.affectedAssemblyIds.length === 1 ? 'y' : 'ies'} affected · ${impact.affectedDomains.length} engineering domain(s) impacted · ${impact.findings.length} finding(s) (${criticalFindings.length} critical)`}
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
      {impact.findings.length === 0 && <Text>No changes recorded yet. Apply a demo change or record an ECN change to run the analysis.</Text>}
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
        {`${compliance.items.filter((i) => i.status === 'pass').length}/${compliance.items.length} items passing · ${compliance.blockingItemIds.length} blocking`}
      </Text>
      {compliance.items.map((item) => (
        <Box key={item.id} padding="space.100">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={STATUS_APPEARANCE[item.status]}>{item.status.toUpperCase()}</Lozenge>
            <Text>{item.label}</Text>
            {item.status === 'manual' && (
              <Button
                isDisabled={busy}
                onClick={() => act(() => invoke('confirmManualItem', { ruleId: item.ruleId }))}
              >
                Confirm sign-off
              </Button>
            )}
          </Inline>
          <Text>{item.detail}</Text>
        </Box>
      ))}

      <Heading size="small">Audit trail</Heading>
      {(data.audit ?? []).length === 0 && <Text>No audit entries yet.</Text>}
      {(data.audit ?? []).map((entry, i) => (
        <Text key={i}>{`${entry.at} — ${entry.action}${entry.ruleId ? ` (${entry.ruleId})` : ''}`}</Text>
      ))}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
