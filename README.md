# SpecGuard ECN

Hardware engineering-change (ECN) compliance guardrail for Jira Cloud, built on
Atlassian Forge for Codegeist 2026 (*Apps for Specialized Industries* + *Rovo*).

> **Prototype scope**: This release is a **preset-data-driven functional prototype**. It evaluates two representative component-substitution scenarios against a reference automotive ECU BOM (`DEMO_BOM`) across built-in industry compliance profiles. Custom PLM/CSV BOM ingestion and free-form component-change entry are planned roadmap items.

## The problem

A shortage-driven component substitution looks harmless on a spreadsheet. In
reality it can drop a logic rail from 3.3V to 1.8V on a shared net, lose
AEC-Q100 qualification, downgrade temperature ratings, and require EMC
re-testing — while firmware, PCB layout, the EMC lab, and compliance never hear
about it until boards fail in manufacturing.

## What SpecGuard does

1. **Deterministic BOM blast-radius analysis** — traverses assembly containment
   and net connectivity on the reference ECU BOM to compute affected
   assemblies, impacted engineering domains, severity-ranked findings
   (logic-level conflicts on shared nets, bus-address changes, package footprint
   changes, qualification losses, lifecycle traps, EMC re-test triggers), and a
   reproducible 0–100 risk score.
2. **Unified fail-closed manufacturing release gate** — the issue panel, Jira
   workflow validator, and Rovo `verifyComplianceReadiness` action share one
   gate function (`evaluateReleaseGate`). Release is blocked whenever change
   data is missing, storage or record-integrity checks fail, invalid change
   entries were dropped, critical impact findings remain open, or profile
   compliance items (`automotive`, `medical`, `consumer`) are blocking.
3. **Self-declared (attested), revision-bound sign-offs** — manual compliance
   sign-offs verify the invoking user's Jira issue permissions
   (`/rest/api/3/mypermissions`: `EDIT_ISSUES` plus a release-authority
   permission such as `TRANSITION_ISSUES` / `RESOLVE_ISSUES`), record the
   approver's self-declared discipline role (e.g. EMC / RF Regulatory Engineer
   for `FCC / CE` and `CISPR 25`; Functional Safety Engineer for `ISO 26262
   ASIL`) alongside the Jira `accountId` in the audit trail, bind to the
   current change-revision fingerprint, and automatically invalidate if the
   engineering change is modified. Roles are **attested, not
   organization-verified**: SpecGuard cannot confirm a user's actual job title
   from Jira, so teams must enforce real discipline assignments through their
   own Jira permission schemes and review process.
4. **Target-safe Rovo Co-pilot & cross-team dispatch** — read-only actions
   explicitly display both `requestedIssueKey` and `targetIssueKey`, while the
   write action (`generateDownstreamTasks`) never auto-switches target issues
   without confirmation and reports task-creation status and `issueLink` HTTP
   status separately.
5. **Primary issue-property storage & rolling 50-event audit log** —
   authoritative ECN state lives in Jira issue properties (`specguard-ecn`,
   32 KB budget) with Forge KVS as a best-effort secondary cache; the panel's
   audit trail (`specguard-audit`) is a best-effort rolling operational log
   retaining the most recent 50 events per issue.

All deterministic analysis runs on Atlassian (`Runs on Atlassian`, zero
external data egress, zero Forge LLM calls). See [PRIVACY.md](./PRIVACY.md)
for full data-handling details.

## Try it (judges — primary end-to-end path)

1. **Install & create/pick a company-managed project**: Install SpecGuard ECN
   into a Jira Cloud site via the installation link, and ensure you have a
   **company-managed** Jira project (e.g. project key `ECU`) if you want to
   test hard workflow transition blocking.
2. **Attach and publish the workflow validator (required before testing
   transitions)**:
   - Jira Cloud never auto-attaches workflow validators upon app installation,
     and Jira Cloud only exposes custom workflow validators in
     **company-managed** project workflow editors (team-managed projects do not
     expose custom workflow validators in Jira Cloud, though the SpecGuard
     issue panel and Rovo tools work in both project types).
   - Go to **Project settings → Workflows → Edit workflow**, select your
     release transition (e.g. `→ Done` or `→ Approved for Manufacturing`), add
     validator **SpecGuard manufacturing release gate**, and click **Publish
     Draft**.
3. **Seed preset demo issues**: Open **Apps → SpecGuard ECN Console**, select
   your target project (defaults to `ECU` or your site's company-managed
   project), and click **Seed Automotive ECU Demo Data** to create two
   pre-loaded ECN issues.
4. **Verify hard blocking on the CAN transceiver swap (`Risk 100/100`)**: Open
   the seeded CAN swap issue and expand the **SpecGuard ECN** panel. The gate
   reads **`BLOCKED`** (`Risk 100/100`, 4 critical findings). Attempt the
   release transition — the published workflow validator refuses with itemized
   reasons. Even switching to `Consumer / IoT` and signing off manual items
   keeps all three surfaces (Panel, Validator, Rovo) **`BLOCKED`** due to the 4
   critical impact findings.
5. **Verify profile-dependent release on the LDO second-source (`Risk 30/100`,
   Package + EMC)**: Open the seeded LDO issue:
   - Findings show **Package footprint change + power-stage EMC re-test** (0
     criticals, `Risk 30/100`; impacted teams: PCB Layout, EMC Lab).
   - Under default **Automotive**, the gate remains **`BLOCKED`** (even after
     signing off manual items) because the baseline ECU BOM contains an
     unqualified NRND EEPROM (`CAT24C256WI-GT3` fails AEC-Q100 and automotive
     temperature grade).
   - Switch **Industry profile** to **Consumer / IoT**, select **Approver role:
     EMC / RF Regulatory Engineer**, and click **Confirm sign-off** on **FCC /
     CE**. All three surfaces transition to **`READY`** and the workflow
     transition succeeds.
   - Click **Apply preset: LDO second-source** again to simulate a new change
     revision: notice `Change rev #2` invalidates prior sign-offs and returns
     the gate to **`BLOCKED`**.
   - Open any blank unseeded Jira issue: the panel displays **`BLOCKED`**,
     **`Risk N/A`**, and grey **`Not assessed`** (never `0/100` or green).
6. **Test Rovo Co-pilot**: Open Rovo Chat, pick **SpecGuard ECN Co-pilot**, ask
   about impact and release readiness on the issue's real key, then confirm the
   target issue key to run *Create sync tasks for every impacted team*.

## Development

```bash
npm test            # builds TypeScript engine (dist/) + runs engine & backend tests (48 tests)
npm run lint:forge  # forge lint validation
npm run deploy      # build + deploy to development
npm run deploy:prod # build + deploy to production
```

Layout:

- `src/engine/` — pure TypeScript deterministic engine (BOM graph, compliance
  rules, downstream task specs, preset ECU seed dataset).
- `src/index.js` — Forge backend: unified fail-closed release gate, role &
  revision-bound sign-offs, UI resolvers, workflow validator, Rovo/MCP actions.
- `src/frontend/` — UI Kit (`@forge/react`) issue panel and global console.
- `manifest.yml` — modules: `jira:issuePanel`, `jira:globalPage`,
  `jira:workflowValidator`, `rovo:agent`, `action` ×3, `rovo:mcp`.
- `PRIVACY.md` — privacy and data-handling specification.
