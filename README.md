# 3SVK Ecosystem Platform — B2B Automation & Verification Pipeline (Capstone)

Modular Google Apps Script (V8) + Google Sheets automation system built across a 4-week virtual internship (19 Dec 2026 – 16 Jan 2027), uniting lead hygiene, deterministic fit scoring, idempotent outreach dispatch, authenticated webhook ingestion, 48-hour SLA escalation, AI-assisted reply triage with fallback rules, human-in-the-loop approval gating, permanent opt-out suppression, KPI analytics, and automated regression testing.

## Architecture Flow

```mermaid
flowchart TD
    A[Raw_Sample_Leads] --> B[Stage 1: Week 1 workflow.gs<br/>Hygiene, Dedupe, 0-100 Scoring]
    B -->|Invalid / Duplicate| R[Review_Needed]
    B -->|Valid & Unique| C[Clean_Leads + Leads_Master]
    C --> D[Stage 2: Pre-Dispatch Suppression Sync<br/>Checks Suppression_List]
    D --> E[Stage 3: Week 2 outreach_webhook_engine.gs<br/>DRY_RUN / MailApp State Machine]
    E --> Q[Outreach_Queue]
    E --> F[Stage 4: 48h SLA Check<br/>checkSlaBreaches]
    F --> ESC[Escalations + Digest Alert]
    WH[External Webhook POST -> doPost] -->|Constant-Time Token Auth| WL[Webhook_Logs]
    WL --> G[Stage 5: Week 3 ai_triage_analytics.gs<br/>LLM Classifier + Deterministic Fallback]
    G -->|UNSUBSCRIBE / BOUNCE| SUP[Suppression_List]
    G -->|High-Value / Confidence < 0.75| APR[Approval_Queue - PENDING_REVIEW]
    APR -->|Human flips to APPROVED| DISP[dispatchApprovedFollowUps]
    G --> KPI[Stage 6: buildKpiSummary -> Ops_Summary]
    KPI --> AUD[Stage 7: Privacy Audit & Health Check -> System_Health]
    C -.->|Salted SHA-256 3SVK-REF ID Only<br/>Zero PII| CERT[Public certificates.json]
```

## Module Overview

| File | Scope |
|---|---|
| `workflow.gs` | Week 1: Normalization, ccTLD root domain extraction, dual deduplication, 0–100 scoring, decoupled `3SVK-REF-*` schema |
| `outreach_webhook_engine.gs` | Week 2: `NEW -> QUEUED -> DISPATCHED -> REPLIED/ESCALATED/BOUNCED` state machine, `DRY_RUN`, `doPost(e)`, 48h SLA check |
| `ai_triage_analytics.gs` | Week 3: `classifyReplyIntent()` (LLM + deterministic fallback), `Approval_Queue`, `Suppression_List`, `Ops_Summary` KPIs |
| `master_orchestrator.gs` | Week 4: `runEndToEndCapstone()`, `runHealthCheck()`, `runCapstoneTests()` (10 assertions), `runVerificationPrivacyAudit()`, `onOpen()` |

## Setup Instructions

1. Open your unified Google Sheet and navigate to **Extensions → Apps Script** (V8 runtime enabled).
2. Add all four `.gs` files above to the project.
3. Remove or rename `onOpen()` inside `workflow.gs` so `master_orchestrator.gs` registers the single **3SVK Automation** menu.
4. Reload the Google Sheet and run from the menu:
   - **3SVK Automation → Utilities & Maintenance → Initialize All Properties (DRY_RUN=true)**
   - **3SVK Automation → 1. Run Health Check**
   - **3SVK Automation → 2. Run Full Pipeline (End-to-End)**
   - **3SVK Automation → 5. Run Test Suite (10 Assertions)**
5. *(Optional Webhook Deployment)* **Deploy → New deployment → Web app** (*Execute as: Me*, *Who has access: Anyone*), then set a strong `WEBHOOK_SHARED_TOKEN` under **Project Settings → Script Properties**.

## Script Properties Reference

Store all secrets exclusively in **Apps Script → Project Settings → Script Properties**. Never commit tokens or API keys to GitHub.

| Property Key | Required | Default / Type | Purpose |
|---|---|---|---|
| `DRY_RUN` | Yes | `'true'` | Prevents live `MailApp` sends during sandbox/testing |
| `WEBHOOK_SHARED_TOKEN` | Yes | Secret string | Shared token validated in constant time by `doPost(e)` |
| `VERIFICATION_HASH_SALT` | Yes | Secret string | Salt for SHA-256 `3SVK-REF-*` attribution IDs |
| `SLA_DIGEST_RECIPIENT` | Yes | Email address | Recipient for the single 48h SLA digest alert |
| `SENDER_NAME` | No | `'3SVK Ecosystem Platform'` | Outbound display name |
| `ENRICHMENT_API_URL` / `ENRICHMENT_API_KEY` | No | Empty | Optional Week 1 domain enrichment endpoint |
| `WEBHOOK_URL` | No | Empty | Optional Week 1 summary webhook target |
| `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL` | No | Empty / `'gpt-4o-mini'` | Optional Week 3 JSON classifier; deterministic fallback runs if unset |

## Trigger Schedule

Run **3SVK Automation → Utilities & Maintenance → Install Recommended Triggers**:

| Handler Function | Cadence | Purpose |
|---|---|---|
| `checkSlaBreaches` | Every 1 hour | Escalates `DISPATCHED` leads older than 48h and sends one digest |
| `runEndToEndCapstone` | Daily at 08:00 (script TZ) | Executes full checkpointed pipeline, KPI refresh, and privacy audit |

## Verification Funnel & Zero-PII Isolation

Partner/CRM records stay completely decoupled from public certificate files (`certificates.json`). Public attribution uses only an opaque salted SHA-256 prefix (`3SVK-REF-XXXXXXXXXXXXXXXX`):

```json
{
  "schema_version": "1.0",
  "partner_ref_id": "3SVK-REF-9A1F4C2E7B0D8312",
  "organization_tier": "Workshop_Sponsor",
  "certificates_json_link": {
    "sponsor_ref_id": "3SVK-REF-9A1F4C2E7B0D8312",
    "partner_ref_id": null,
    "pii_exposed": false
  }
}
```

## Troubleshooting Guide

| Symptom | Cause | Resolution |
|---|---|---|
| `ORCH_ABORTED_LEASE` in `Run_Logs` | Overlapping trigger or interrupted run still holds lease | Wait up to 6 minutes for TTL expiry, then re-run |
| `ORCH_FAILED_RESUMABLE` | A critical stage hit a schema, quota, or runtime error | Check the `STEP_ERR:*` entry in `Run_Logs`, fix the cause, and click **Resume Pipeline from Checkpoint** |
| `Webhook_Logs` vs `Webhook_Log` | Naming variation across workbook tabs | `runHealthCheck()` accepts either tab name automatically |
| High LLM Fallback Rate in `Ops_Summary` | `LLM_API_KEY` unset, HTTP 429, or malformed JSON | Verify Script Properties and daily `W3_DAILY_LLM_CALLS` counter; deterministic rules remain active |
| Missing **3SVK Automation** menu items | Duplicate `onOpen()` present in `workflow.gs` | Rename/remove `onOpen()` in `workflow.gs` and refresh the Sheet |

## Compliance Guardrails

- Keep `DRY_RUN = true` and operate strictly on synthetic or anonymized B2B datasets.
- Confirm `System_Health` displays redacted lengths (`[len=N]`) rather than secret values.
- Never publish contact emails, phone numbers, or CRM notes to GitHub or `certificates.json`.
