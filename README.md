# SpecGuard ECN

Hardware engineering-change (ECN) compliance guardrail for Jira Cloud, built on
Atlassian Forge for Codegeist 2026 (*Apps for Specialized Industries* + *Rovo*).

> SpecGuard ECN is a **preset-data-driven functional prototype**. It uses one
> reference automotive ECU bill of materials (`DEMO_BOM`) to evaluate two preset
> changes, a CAN transceiver swap and an LDO second-source change.
> It does not support PLM/CSV BOM imports or free-form component changes.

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
3. **Revision-bound sign-offs** — the reviewer selects a self-declared discipline role
   for the checklist item. SpecGuard verifies Jira permissions only. The reviewer
   needs `EDIT_ISSUES` plus one of `TRANSITION_ISSUES`, `RESOLVE_ISSUES` or
   `ADMINISTER_PROJECTS`. Selecting Chief Compliance Officer / Project Admin
   requires `ADMINISTER_PROJECTS`. The audit records the attested role, Jira
   `accountId`, change revision and fingerprint. A new engineering revision
   invalidates prior sign-offs. Teams remain responsible for verifying job roles.
4. **Target-safe Rovo Co-pilot & cross-team dispatch** — read-only actions
   explicitly display both `requestedIssueKey` and `targetIssueKey`, while the
   write action (`generateDownstreamTasks`) never auto-switches target issues
   without confirmation and reports task-creation status and `issueLink` HTTP
   status separately. Demo seeding and task creation both require the caller's
   `CREATE_ISSUES` permission in the target project. Task dispatch also requires
   `EDIT_ISSUES` on the resolved source issue. SpecGuard lists projects, creates
   issues and requests links using the caller's Jira identity.

   Repeating a dispatch reuses recorded tasks for the same ECN revision and
   change fingerprint, even when linking failed. Each revision stores its
   authoritative reservation in its own Jira property (`specguard-downstream-r<rev>`),
   so a delayed completion from an earlier revision cannot overwrite a newer
   revision's reservation. Only domains without a task need creation. SpecGuard
   blocks retries for that revision if Jira cannot confirm creation, the result
   cannot be saved, or the recorded fingerprint conflicts with the current change.
   Dispatch rechecks the assessed version, full commit proof and reservation,
   then reads the dispatch owner and checks the lease immediately before each
   create or link, including retries. Jira can still finish an in-flight request
   after lease expiry. Check existing tasks before retrying an uncertain dispatch.
   For older dispatches, SpecGuard preserves task keys still in the audit
   history and skips the set because those entries lack individual domains.
