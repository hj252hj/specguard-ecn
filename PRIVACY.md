# SpecGuard ECN — Privacy & Data Handling Policy

Last updated: 2026-12-16

## 1. Overview & Prototype Scope

SpecGuard ECN is an Atlassian Forge application for Jira Cloud built as a preset-data-driven functional prototype for hardware engineering-change (ECN) blast-radius analysis and manufacturing compliance gating. The current release evaluates preset component-substitution scenarios against a reference automotive ECU bill of materials (BOM) and built-in industry compliance profiles (Automotive, Medical, Consumer / IoT). Free-form PLM/CSV BOM ingestion is not active in this prototype release.

## 2. Data Processed and Stored

SpecGuard ECN operates strictly within your Jira Cloud site using the permissions declared in `manifest.yml` (`read:jira-work`, `write:jira-work`, `storage:app`):

- **Primary ECN State, Commit Fence & Abort History (`Jira Issue Properties: specguard-ecn, specguard-fence, specguard-abort`)**: Stores the reference BOM snapshot, active component-change scenario, selected compliance profile, canonicalized change-revision fingerprint, version-bound manual sign-off metadata, commit fence (`committed`, `changeRevision`, `changeFingerprint`, `stateVersion`, `writeToken`, `stateDigest`), and a rolling Jira issue-property abort list retaining up to the **latest 200 aborted write tokens** per issue (`ABORT_TOKEN_CAP = 200`, subject to Jira's 32 KB issue-property limit).
- **Rolling Operational Audit Log (`Jira Issue Property: specguard-audit`)**: Records a best-effort rolling history of the **most recent 50 SpecGuard events per issue** (profile switches, change applications, sign-off confirmations/revocations, and downstream task dispatches), including timestamp, action type, attested engineering role, and the invoking Jira `accountId`. It is designed for issue-level operational visibility rather than unbounded archival compliance storage.
- **Forge KVS storage** (`storage:app`) mirrors `ecn:<issueKey>` and `audit:<issueKey>` on a best-effort basis. A mirror never restores a missing primary.
- **Edit and dispatch leases** use numbered KVS slots (`ecn-lock:<issueKey>:s<N>`, `dispatch:<issueKey>:s<N>`) containing a random owner identifier and lease timestamps. A separate owner-specific flag (`released:<lockBase>:<owner>`) releases the lease immediately. Interrupted operations expire logically after 60 seconds for edits or 120 seconds for dispatch. Slots and release flags have no TTL and accumulate with attempts. Previous fixed-key locks are honored until server expiry.
- **Publication records** include the current pointer (`ecn-commit:head:<issueKey>`), per-attempt markers (`ecn-commit:<issueKey>:<writeToken>`), seals (`ecn-commit:seal:<issueKey>:<writeToken>`), receipts (`ecn-commit:publication:<issueKey>:<writeToken>`), ownership confirmations (`ecn-commit:confirmation:<issueKey>:<writeToken>`) and abort entries (`ecn-abort:<issueKey>:<writeToken>`). These KVS records have no TTL and may include version, lease and owner metadata, a digest, timestamps or an abort flag. The Jira abort list is replaceable and capped at 200 entries. It cannot establish a definitive rejection alone.
- **Publication intents** (`ecn-commit:intent:<issueKey>:<writeToken>`) contain version, owner, digest and lease metadata. They have no TTL. The writer removes its own intent after checking the seal and lock. Interrupted attempts can leave these records indefinitely, even after a clean preset supersedes them. New writes require an absent intent, the matching lease slot, a receipt bound to the seal and an ownership confirmation bound to the receipt, with timely [KVS creation timestamps](https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/). Pending records stay blocked after lease expiry. If verification is unavailable, reload after recovery to determine the outcome. Valid earlier receipts remain readable. Unverified legacy records require an authorized upgrade and fresh approvals.
- **Downstream tasks** — Per-revision Jira issue properties (`specguard-downstream-r<rev>`) store each revision's authoritative dispatch reservation, change fingerprint, pending status, task keys, domains and link results (with `specguard-downstream` mirrored for backward compatibility) so delayed older completions cannot overwrite newer revisions.
- **Jira work and permissions** — SpecGuard reads project metadata, issue keys, summaries, labels, link types and the caller's project and issue permissions (`/rest/api/3/mypermissions`). Demo seeding and downstream task creation require `CREATE_ISSUES` in the target project. Rovo also checks `EDIT_ISSUES` on the resolved source issue before dispatch. Project listing, issue creation and linking use the caller's Jira identity.
- **Forge Runtime Diagnostic Logs (`console.log` in Atlassian Forge)**: Action entry/exit handlers emit structured JSON diagnostic lines to Atlassian-hosted Forge runtime logs (viewable by site administrators via `forge logs`) containing the action name, build tag, `requestedIssueKey`, resolved `targetIssueKey`, lookup status, execution branch, `scoreAvailable`, `riskScore`, `releaseReady`, and task creation/link counts. These diagnostic logs remain inside Atlassian Forge and are never transmitted to any third-party service.

SpecGuard ECN does **not** collect email addresses, passwords, payment details, third-party external telemetry, or external analytics.

## 3. Zero External Data Egress & AI Processing

- **Runs on Atlassian (Zero Egress)**: SpecGuard ECN declares **no** external network permissions (`external.fetch` is empty). All BOM traversal, risk scoring, compliance evaluation, and workflow validation execute deterministically inside Atlassian-hosted Forge functions. No customer data leaves Atlassian Cloud.
- **No External or Forge LLM Calls**: The backend makes zero Forge LLM or third-party AI API calls. When users interact with the optional **SpecGuard ECN Co-pilot** Rovo agent or MCP tools, prompts and tool outputs are processed solely by Atlassian Rovo under the host organization's Atlassian Cloud terms.

## 4. Data Retention and Deletion

- **Issue Properties**: Stored directly on the corresponding Jira issues and deleted by Jira Cloud when the host issue or project is deleted.
- **Audit Log Retention**: Automatically truncated to the latest 50 entries per issue on write.
- **App Uninstallation**: Uninstalling SpecGuard ECN revokes all app scopes immediately; Forge KVS data is purged in accordance with Atlassian Forge platform data-retention rules.
