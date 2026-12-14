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

1. Install the app into a Jira Cloud site using the [installation link](https://developer.atlassian.com/console/install/52d6ad03-32b9-44e9-9b9e-01f13d88d5ca?signature=AYABeDnV%2FBhi3vF6q0jKoMoR96AAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBijLmbhMa8wr2z5vcLMnytwAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDITqKUy3LzM1lI8ZhAIBEIA7aPTGGzH3PWomqhCOa5EXwNI2xj0%2Bbu%2B6AvObVWJ6tAMxvEfkbatBxgNinpwvX53gSACV3%2BbFBUE0EpIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgEGicFQdYUXIr9z8ccABaAxAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMUWad8YhIpTm33ibUAgEQgDvifDmDBoxc%2BWmyRyWo%2BSQYVI98mFRJGlDLOPtntqSVA96kJJLFBAWuKVXCLbMD2TF5XoGfuiUM%2BBR3EwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATDNDcc73LUQUv%2BY3YgsS1YAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyh1JKZ0NXKnVLyuMECARCAO1m3T13QhaA4%2Ffs9KQyEAs%2FnDF6m%2BjsOoEChK60VuRv9QVr%2BOslM%2F3OpzYZ2Qag52eYIEH5SS345r0EGAgAAAAAMAAAQAAAAAAAAAAAAAAAAAG8o0zYlD8qgwu%2BZGKGy43f%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIlpkriKPPQ9j5kdhJ9XP4aokbA%2FLEd4aJK6%2FvniQCbZVy%2FR0vscIxaZttCfzOlSSwG5XT0PK2utuK8UY8qkxeIqvA%3D&product=jira) (site admin required; no payment). Make sure the site has a project with key `ECU` (create one if needed).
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
   and watch the gate state update. The LDO second-source demo has no
   critical findings: switch Industry profile to Consumer/IoT and confirm
   the manual item to see READY (under the default Automotive profile it
   stays BLOCKED because the baseline BOM EEPROM lacks AEC-Q100).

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