5. **Primary issue-property storage, lease-bound commit seal & rolling 50-event audit log** —
   authoritative ECN state lives in Jira issue properties (`specguard-ecn`,
   32 KB budget), using canonicalized JSON key ordering for both the
   engineering-change fingerprint and the full-record SHA-256 digest. For new
   writes, the Jira fence (`specguard-fence`), the current commit head
   (`ecn-commit:head:<issueKey>`), the per-write commit marker
   (`ecn-commit:<issueKey>:<writeToken>`), and the lease-bound final seal
   (`ecn-commit:seal:<issueKey>:<writeToken>`) must all agree on the version and
   full-record SHA-256 digest, including profile and sign-offs. The seal must
   identify the owner and have finite, ordered timestamps. It cannot authorize
   a read on its own.

   **Publication and recovery.** Each attempt stores a non-expiring intent
   (`ecn-commit:intent:<issueKey>:<writeToken>`). After exact readback of the
   sealed state, the writer checks ownership, removes only its own intent,
   confirms absence and checks ownership again. It then inserts a receipt
   (`ecn-commit:publication:<issueKey>:<writeToken>`) bound to the seal digest.
   Its KVS creation time must precede both the three-second publication
   cutoff and the safe lease deadline. A missing receipt on readback triggers
   an insert-only abort on that key. If still missing, the writer waits out
   the cutoff plus the five-second clock margin and reads again.

   For new writes the seal identifies the permanent lease slot. After receipt
   storage the writer rechecks ownership before inserting a confirmation
   (`ecn-commit:confirmation:<issueKey>:<writeToken>`) bound to the receipt
   digest. It checks ownership again before audit and mirror processing.
   Readers require an absent intent, matching slot owner and deadline, and a
   confirmation stored at or after the receipt and before the safe deadline.
   This keeps a receipt from authorizing release during the ownership check.
   Existing valid receipts from before slot-based locking remain readable.

   A definitive rejection after the write starts requires an insert-only
   exclusion for that attempt in KVS. The shared Jira abort list, fence and
   primary invalidation are supplementary and can be overwritten. An
   unresolved exclusion or unconfirmed intent removal returns `pending: true`
   (`pending-reconciliation`). Pending records stay **BLOCKED** with **Risk N/A**
   and cannot dispatch tasks after lock expiry. Reload and verify the issue
   first. If publication remains incomplete, an authorized user can apply
   a clean preset under a new lock. This creates a new revision and token,
   resets the BOM and profile and clears approvals. Old intents are never
   finalized by a successor. For pending seeds the console lists the issue
   keys separately. Verify those issues before retrying to avoid duplicates.

   **Edit and dispatch leases.** Each issue has separate numbered KVS slots
   (`ecn-lock:<issueKey>:s<N>` and `dispatch:<issueKey>:s<N>`). A conditional
   insert claims the next slot. An insert at `released:<lockBase>:<owner>`
   retires only that owner. There is no lock deletion or slot reuse. Successful
   release allows immediate reads, edits and dispatches. An active edit blocks
   release decisions and dispatch. Active dispatch blocks edits and competing
   dispatches. After an interruption or failed release, both readers and writers
   honor the same logical expiry (60 seconds for edits, 120 for dispatch).
   Old fixed keys are respected until their server `EXPIRE_TIME`.

   **KVS retention per issue.** Each edit or dispatch attempt that claims a
   slot adds **one permanent key with no TTL**, even if the operation fails or reuses
   existing tasks. Contenders that never claim a slot add none. Readers use
   logarithmic point reads to find the first gap and recheck for a successor
   after release or expiry. Removing a slot could hide a live successor.
   The current seal also needs its slot as ownership evidence.

   Each new release marker has a **10-minute TTL** from insertion. This exceeds
   both leases and the clock margin. Release takes effect immediately, and the
   owner UUID is never reused. [Forge can still return expired keys for up to
   48 hours](https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/#time-to-live-ttl).
   Markers written without a TTL by older builds remain indefinitely.

   A clean sequence of ECN saves keeps **four current proof keys** per issue
   (marker, seal, receipt and confirmation) plus one head and up to two mirrors.
   After verifying both the previous and replacement commits under the edit
   lock, the writer tries to delete only the previous token's four proofs.
   Both commits must use slot-bound confirmation. The writer waits up to one
   second for cleanup, including a final readback. Deletes already sent can
   finish later. A missed or partial cleanup can leave
   up to four extra keys per superseded commit indefinitely. There is no
   historical sweep. Earlier formats and interrupted attempts can also leave
   proof keys, up to one unresolved intent and one abort entry per token. These
   records have no TTL. Cleanup never deletes intents or abort exclusions.

   **Platform limits.** The issue lock covers the audit append.
   The panel retains the latest 50 events and displays save warnings
   alongside the refreshed assessment. Jira and KVS have no common atomic
   commit. The protocol assumes clocks within the five-second margin,
   [strict KVS point reads](https://developer.atlassian.com/platform/forge/storage-reference/kvs/#data-consistency)
   and [insert-only keys and server creation timestamps](https://developer.atlassian.com/platform/forge/storage-reference/kvs-api/).
   If the publication decision cannot be verified, the response reports
   `verification-unavailable`. Reload after storage recovers to determine
   the outcome before retrying.

   **Legacy records (fail-closed until upgraded)**: original Jira records without
   version metadata, pre-digest/pre-seal commits, earlier seals without the
   publication protocol, and pre-canonicalization
   fingerprints are **blocked**, report **no trusted risk score (`Risk N/A` /
   `scoreAvailable: false`)**, and **cannot dispatch downstream tasks** until an
   authorized edit upgrades them under lock. Reads leave legacy records untouched.
   An authorized upgrade preserves the existing profile and rolling audit history,
   migrates to canonical fingerprints and current proof, and requires fresh
   sign-offs before release. Reordered pre-seal attributes can migrate when
   the fence, head and marker verify the same canonical full-record digest
   and original fingerprint. For original records without a digest, reordered
   attributes can migrate if the complete BOM and change list match a built-in
   preset under canonical JSON and the stored fingerprint matches that preset's
   original serialization. This includes the empty change list only at
   revision zero, for issues that saved just a profile. Applying a clean
   preset to recover an eligible unverified snapshot restores the reference
   BOM and automotive profile and clears active sign-offs.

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
   pre-loaded ECN issues. You can open them and make changes immediately.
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
   - Switch **Industry profile** to **Consumer / IoT**, select **EMC / RF
     Regulatory Engineer** under **Your discipline (self-declared)**, and click
     **Confirm sign-off** on **FCC / CE**. Verify **`READY`** and try the
     workflow transition immediately. Revoking the sign-off blocks release
     again. Confirm it again to restore **`READY`**.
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
npm test            # builds TypeScript engine (dist/) + runs engine & backend tests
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
