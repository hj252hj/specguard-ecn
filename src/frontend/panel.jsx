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
  const blocked = !hasChangeData || !compliance.releaseReady || impact.findings.some((f) => f.level === 'critical');

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Heading size="medium">Manufacturing release gate</Heading>
        <Lozenge appearance={blocked ? 'removed' : 'success'}>
          {blocked ? 'BLOCKED' : 'READY'}
        </Lozenge>
        <Badge>{`Risk ${impact.riskScore}/100`}</Badge>
        <Lozenge appearance={LEVEL_APPEARANCE[impact.overallRisk]}>
          {impact.overallRisk.toUpperCase()}
        </Lozenge>
      </Inline>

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

      {blocked && hasChangeData && (
        <SectionMessage appearance="error" title="Release is blocked">
          <Text>
            Critical findings or open compliance items must be resolved before this ECN can move
            to Approved for Manufacturing. The workflow validator enforces the same gate.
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

      <Heading size="small">Impact findings</Heading>
      {impact.findings.length === 0 && <Text>No changes recorded yet. Apply a demo change or record an ECN change to run the analysis.</Text>}
      {impact.findings.map((f) => (
        <Box key={f.id} padding="space.100">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={LEVEL_APPEARANCE[f.level]}>{f.level.toUpperCase()}</Lozenge>
            <Text>{f.title}</Text>
          </Inline>
          <Text>{f.detail}</Text>
        </Box>
      ))}

      <Heading size="small">Compliance checklist</Heading>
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
