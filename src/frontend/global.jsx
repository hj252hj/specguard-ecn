import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  SectionMessage,
  Select,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';

function App() {
  const [projects, setProjects] = useState([]);
  const [projectKey, setProjectKey] = useState('ECU');
  const [seedResult, setSeedResult] = useState(null);
  const [seedError, setSeedError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    invoke('listProjects')
      .then((res) => {
        if (cancelled || !Array.isArray(res?.projects) || res.projects.length === 0) return;
        setProjects(res.projects);
        const ecu = res.projects.find((p) => p.key === 'ECU');
        const classic = res.projects.find((p) => !p.simplified && p.style !== 'next-gen');
        const preferred = ecu ?? classic ?? res.projects[0];
        if (preferred?.key) setProjectKey(preferred.key);
      })
      .catch(() => {
        // Keep default 'ECU' fallback if project listing is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const seed = async () => {
    setBusy(true);
    setSeedError(null);
    setSeedResult(null);
    try {
      const result = await invoke('seedDemoIssues', { projectKey });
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
  const pending = seedResult?.pending ?? [];
  const warnings = seedResult?.warnings ?? [];
  const projectOptions =
    projects.length > 0
      ? projects.map((p) => ({
          label: `${p.key} — ${p.name} (${p.simplified || p.style === 'next-gen' ? 'team-managed: panel + Rovo only' : 'company-managed: supports workflow validator'})`,
          value: p.key,
        }))
      : [{ label: 'ECU (create a company-managed project with key ECU)', value: 'ECU' }];

  return (
    <Stack space="space.200">
      <Heading size="large">SpecGuard ECN Console</Heading>
      <Text>
        SpecGuard ECN is a preset-data-driven functional prototype for Jira. It uses one reference
        automotive ECU BOM to evaluate two preset changes, a CAN transceiver swap and an LDO
        second-source change. It does not support PLM/CSV BOM imports or free-form component changes.
        You can compare Automotive, Medical and Consumer / IoT checks, test a workflow release gate
        and create Jira tasks for impacted teams.
      </Text>

      <SectionMessage appearance="information" title="Evaluating SpecGuard? Start here">
        <Text>
          1. Use a company-managed Jira project (e.g. key ECU) if you want to test hard workflow
          transition blocking. Before testing transitions, open Project settings → Workflows → Edit,
          attach the validator &quot;SpecGuard manufacturing release gate&quot; to your release
          transition (e.g. → Done / Approved for Manufacturing), and click Publish Draft (Jira does
          not auto-attach workflow validators on install, and Jira Cloud only exposes custom
          validators in company-managed workflows; the issue panel and Rovo work in all projects).
        </Text>
        <Text>
          2. Select your target project below and click Seed Automotive ECU Demo Data to create two
          pre-loaded ECN issues. Open either issue to check its score and try the next step immediately.
        </Text>
        <Text>
          3. Open the CAN transceiver swap issue: BLOCKED at Risk 100/100 across every profile (4
          critical findings including AEC-Q100 loss and a 3.3V→1.8V conflict on CAN_TXD). Attempt
          the release transition — the published workflow validator refuses.
        </Text>
        <Text>
          4. Open the LDO second-source issue (Risk 30/100: Package footprint + power-stage EMC
          re-test findings, 0 criticals): under default Automotive it stays BLOCKED due to the
          baseline NRND EEPROM (CAT24C256WI-GT3 lacks AEC-Q100 and automotive temperature grade).
          Switch profile to Consumer / IoT, select role &quot;EMC / RF Regulatory Engineer&quot;,
          confirm FCC / CE, and watch the gate turn READY (and pass the workflow transition).
        </Text>
        <Text>
          5. Open Rovo Chat, select SpecGuard ECN Co-pilot, verify readiness on the exact issue key,
          and confirm the target issue to create linked sync tasks for impacted teams.
        </Text>
      </SectionMessage>

      <Inline space="space.100" alignBlock="center">
        <Text>Target project:</Text>
        <Select
          options={projectOptions}
          value={projectKey}
          onChange={(v) => v?.value && setProjectKey(v.value)}
        />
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
            Check the project for existing issues before retrying. Ensure the selected project exists (preferably a
            company-managed project) and that your account has permission to create issues in it.
          </Text>
        </SectionMessage>
      )}

      {pending.length > 0 && (
        <SectionMessage appearance="warning" title="Issues created, verify ECN status first">
          {pending.map((item) => (
            <Text key={item.issueKey}>{`${item.issueKey} (${item.status}) - ${item.message}`}</Text>
          ))}
        </SectionMessage>
      )}

      {seedResult && warnings.length > 0 && (
        <SectionMessage appearance="warning" title="Seeded with storage warnings">
          {warnings.map((w, i) => (
            <Text key={i}>{w}</Text>
          ))}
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
          {pending.length === 0 && failures.every((f) => !f.issueKey) && (
            <Text>
              Select an accessible project and verify create-issue permission before retrying.
            </Text>
          )}
        </SectionMessage>
      )}

      {seedResult && created.length > 0 && failures.length === 0 && pending.length === 0 && (
        <SectionMessage appearance="success" title="Demo data seeded">
          <Text>
            {`Open ${created.join(' or ')} and expand the SpecGuard ECN panel to inspect the pre-loaded blast radius and release gate.`}
          </Text>
        </SectionMessage>
      )}

      <Heading size="medium">What to expect</Heading>
      <Box padding="space.100">
        <Text>
          CAN transceiver shortage swap → BLOCKED in Automotive, Medical and Consumer / IoT, Risk
          100/100 (CRITICAL). Findings: AEC-Q100 qualification lost, 3.3V→1.8V logic-domain conflict
          on CAN_TXD, automotive temperature grade lost, CISPR 25 / EMC re-test required, supply
          range narrowed. Impacted teams: Compliance, PCB Layout, Firmware, EMC Lab, Test &amp;
          Validation.
        </Text>
        <Text>
          LDO second-source → Risk 30/100 (Package footprint change + power-stage EMC re-test, 0
          critical findings; impacted teams: PCB Layout, EMC Lab). Under Automotive it remains
          BLOCKED because the baseline ECU BOM carries an unqualified NRND EEPROM (CAT24C256WI-GT3).
          Switching to Consumer / IoT and confirming FCC / CE as EMC / RF Regulatory Engineer
          transitions the gate to READY.
        </Text>
        <Text>
          Empty / unseeded issues → BLOCKED with Risk N/A (Not assessed) until a preset ECN scenario
          is applied. Re-applying or changing an ECN scenario increments the change revision and
          automatically invalidates prior manual sign-offs.
        </Text>
      </Box>

      <Heading size="medium">How the gate works</Heading>
      <Box padding="space.100">
        <Text>
          1. Attach &quot;SpecGuard manufacturing release gate&quot; to the release transition of a
          company-managed project workflow and publish the workflow draft.
        </Text>
        <Text>
          2. Seed demo issues or apply a preset ECN scenario on an issue against the reference ECU
          BOM.
        </Text>
        <Text>
          3. The deterministic engine computes affected assemblies, impacted domains, findings and
          compliance status; the panel, workflow validator and Rovo verifyComplianceReadiness share
          one unified fail-closed gate function.
        </Text>
        <Text>
          4. Reviewers select a self-declared discipline role. SpecGuard verifies only their Jira
          permissions and records the attested role, account, revision and fingerprint at sign-off.
        </Text>
        <Text>
          5. Confirm the source issue in Rovo to create and link sync tasks. You need Edit Issues
          on that issue and Create Issues in its project. Repeating the request reuses tasks
          already recorded for that revision.
        </Text>
      </Box>

      <Heading size="medium">Try the Rovo Co-pilot</Heading>
      <Box padding="space.100">
        <Text>Open Rovo Chat on a seeded issue and ask (using that issue&apos;s real key):</Text>
        <Text>&ldquo;Analyse the impact of this ECN and tell me which teams are affected&rdquo;</Text>
        <Text>&ldquo;Is this change ready for manufacturing release?&rdquo;</Text>
        <Text>
          &ldquo;Create sync tasks for every impacted team on [ISSUE-KEY]&rdquo; — confirms the
          target ECN issue, creates Jira tasks with acceptance criteria, and verifies issue-link
          status per task.
        </Text>
      </Box>

      <Heading size="medium">Data handling, storage consistency &amp; zero egress</Heading>
      <Box padding="space.100">
        <Text>
          Jira issue properties hold the ECN (specguard-ecn, 32 KB limit) and a best-effort audit
          log (specguard-audit) capped at 50 events per issue. Forge KVS holds locks, commit proofs
          and best-effort copies. Primary storage and integrity errors block release.
          SpecGuard makes no external API or Forge LLM calls. No BOM or issue data leaves Atlassian Cloud.
        </Text>
        <Text>
          Each edit or dispatch that acquires a lock adds one permanent slot, even on failure.
          A gap could hide a live lock. New release markers expire after 10 minutes. Forge may
          take another 48 hours to remove them. Older markers without a TTL remain.
        </Text>
        <Text>
          A verified save keeps four current proofs and tries to remove the previous verified
          marker, seal, receipt and confirmation. Cleanup requires both saves to use numbered
          locks. Older or incomplete proofs, unresolved intents, abort records and up to four
          proofs per missed cleanup can remain indefinitely.
        </Text>
      </Box>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
