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
  const [busy, setBusy] = useState(false);

  const load = async () => setData(await invoke('getAssessment'));

  useEffect(() => {
    load();
  }, []);

  const act = async (fn) => {
    setBusy(true);
    try {
      const result = await fn();
      setData((prev) => ({ ...prev, ...result }));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <Text>Loading SpecGuard assessment…</Text>;

  const { impact, compliance, ecn } = data;
  const blocked = !compliance.releaseReady || impact.findings.some((f) => f.level === 'critical');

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

      {blocked && (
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
