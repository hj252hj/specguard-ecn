# SpecGuard ECN — Privacy & Data Handling Policy

Last updated: 2026-12-14

## 1. Overview & Prototype Scope

SpecGuard ECN is an Atlassian Forge application for Jira Cloud built as a preset-data-driven functional prototype for hardware engineering-change (ECN) blast-radius analysis and manufacturing compliance gating. The current release evaluates preset component-substitution scenarios against a reference automotive ECU bill of materials (BOM) and built-in industry compliance profiles (Automotive, Medical, Consumer / IoT). Free-form PLM/CSV BOM ingestion is not active in this prototype release.

## 2. Data Processed and Stored

SpecGuard ECN operates strictly within your Jira Cloud site using the permissions declared in `manifest.yml` (`read:jira-work`, `write:jira-work`, `storage:app`):

- **Primary ECN State (`Jira Issue Property: specguard-ecn`)**: Stores the reference BOM snapshot, active component-change scenario, selected compliance profile, change-revision fingerprint, and version-bound manual sign-off metadata on the Jira issue itself (subject to Jira's 32 KB issue-property limit).
- **Rolling Operational Audit Log (`Jira Issue Property: specguard-audit`)**: Records a best-effort rolling history of the **most recent 50 SpecGuard events per issue** (profile switches, change applications, sign-off confirmations/revocations, and downstream task dispatches), including timestamp, action type, attested engineering role, and the invoking Jira `accountId`. It is designed for issue-level operational visibility rather than unbounded archival compliance storage.
- **Secondary Cache (`Forge KVS: storage:app`)**: Mirrors `ecn:<issueKey>` and `audit:<issueKey>` on a best-effort basis for same-partition cache and legacy-record migration. The Jira issue property remains the authoritative source of truth.
- **Jira Work & Permission Metadata**: Reads project metadata, issue keys, summaries, labels, link types, and the invoking user's issue-level permissions (`/rest/api/3/mypermissions`) to enforce fail-closed authorization. Creates demo issues or linked downstream sync tasks only when explicitly invoked by a user in the SpecGuard ECN Console or after target-issue confirmation in Rovo.

SpecGuard ECN does **not** collect email addresses, passwords, payment details, telemetry, or external analytics.

## 3. Zero External Data Egress & AI Processing

- **Runs on Atlassian (Zero Egress)**: SpecGuard ECN declares **no** external network permissions (`external.fetch` is empty). All BOM traversal, risk scoring, compliance evaluation, and workflow validation execute deterministically inside Atlassian-hosted Forge functions. No customer data leaves Atlassian Cloud.
- **No External or Forge LLM Calls**: The backend makes zero Forge LLM or third-party AI API calls. When users interact with the optional **SpecGuard ECN Co-pilot** Rovo agent or MCP tools, prompts and tool outputs are processed solely by Atlassian Rovo under the host organization's Atlassian Cloud terms.

## 4. Data Retention and Deletion

- **Issue Properties**: Stored directly on the corresponding Jira issues and deleted by Jira Cloud when the host issue or project is deleted.
- **Audit Log Retention**: Automatically truncated to the latest 50 entries per issue on write.
- **App Uninstallation**: Uninstalling SpecGuard ECN revokes all app scopes immediately; Forge KVS data is purged in accordance with Atlassian Forge platform data-retention rules.
