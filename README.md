# SpecGuard ECN

Hardware engineering-change (ECN) compliance guardrail for Jira, built on
Atlassian Forge for Codegeist 2026 (Apps for Specialized Industries).

## The problem

A shortage-driven component substitution looks harmless on a spreadsheet.
In reality it can drop a logic rail from 3.3V to 1.8V, lose AEC-Q100
qualification, change an I2C address, and invalidate EMC certification —
while firmware, PCB layout, the EMC lab and compliance never hear about
it until a production run is scrapped.

## What SpecGuard does

1. **BOM blast-radius analysis** — a deterministic graph engine computes
   affected assemblies, impacted engineering domains and findings
   (logic-level conflicts on shared nets, bus-address changes, package
   changes, qualification losses, lifecycle traps) with a 0–100 risk score.
2. **Industry compliance gate** — the post-change BOM is checked against
   automotive (AEC-Q100 / ISO 26262), medical (IEC 60601) and consumer
   profiles. A Jira workflow validator hard-blocks manufacturing-release
   transitions while critical findings are open.
3. **Cross-team dispatch** — the SpecGuard ECN Co-pilot (Rovo agent + MCP
   tools) creates linked sync tasks with acceptance criteria for every
   impacted team.
4. **Audit trail** — every sign-off and state change is recorded on the
   issue (Jira issue property, mirrored to Forge KVS), so the panel,
   the workflow validator and the Rovo agent all read the same record.

All analysis runs on Atlassian (Runs on Atlassian, zero data egress).
No Forge LLM is used anywhere; AI reasoning is provided by Rovo, whose
credits are billed to the installing site, keeping the developer bill $0.

## Try it (judges)

1. Install the app into a Jira site using the installation link.
2. Open **Apps → SpecGuard ECN Console** and click
   **Seed Automotive ECU Demo Data**. The seed creates two Task issues in
   the current project (project key `ECU` by default) and reports success
   or the exact Jira error inline — make sure that project exists and you
   can create issues in it.
3. Open the seeded CAN transceiver ECN issue and expand the
   **SpecGuard ECN** panel: the release gate is BLOCKED with critical
   findings. Try transitioning the issue to Approved — the workflow
   validator refuses.
4. Open Rovo Chat, pick **SpecGuard ECN Co-pilot**, and ask it to analyse
   the impact and dispatch sync tasks.
5. Confirm the manual checklist items (ASIL, PPAP, CISPR 25) in the panel
   and watch the gate state update. The LDO second-source demo shows a
   change that passes with layout actions only.

### Attaching the release-gate validator

Add **SpecGuard manufacturing release gate** to the release transition
(e.g. → Done / Approved for Manufacturing) in the workflow editor.
Forge workflow validators are only exposed in **company-managed**
(classic) projects — the team-managed workflow editor does not list
custom validators, which is a Forge platform limitation. Use a
company-managed project to evaluate the hard gate; the panel and Rovo
actions work in any project type. Issues without recorded component
changes are blocked with an explicit "no change data" message rather
than passing silently.

## Development

```bash
npm run build:engine
npm test            # engine + backend smoke tests (node --test)
forge deploy        # build + deploy to development
forge install --demo-site
forge tunnel
```

Layout:

- `src/engine/` — pure TypeScript engine (BOM graph, compliance rules,
  task generation, seed data). Fully unit-tested, no Forge imports.
- `src/index.js` — Forge backend: UI resolvers, workflow validator,
  Rovo/MCP action handlers.
- `src/frontend/` — UI Kit (`@forge/react`) issue panel and global page.
- `manifest.yml` — modules: `jira:issuePanel`, `jira:globalPage`,
  `jira:workflowValidator`, `rovo:agent`, `action` ×3, `rovo:mcp`.

## Status

Submitted to Codegeist 2026 (editable until the official close).
39 unit tests pass (`npm test`). Personal hard deadline:
2026-12-21 22:00 (UTC+8); official deadline 2026-12-23 04:00 (UTC+8).
