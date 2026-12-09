import React, { useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  SectionMessage,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

function App() {
  const [seedResult, setSeedResult] = useState(null);
  const [seedError, setSeedError] = useState(null);
  const [busy, setBusy] = useState(false);

  const seed = async () => {
    setBusy(true);
    setSeedError(null);
    setSeedResult(null);
    try {
      const result = await invoke('seedDemoIssues');
      if (result?.error) {
        setSeedError(result.error);
        return;
      }
      setSeedResult(result);
    } catch (err) {
      setSeedError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const created = seedResult?.created ?? [];
  const failures = seedResult?.failures ?? [];

  return (
    <Stack space="space.200">
      <Heading size="large">SpecGuard ECN Console</Heading>
      <Text>
        SpecGuard turns hardware engineering changes into a manufacturing release gate: it computes
        the BOM blast radius of every component substitution, checks the post-change BOM against
        industry compliance profiles (AEC-Q100 / ISO 26262, IEC 60601, RoHS / REACH), blocks
        release transitions while critical findings are open, and dispatches sync tasks to every
        impacted team. All analysis runs on Atlassian with zero data egress.
      </Text>

      <SectionMessage appearance="information" title="Evaluating SpecGuard? Start here">
        <Text>
          Click the seed button to create two realistic automotive ECU change requests: a
          shortage-driven CAN transceiver swap that must be blocked, and a benign LDO
          second-source that should pass with layout actions only. Then open either issue and
          expand the SpecGuard ECN panel.
        </Text>
      </SectionMessage>

      <Inline space="space.100" alignBlock="center">
        <Button appearance="primary" isDisabled={busy} onClick={seed}>
          {busy ? 'Seeding…' : 'Seed Automotive ECU Demo Data'}
        </Button>
        {seedResult && created.length > 0 && (
          <Text>{`Created in ${seedResult.projectKey}: ${created.join(', ')}`}</Text>
        )}
      </Inline>

      {seedError && (
        <SectionMessage appearance="error" title="Seeding failed">
          <Text>{seedError}</Text>
          <Text>
            No demo issues were created. Check that the target project exists and that you can
            create Task issues in it, then try again.
          </Text>
        </SectionMessage>
      )}

      {seedResult && failures.length > 0 && (
        <SectionMessage
          appearance={created.length > 0 ? 'warning' : 'error'}
          title={created.length > 0 ? 'Seeding partially failed' : 'Seeding failed'}
        >
          {failures.map((f, i) => (
            <Text key={i}>{`${f.summary} — ${f.error}`}</Text>
          ))}
          <Text>
            The seed creates Task issues in the current project (ECU by default). If Jira rejected
            the issue type or project, create the project first or check your create-issue
            permission, then seed again.
          </Text>
        </SectionMessage>
      )}

      {seedResult && created.length > 0 && failures.length === 0 && (
        <SectionMessage appearance="success" title="Demo data seeded">
          <Text>
            {`Open ${created.join(' or ')} and expand the SpecGuard ECN panel to see the blast radius and the release gate.`}
          </Text>
        </SectionMessage>
      )}

      <Heading size="medium">How the gate works</Heading>
      <Box padding="space.100">
        <Text>1. Record a component change on an ECN issue (or apply a demo change).</Text>
        <Text>2. The deterministic engine computes affected assemblies, impacted domains and findings.</Text>
        <Text>3. The compliance checklist evaluates the post-change BOM against the selected industry profile.</Text>
        <Text>4. The workflow validator blocks Approved-for-Manufacturing transitions until the gate is green.</Text>
        <Text>5. Ask the SpecGuard ECN Co-pilot in Rovo Chat to dispatch sync tasks to every impacted team.</Text>
      </Box>

      <Heading size="medium">Compliance profiles</Heading>
      <Box padding="space.100">
        <Text>Automotive: AEC-Q100, automotive temperature grade, RoHS, REACH, ISO 26262 ASIL sign-off, PPAP notification, CISPR 25 EMC re-test.</Text>
        <Text>Medical: RoHS, REACH, industrial temperature grade, IEC 60601-1 safety re-evaluation, ISO 14971 risk file, DHF traceability.</Text>
        <Text>Consumer / IoT: RoHS, REACH, lifecycle, FCC/CE certificate validity, battery UN38.3 evidence.</Text>
      </Box>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
