/**
 * ============================================================================
 * 3SVK Ecosystem Platform — Week 2 Deliverable (Task ID: TSK-FACFFF7F)
 * Module: Automated Outreach Dispatch, Webhook Ingestion & SLA Escalation Engine
 * File: workflow.gs / outreach_webhook_engine.gs (Google Apps Script — V8)
 *
 * Architecture:
 *  1. Idempotent Outreach State Machine (NEW -> QUEUED -> DISPATCHED -> REPLIED / ESCALATED / BOUNCED)
 *  2. 3-Tier Dynamic Template Renderer + Safe DRY_RUN Mode (PropertiesService)
 *  3. Authenticated Webhook Ingestion Endpoint (doPost + doGet healthcheck)
 *  4. 48-Hour SLA Escalation Engine + Consolidated Digest Alert + Trigger Installer
 *  5. Resilience Guards (LockService, MailApp quota reserve, exponential backoff, Run_Logs)
 * ============================================================================
 */

const W2_CONFIG = {
  SHEETS: {
    CLEAN: 'Clean_Leads',
    QUEUE: 'Outreach_Queue',
    ESCALATIONS: 'Escalations',
    WEBHOOKS: 'Webhook_Logs',
    LOGS: 'Run_Logs'
  },
  THRESHOLDS: {
    MIN_PRIORITY_SCORE: 70,
    SLA_BREACH_HOURS: 48,
    MIN_MAIL_QUOTA_BUFFER: 10, // Stop live sends if remaining MailApp quota drops to <= 10
    MAX_BATCH_SENDS_PER_RUN: 25
  },
  LOCK_TIMEOUT_MS: 30000,
  RETRY: {
    MAX_ATTEMPTS: 3,
    BASE_DELAY_MS: 1000
  },
  STATES: {
    NEW: 'NEW',
    QUEUED: 'QUEUED',
    DISPATCHED: 'DISPATCHED',
    REPLIED: 'REPLIED',
    ESCALATED: 'ESCALATED',
    BOUNCED: 'BOUNCED'
  },
  // Allowed forward transitions for strict idempotency
  VALID_TRANSITIONS: {
    NEW: ['QUEUED'],
    QUEUED: ['DISPATCHED', 'BOUNCED'],
    DISPATCHED: ['REPLIED', 'ESCALATED', 'BOUNCED'],
    ESCALATED: ['REPLIED', 'BOUNCED'],
    REPLIED: [],
    BOUNCED: []
  }
};

/**
 * Adds Week 2 actions to the Google Sheets UI menu.
 * (Safe to merge into Week 1's onOpen() if both files live in the same project.)
 */
function setupWeek2Menu() {
  SpreadsheetApp.getUi()
    .createMenu('3SVK Week 2 Engine')
    .addItem('1. Init Week 2 Properties (DRY_RUN=true)', 'initWeek2Properties')
    .addItem('2. Run Week 2 Outreach Pipeline', 'runWeek2Pipeline')
    .addItem('3. Simulate Webhook Callback (Local Test)', 'testDoPostLocally')
    .addItem('4. Check 48h SLA Breaches', 'checkSlaBreaches')
    .addItem('5. Simulate 48h SLA Breach Test', 'testSlaBreachSimulation')
    .addItem('6. Install Hourly SLA Trigger', 'installSlaHourlyTrigger')
    .addToUi();
}

/**
 * Initializes Week 2 Script Properties safely with DRY_RUN enabled by default.
 * Never hardcode production secrets in source control—update them in Project Settings.
 */
function initWeek2Properties() {
  const props = PropertiesService.getScriptProperties();
  const defaults = {
    DRY_RUN: 'true',
    WEBHOOK_SHARED_TOKEN: '3svk-demo-webhook-token-change-me',
    SLA_DIGEST_RECIPIENT: Session.getActiveUser().getEmail() || 'ops-alerts@example.com',
    SENDER_NAME: '3SVK Ecosystem Platform'
  };

  Object.keys(defaults).forEach((key) => {
    if (props.getProperty(key) === null) {
      props.setProperty(key, defaults[key]);
    }
  });
  Logger.log('Week 2 Script Properties initialized (DRY_RUN=true).');
}

/* ============================================================================
 * 1. MAIN RUNNER: runWeek2Pipeline() — IDEMPOTENT OUTREACH STATE MACHINE
 * ============================================================================ */

/**
 * Reads high-priority leads (fit_score >= 70) from Clean_Leads, transitions them
 * idempotently NEW -> QUEUED -> DISPATCHED, renders 3-tier outreach templates,
 * and respects DRY_RUN + MailApp daily quota limits.
 */
function runWeek2Pipeline() {
  const runId = 'W2-RUN-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(W2_CONFIG.LOCK_TIMEOUT_MS)) {
    w2LogRunMetrics_(runId, 'ABORTED_LOCK', 0, 0, 0, 0, 'Lock held by another execution.');
    return { status: 'ABORTED_LOCK', runId: runId };
  }

  try {
    initWeek2Properties();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    w2EnsureTabsAndColumns_(ss);
    w2SeedSampleCleanLeadsIfEmpty_(ss);

    const isDryRun = w2IsDryRunEnabled_();
    const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
    const queueSheet = ss.getSheetByName(W2_CONFIG.SHEETS.QUEUE);

    // Build idempotency set from existing Outreach_Queue entries (key = normalized email)
    const alreadyDispatchedEmails = w2BuildDispatchedEmailSet_(queueSheet);

    const cleanData = cleanSheet.getDataRange().getValues();
    if (cleanData.length <= 1) {
      w2LogRunMetrics_(runId, 'NO_DATA', 0, 0, 0, Date.now() - startTime, 'Clean_Leads has no rows.');
      return { status: 'NO_DATA', runId: runId };
    }

    const colMap = w2GetColumnMap_(cleanData[0]);
    let remainingMailQuota = isDryRun ? 9999 : MailApp.getRemainingDailyQuota();
    let scannedCount = 0;
    let dispatchedCount = 0;
    let skippedCount = 0;
    const queueRowsToAppend = [];
    const nowIso = new Date().toISOString();

    for (let r = 1; r < cleanData.length; r++) {
      if (dispatchedCount >= W2_CONFIG.THRESHOLDS.MAX_BATCH_SENDS_PER_RUN) {
        break;
      }

      const row = cleanData[r];
      const sheetRowNumber = r + 1;
      const score = Number(row[colMap.fit_score]) || 0;
      const email = String(row[colMap.email] || '').trim().toLowerCase();
      const currentStatus = String(row[colMap.outreach_status] || W2_CONFIG.STATES.NEW).trim().toUpperCase();

      scannedCount++;

      // Skip below-threshold leads or leads already processed
      if (score < W2_CONFIG.THRESHOLDS.MIN_PRIORITY_SCORE || !email) {
        skippedCount++;
        continue;
      }

      // Idempotency Guard #1: Only NEW (or explicitly QUEUED) leads can dispatch
      if (currentStatus !== W2_CONFIG.STATES.NEW && currentStatus !== W2_CONFIG.STATES.QUEUED) {
        skippedCount++;
        continue;
      }

      // Idempotency Guard #2: Never email an address already present in Outreach_Queue
      if (alreadyDispatchedEmails.has(email)) {
        cleanSheet.getRange(sheetRowNumber, colMap.outreach_status + 1).setValue(W2_CONFIG.STATES.DISPATCHED);
        skippedCount++;
        continue;
      }

      // Quota Guard before live send
      if (!isDryRun && remainingMailQuota <= W2_CONFIG.THRESHOLDS.MIN_MAIL_QUOTA_BUFFER) {
        w2LogRunMetrics_(
          runId,
          'QUOTA_PAUSED',
          scannedCount,
          dispatchedCount,
          skippedCount,
          Date.now() - startTime,
          `Stopped safely: MailApp remaining quota (${remainingMailQuota}) hit safety buffer (${W2_CONFIG.THRESHOLDS.MIN_MAIL_QUOTA_BUFFER}).`
        );
        break;
      }

      const lead = {
        companyName: String(row[colMap.company_name] || ''),
        contactName: String(row[colMap.contact_name] || ''),
        email: email,
        rootDomain: String(row[colMap.root_domain] || ''),
        orgType: String(row[colMap.org_type] || ''),
        fitScore: score,
        tier: String(row[colMap.tier] || 'Workflow_Audit'),
        partnerRefId: String(row[colMap.decoupled_partner_ref_id] || '')
      };

      // State Transition: NEW -> QUEUED
      if (currentStatus === W2_CONFIG.STATES.NEW) {
        w2AssertTransition_(currentStatus, W2_CONFIG.STATES.QUEUED);
        cleanSheet.getRange(sheetRowNumber, colMap.outreach_status + 1).setValue(W2_CONFIG.STATES.QUEUED);
      }

      // Render 3-tier template
      const dispatchId = `DSP-${Utilities.getUuid().slice(0, 8).toUpperCase()}`;
      const rendered = w2RenderOutreachTemplate_(lead, dispatchId);

      // Dispatch (DRY_RUN logs safely; Live mode uses MailApp + exponential backoff)
      const sendResult = w2DispatchMessageSafely_(lead.email, rendered.subject, rendered.body, isDryRun);

      if (sendResult.ok) {
        // State Transition: QUEUED -> DISPATCHED
        w2AssertTransition_(W2_CONFIG.STATES.QUEUED, W2_CONFIG.STATES.DISPATCHED);
        cleanSheet.getRange(sheetRowNumber, colMap.outreach_status + 1).setValue(W2_CONFIG.STATES.DISPATCHED);
        cleanSheet.getRange(sheetRowNumber, colMap.dispatch_id + 1).setValue(dispatchId);
        cleanSheet.getRange(sheetRowNumber, colMap.dispatched_at + 1).setValue(nowIso);
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_at + 1).setValue(nowIso);
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_type + 1).setValue(isDryRun ? 'DRY_RUN_DISPATCHED' : 'LIVE_DISPATCHED');

        alreadyDispatchedEmails.add(lead.email);
        if (!isDryRun) remainingMailQuota--;
        dispatchedCount++;

        queueRowsToAppend.push([
          dispatchId,
          runId,
          lead.partnerRefId,
          lead.companyName,
          lead.contactName,
          lead.email,
          lead.tier,
          lead.fitScore,
          isDryRun ? 'DRY_RUN' : 'LIVE',
          W2_CONFIG.STATES.DISPATCHED,
          rendered.subject,
          rendered.body,
          nowIso
        ]);
      } else {
        // Keep in QUEUED or mark error without claiming dispatch
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_at + 1).setValue(nowIso);
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_type + 1).setValue(`SEND_ERROR: ${sendResult.error}`);
        skippedCount++;
      }
    }

    w2AppendRows_(queueSheet, queueRowsToAppend);

    const durationMs = Date.now() - startTime;
    const notes = `Mode=${isDryRun ? 'DRY_RUN' : 'LIVE'} | Dispatched=${dispatchedCount} | Skipped=${skippedCount} | MailQuotaLeft=${isDryRun ? 'N/A(DRY_RUN)' : remainingMailQuota}`;
    w2LogRunMetrics_(runId, 'SUCCESS', scannedCount, dispatchedCount, skippedCount, durationMs, notes);

    Logger.log(`[${runId}] ${notes} (${durationMs}ms)`);
    return { status: 'SUCCESS', runId: runId, dryRun: isDryRun, dispatched: dispatchedCount, skipped: skippedCount };
  } catch (err) {
    w2LogRunMetrics_(runId, 'ERROR', 0, 0, 0, Date.now() - startTime, `${err.name}: ${err.message}`);
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * 2. TEMPLATE RENDERING & SAFE DISPATCH (3 TIERS + DRY_RUN)
 * ============================================================================ */

/**
 * Dynamically renders outreach copy for Workflow_Audit, Workshop_Sponsor, and Partner_Referral.
 */
function w2RenderOutreachTemplate_(lead, dispatchId) {
  const firstName = (lead.contactName || 'Team').split(' ')[0];
  const templates = {
    Workflow_Audit: {
      subject: `[3SVK Ecosystem] Complimentary Automation Readiness Brief for ${lead.companyName}`,
      body: [
        `Hi ${firstName},`,
        '',
        `We reviewed ${lead.companyName} (${lead.rootDomain}) as part of the 3SVK Ecosystem Platform's B2B workflow automation initiative.`,
        `Based on your profile (Fit Score: ${lead.fitScore}/100), we prepared a non-sales Workflow Audit template covering lead hygiene, deduplication, and alert routing.`,
        '',
        `Would you like us to share the 1-page architecture brief for your ops team?`,
        '',
        `Ref ID: ${lead.partnerRefId || dispatchId}`,
        `— 3SVK Ecosystem Automation Team`
      ].join('\n')
    },
    Workshop_Sponsor: {
      subject: `[3SVK Ecosystem] Technical Workshop Sponsorship & Talent Showcase — ${lead.companyName}`,
      body: [
        `Hi ${firstName},`,
        '',
        `We are coordinating applied AI & Workflow Engineering workshops for the 3SVK Ecosystem cohort and identified ${lead.companyName} as a strong technical sponsor match.`,
        `Sponsors receive anonymized showcase attribution (linked via opaque ref ${lead.partnerRefId || dispatchId}, zero PII exposure) and direct access to open-source workflow blueprints.`,
        '',
        `Happy to share the 2-page sponsorship brief if this aligns with your community goals.`,
        '',
        `— 3SVK Ecosystem Partnerships Team`
      ].join('\n')
    },
    Partner_Referral: {
      subject: `[3SVK Ecosystem] Academic & Campus Automation Collaboration — ${lead.companyName}`,
      body: [
        `Hi ${firstName},`,
        '',
        `We are partnering with colleges and EdTech institutions like ${lead.companyName} to share zero-fee applied workflow engineering case studies and verifiable project portfolios.`,
        `Partner attribution stays strictly decoupled from student certificate records (${lead.partnerRefId || dispatchId}) to preserve privacy.`,
        '',
        `Would you be open to reviewing a short partner overview this week?`,
        '',
        `— 3SVK Ecosystem Academic Outreach`
      ].join('\n')
    }
  };

  return templates[lead.tier] || templates.Workflow_Audit;
}

/**
 * Dispatches email safely: logs without sending in DRY_RUN mode; wraps MailApp
 * in exponential backoff when live sending is explicitly enabled.
 */
function w2DispatchMessageSafely_(toEmail, subject, body, isDryRun) {
  if (isDryRun) {
    return { ok: true, mode: 'DRY_RUN' };
  }

  const senderName = PropertiesService.getScriptProperties().getProperty('SENDER_NAME') || '3SVK Ecosystem Platform';
  return w2ExecuteWithBackoff_(() => {
    MailApp.sendEmail({
      to: toEmail,
      subject: subject,
      body: body,
      name: senderName
    });
    return true;
  });
}

/* ============================================================================
 * 3. WEBHOOK INGESTION ENDPOINT (doPost & doGet)
 * ============================================================================ */

/**
 * Lightweight health check endpoint for deployed Apps Script Web App.
 */
function doGet() {
  return w2JsonResponse_(200, {
    ok: true,
    service: '3SVK Week 2 Webhook Ingestion Engine',
    dry_run: w2IsDryRunEnabled_(),
    timestamp: new Date().toISOString()
  });
}

/**
 * Handles incoming JSON status callbacks (partner_reply, meeting_booked, bounce).
 * Authenticates via shared token from PropertiesService (?token=... or payload.token),
 * updates Clean_Leads inside LockService, and logs a sanitized payload summary.
 *
 * Expected JSON payload example:
 * {
 *   "token": "3svk-demo-webhook-token-change-me",
 *   "event_type": "partner_reply", // partner_reply | meeting_booked | bounce
 *   "email": "aarav@sahyadriedtech.in",
 *   "dispatch_id": "DSP-1A2B3C4D",
 *   "partner_ref_id": "3SVK-REF-...",
 *   "summary": "Interested in reviewing the workflow audit brief next Tuesday."
 * }
 */
function doPost(e) {
  const eventId = 'WH-' + Utilities.getUuid().slice(0, 8).toUpperCase();
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  try {
    // 1. Parse JSON body safely
    if (!e || !e.postData || !e.postData.contents) {
      return w2JsonResponse_(400, { ok: false, event_id: eventId, error: 'Missing JSON request body.' });
    }

    let payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return w2JsonResponse_(400, { ok: false, event_id: eventId, error: 'Invalid JSON payload.' });
    }

    // 2. Authenticate shared token (query param OR body token)
    const expectedToken = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SHARED_TOKEN');
    const providedToken = (e.parameter && e.parameter.token) || payload.token || '';

    if (!expectedToken || !w2ConstantTimeEqual_(String(providedToken), String(expectedToken))) {
      w2LogWebhookSafe_(eventId, 'UNAUTHORIZED', payload.event_type || 'unknown', '', 'Invalid or missing webhook token.');
      return w2JsonResponse_(401, { ok: false, event_id: eventId, error: 'Unauthorized webhook token.' });
    }

    // 3. Validate event type & target identifier
    const eventType = String(payload.event_type || '').trim().toLowerCase();
    const targetStateMap = {
      partner_reply: W2_CONFIG.STATES.REPLIED,
      meeting_booked: W2_CONFIG.STATES.REPLIED,
      bounce: W2_CONFIG.STATES.BOUNCED
    };

    const nextState = targetStateMap[eventType];
    if (!nextState) {
      w2LogWebhookSafe_(eventId, 'BAD_EVENT', eventType, '', 'Unsupported event_type.');
      return w2JsonResponse_(400, { ok: false, event_id: eventId, error: `Unsupported event_type: ${eventType}` });
    }

    const matchEmail = String(payload.email || '').trim().toLowerCase();
    const matchDispatchId = String(payload.dispatch_id || '').trim();
    const matchPartnerRef = String(payload.partner_ref_id || '').trim();

    if (!matchEmail && !matchDispatchId && !matchPartnerRef) {
      return w2JsonResponse_(400, { ok: false, event_id: eventId, error: 'Provide email, dispatch_id, or partner_ref_id.' });
    }

    // 4. Acquire LockService before mutating sheet state
    if (!lock.tryLock(W2_CONFIG.LOCK_TIMEOUT_MS)) {
      return w2JsonResponse_(503, { ok: false, event_id: eventId, error: 'Service busy; retry with backoff.' });
    }

    try {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      w2EnsureTabsAndColumns_(ss);
      const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
      const data = cleanSheet.getDataRange().getValues();
      const colMap = w2GetColumnMap_(data[0]);

      let matchedRowIndex = -1;
      for (let r = 1; r < data.length; r++) {
        const rowEmail = String(data[r][colMap.email] || '').trim().toLowerCase();
        const rowDispatchId = String(data[r][colMap.dispatch_id] || '').trim();
        const rowPartnerRef = String(data[r][colMap.decoupled_partner_ref_id] || '').trim();

        if (
          (matchDispatchId && rowDispatchId === matchDispatchId) ||
          (matchEmail && rowEmail === matchEmail) ||
          (matchPartnerRef && rowPartnerRef === matchPartnerRef)
        ) {
          matchedRowIndex = r + 1;
          break;
        }
      }

      if (matchedRowIndex === -1) {
        w2LogWebhookSafe_(eventId, 'NOT_FOUND', eventType, matchEmail || matchDispatchId, 'No matching lead in Clean_Leads.');
        return w2JsonResponse_(404, { ok: false, event_id: eventId, error: 'Matching lead not found.' });
      }

      const currentStatus = String(cleanSheet.getRange(matchedRowIndex, colMap.outreach_status + 1).getValue() || W2_CONFIG.STATES.NEW).trim().toUpperCase();
      const nowIso = new Date().toISOString();

      // Idempotent handling: if already in target state, acknowledge cleanly without error
      if (currentStatus === nextState) {
        w2LogWebhookSafe_(eventId, 'IDEMPOTENT_NOOP', eventType, matchEmail || matchDispatchId, `Already in state ${nextState}.`);
        return w2JsonResponse_(200, { ok: true, event_id: eventId, status: nextState, idempotent: true });
      }

      // Validate state transition
      const allowedNext = W2_CONFIG.VALID_TRANSITIONS[currentStatus] || [];
      if (!allowedNext.includes(nextState)) {
        w2LogWebhookSafe_(eventId, 'INVALID_TRANSITION', eventType, matchEmail || matchDispatchId, `Blocked ${currentStatus} -> ${nextState}.`);
        return w2JsonResponse_(409, {
          ok: false,
          event_id: eventId,
          error: `Invalid state transition from ${currentStatus} to ${nextState}.`
        });
      }

      // Apply state update
      cleanSheet.getRange(matchedRowIndex, colMap.outreach_status + 1).setValue(nextState);
      cleanSheet.getRange(matchedRowIndex, colMap.last_event_at + 1).setValue(nowIso);
      cleanSheet.getRange(matchedRowIndex, colMap.last_event_type + 1).setValue(eventType.toUpperCase());

      // Sanitized summary (strip token before logging)
      const sanitizedSummary = String(payload.summary || 'Callback processed').slice(0, 200);
      w2LogWebhookSafe_(eventId, 'PROCESSED', eventType, matchEmail || matchDispatchId, `${currentStatus} -> ${nextState} | ${sanitizedSummary}`);
      w2LogRunMetrics_(eventId, 'WEBHOOK_OK', 1, 1, 0, Date.now() - startTime, `${eventType}: ${currentStatus} -> ${nextState}`);

      return w2JsonResponse_(200, {
        ok: true,
        event_id: eventId,
        previous_status: currentStatus,
        new_status: nextState
      });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    w2LogRunMetrics_(eventId, 'WEBHOOK_ERROR', 1, 0, 0, Date.now() - startTime, `${err.name}: ${err.message}`);
    return w2JsonResponse_(500, { ok: false, event_id: eventId, error: 'Internal server error.' });
  }
}

/* ============================================================================
 * 4. 48-HOUR SLA ESCALATION ENGINE & TIME-DRIVEN TRIGGER
 * ============================================================================ */

/**
 * Flags any DISPATCHED lead with no reply after 48 hours into the Escalations tab,
 * transitions status DISPATCHED -> ESCALATED, and sends a single digest alert.
 */
function checkSlaBreaches() {
  const runId = 'SLA-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(W2_CONFIG.LOCK_TIMEOUT_MS)) {
    w2LogRunMetrics_(runId, 'ABORTED_LOCK', 0, 0, 0, 0, 'Lock held during SLA check.');
    return { status: 'ABORTED_LOCK', runId: runId };
  }

  try {
    initWeek2Properties();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    w2EnsureTabsAndColumns_(ss);

    const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
    const escalationsSheet = ss.getSheetByName(W2_CONFIG.SHEETS.ESCALATIONS);
    const data = cleanSheet.getDataRange().getValues();

    if (data.length <= 1) {
      w2LogRunMetrics_(runId, 'NO_DATA', 0, 0, 0, Date.now() - startTime, 'No Clean_Leads rows to evaluate.');
      return { status: 'NO_DATA', runId: runId, escalatedCount: 0 };
    }

    const colMap = w2GetColumnMap_(data[0]);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const slaCutoffMs = W2_CONFIG.THRESHOLDS.SLA_BREACH_HOURS * 60 * 60 * 1000;

    const escalatedRows = [];
    const digestItems = [];

    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const status = String(row[colMap.outreach_status] || '').trim().toUpperCase();
      if (status !== W2_CONFIG.STATES.DISPATCHED) continue;

      const dispatchedRaw = row[colMap.dispatched_at];
      if (!dispatchedRaw) continue;

      const dispatchedMs = new Date(dispatchedRaw).getTime();
      if (isNaN(dispatchedMs)) continue;

      const elapsedMs = nowMs - dispatchedMs;
      if (elapsedMs >= slaCutoffMs) {
        const sheetRowNumber = r + 1;
        const hoursElapsed = Math.round((elapsedMs / (1000 * 60 * 60)) * 10) / 10;

        // Transition DISPATCHED -> ESCALATED
        w2AssertTransition_(status, W2_CONFIG.STATES.ESCALATED);
        cleanSheet.getRange(sheetRowNumber, colMap.outreach_status + 1).setValue(W2_CONFIG.STATES.ESCALATED);
        cleanSheet.getRange(sheetRowNumber, colMap.sla_escalated_at + 1).setValue(nowIso);
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_at + 1).setValue(nowIso);
        cleanSheet.getRange(sheetRowNumber, colMap.last_event_type + 1).setValue('SLA_48H_BREACH');

        const company = String(row[colMap.company_name] || '');
        const email = String(row[colMap.email] || '');
        const tier = String(row[colMap.tier] || '');
        const dispatchId = String(row[colMap.dispatch_id] || '');
        const partnerRef = String(row[colMap.decoupled_partner_ref_id] || '');

        escalatedRows.push([
          runId,
          dispatchId,
          partnerRef,
          company,
          email,
          tier,
          new Date(dispatchedMs).toISOString(),
          hoursElapsed,
          'PENDING_MANUAL_FOLLOWUP',
          nowIso
        ]);

        digestItems.push(`- ${company} (${tier}) | Dispatch: ${dispatchId} | Elapsed: ${hoursElapsed}h`);
      }
    }

    w2AppendRows_(escalationsSheet, escalatedRows);

    // Send a single consolidated digest alert if breaches were found
    let digestStatus = 'NO_BREACHES';
    if (escalatedRows.length > 0) {
      const isDryRun = w2IsDryRunEnabled_();
      const recipient = PropertiesService.getScriptProperties().getProperty('SLA_DIGEST_RECIPIENT');
      const subject = `[3SVK SLA Digest] ${escalatedRows.length} Lead(s) Exceeded 48h Response Window`;
      const body = [
        `3SVK Ecosystem SLA Escalation Digest (${runId})`,
        `Threshold: ${W2_CONFIG.THRESHOLDS.SLA_BREACH_HOURS} hours without partner reply`,
        '',
        ...digestItems,
        '',
        `Review full details in the "Escalations" tab.`
      ].join('\n');

      if (!isDryRun && MailApp.getRemainingDailyQuota() <= W2_CONFIG.THRESHOLDS.MIN_MAIL_QUOTA_BUFFER) {
        digestStatus = 'DIGEST_SKIPPED_LOW_QUOTA';
      } else {
        const res = w2DispatchMessageSafely_(recipient, subject, body, isDryRun);
        digestStatus = res.ok ? (isDryRun ? 'DIGEST_DRY_RUN_LOGGED' : 'DIGEST_SENT') : `DIGEST_ERROR(${res.error})`;
      }
    }

    const durationMs = Date.now() - startTime;
    w2LogRunMetrics_(runId, 'SLA_CHECK_OK', data.length - 1, escalatedRows.length, 0, durationMs, `Escalated=${escalatedRows.length} | ${digestStatus}`);
    Logger.log(`[${runId}] Escalated=${escalatedRows.length} | ${digestStatus}`);
    return { status: 'SUCCESS', runId: runId, escalatedCount: escalatedRows.length, digestStatus: digestStatus };
  } catch (err) {
    w2LogRunMetrics_(runId, 'SLA_ERROR', 0, 0, 0, Date.now() - startTime, `${err.name}: ${err.message}`);
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Idempotently installs an hourly time-driven trigger for checkSlaBreaches().
 */
function installSlaHourlyTrigger() {
  const existing = ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'checkSlaBreaches');
  if (existing) {
    Logger.log('Hourly trigger for checkSlaBreaches already exists.');
    return;
  }
  ScriptApp.newTrigger('checkSlaBreaches').timeBased().everyHours(1).create();
  Logger.log('Installed hourly time-driven trigger for checkSlaBreaches().');
}

/* ============================================================================
 * 5. LOCAL VERIFICATION HELPERS (TEST WEBHOOK & SLA BREACH END-TO-END)
 * ============================================================================ */

/**
 * Simulates an authenticated POST request to doPost(e) directly from the editor.
 */
function testDoPostLocally() {
  initWeek2Properties();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
  if (!cleanSheet || cleanSheet.getLastRow() <= 1) {
    runWeek2Pipeline();
  }

  const data = cleanSheet.getDataRange().getValues();
  const colMap = w2GetColumnMap_(data[0]);
  const targetRow = data.slice(1).find((r) => String(r[colMap.outreach_status]).toUpperCase() === W2_CONFIG.STATES.DISPATCHED);

  if (!targetRow) {
    Logger.log('No DISPATCHED lead found. Run runWeek2Pipeline() first.');
    return;
  }

  const token = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SHARED_TOKEN');
  const mockEvent = {
    parameter: { token: token },
    postData: {
      contents: JSON.stringify({
        event_type: 'partner_reply',
        email: targetRow[colMap.email],
        dispatch_id: targetRow[colMap.dispatch_id],
        summary: 'Local test callback: Partner confirmed interest in Workshop Sponsorship.'
      })
    }
  };

  const response = doPost(mockEvent);
  Logger.log('Simulated doPost response: ' + response.getContent());
}

/**
 * Backdates one DISPATCHED lead by 50 hours and runs checkSlaBreaches() to verify
 * escalation logging and digest generation safely in DRY_RUN mode.
 */
function testSlaBreachSimulation() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
  if (!cleanSheet || cleanSheet.getLastRow() <= 1) {
    runWeek2Pipeline();
  }

  const data = cleanSheet.getDataRange().getValues();
  const colMap = w2GetColumnMap_(data[0]);
  for (let r = 1; r < data.length; r++) {
    if (String(data[r][colMap.outreach_status]).toUpperCase() === W2_CONFIG.STATES.DISPATCHED) {
      const fiftyHoursAgo = new Date(Date.now() - 50 * 60 * 60 * 1000).toISOString();
      cleanSheet.getRange(r + 1, colMap.dispatched_at + 1).setValue(fiftyHoursAgo);
      Logger.log(`Backdated row ${r + 1} (${data[r][colMap.email]}) to ${fiftyHoursAgo} for SLA test.`);
      break;
    }
  }
  return checkSlaBreaches();
}

/* ============================================================================
 * INTERNAL UTILITIES (BACKOFF, SECURITY, SHEET SCHEMAS, LOGGING)
 * ============================================================================ */

function w2ExecuteWithBackoff_(fn) {
  for (let attempt = 1; attempt <= W2_CONFIG.RETRY.MAX_ATTEMPTS; attempt++) {
    try {
      const result = fn();
      return { ok: true, result: result };
    } catch (err) {
      if (attempt < W2_CONFIG.RETRY.MAX_ATTEMPTS) {
        const delayMs = W2_CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
        Utilities.sleep(delayMs);
      } else {
        return { ok: false, error: err.message };
      }
    }
  }
  return { ok: false, error: 'Max retry attempts exhausted' };
}

function w2ConstantTimeEqual_(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function w2AssertTransition_(fromState, toState) {
  const allowed = W2_CONFIG.VALID_TRANSITIONS[fromState] || [];
  if (!allowed.includes(toState)) {
    throw new Error(`Illegal outreach state transition: ${fromState} -> ${toState}`);
  }
}

function w2IsDryRunEnabled_() {
  const val = PropertiesService.getScriptProperties().getProperty('DRY_RUN');
  return val === null || String(val).toLowerCase() !== 'false';
}

function w2JsonResponse_(statusCode, bodyObj) {
  return ContentService
    .createTextOutput(JSON.stringify(Object.assign({ http_status: statusCode }, bodyObj)))
    .setMimeType(ContentService.MimeType.JSON);
}

function w2GetColumnMap_(headerRow) {
  const map = {};
  headerRow.forEach((h, idx) => {
    map[String(h).trim().toLowerCase()] = idx;
  });
  return map;
}

function w2BuildDispatchedEmailSet_(queueSheet) {
  const set = new Set();
  if (queueSheet.getLastRow() <= 1) return set;
  const colMap = w2GetColumnMap_(queueSheet.getRange(1, 1, 1, queueSheet.getLastColumn()).getValues()[0]);
  const emailIdx = colMap.email;
  if (emailIdx === undefined) return set;

  const values = queueSheet.getRange(2, emailIdx + 1, queueSheet.getLastRow() - 1, 1).getValues();
  values.forEach(([email]) => {
    if (email) set.add(String(email).trim().toLowerCase());
  });
  return set;
}

function w2EnsureTabsAndColumns_(ss) {
  const tabSchemas = {
    [W2_CONFIG.SHEETS.CLEAN]: [
      'run_id', 'company_name', 'contact_name', 'email', 'root_domain',
      'org_type', 'team_size', 'automation_readiness', 'fit_score', 'tier',
      'score_breakdown', 'enrichment_status', 'decoupled_partner_ref_id', 'processed_at',
      'outreach_status', 'dispatch_id', 'dispatched_at', 'last_event_at', 'last_event_type', 'sla_escalated_at'
    ],
    [W2_CONFIG.SHEETS.QUEUE]: [
      'dispatch_id', 'run_id', 'partner_ref_id', 'company_name', 'contact_name',
      'email', 'tier', 'fit_score', 'delivery_mode', 'status', 'subject', 'body', 'queued_at'
    ],
    [W2_CONFIG.SHEETS.ESCALATIONS]: [
      'sla_run_id', 'dispatch_id', 'partner_ref_id', 'company_name', 'email',
      'tier', 'dispatched_at', 'hours_elapsed', 'escalation_status', 'escalated_at'
    ],
    [W2_CONFIG.SHEETS.WEBHOOKS]: [
      'event_id', 'outcome', 'event_type', 'target_ref', 'summary', 'received_at'
    ],
    [W2_CONFIG.SHEETS.LOGS]: [
      'run_id', 'status', 'total_input', 'clean_written', 'review_written',
      'duration_ms', 'notes', 'timestamp'
    ]
  };

  Object.keys(tabSchemas).forEach((name) => {
    let sheet = ss.getSheetByName(name);
    if (!sheet) sheet = ss.insertSheet(name);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, tabSchemas[name].length).setValues([tabSchemas[name]]);
      sheet.setFrozenRows(1);
    }
  });

  // Backfill Week 2 status columns onto an existing Week 1 Clean_Leads tab seamlessly
  const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
  const existingHeaders = cleanSheet.getRange(1, 1, 1, cleanSheet.getLastColumn()).getValues()[0].map((h) => String(h).trim().toLowerCase());
  const requiredW2Cols = ['outreach_status', 'dispatch_id', 'dispatched_at', 'last_event_at', 'last_event_type', 'sla_escalated_at'];
  const missingCols = requiredW2Cols.filter((c) => !existingHeaders.includes(c));

  if (missingCols.length > 0) {
    const startCol = cleanSheet.getLastColumn() + 1;
    cleanSheet.getRange(1, startCol, 1, missingCols.length).setValues([missingCols]);
    // Default existing Week 1 rows to NEW
    if (cleanSheet.getLastRow() > 1 && missingCols.includes('outreach_status')) {
      const statusColOffset = startCol + missingCols.indexOf('outreach_status');
      const defaults = Array.from({ length: cleanSheet.getLastRow() - 1 }, () => [W2_CONFIG.STATES.NEW]);
      cleanSheet.getRange(2, statusColOffset, defaults.length, 1).setValues(defaults);
    }
  }
}

function w2SeedSampleCleanLeadsIfEmpty_(ss) {
  const cleanSheet = ss.getSheetByName(W2_CONFIG.SHEETS.CLEAN);
  if (cleanSheet.getLastRow() > 1) return;

  const nowIso = new Date().toISOString();
  const sampleLeads = [
    ['RUN-SEED', 'Sahyadri Edtech Labs', 'Aarav Deshmukh', 'aarav@sahyadriedtech.in', 'sahyadriedtech.in', 'EdTech_College', 45, 'high', 95, 'Partner_Referral', 'Org:35+Size:20+Ready:30+Domain:10', 'DRY_RUN_LOCAL_ONLY', '3SVK-REF-A1B2C3D4', nowIso, 'NEW', '', '', '', '', ''],
    ['RUN-SEED', 'Pune Cloud SAAS PVT LTD', 'Meera Kulkarni', 'meera@punecloudsaas.com', 'punecloudsaas.com', 'MSME_SaaS', 30, 'high', 90, 'Workflow_Audit', 'Org:30+Size:20+Ready:30+Domain:10', 'DRY_RUN_LOCAL_ONLY', '3SVK-REF-E5F60718', nowIso, 'NEW', '', '', '', '', ''],
    ['RUN-SEED', 'Nextgen Workshop Foundation', 'Rohan Joshi', 'rohan@nextgenworkshops.org', 'nextgenworkshops.org', 'Training_Sponsor', 120, 'high', 97, 'Workshop_Sponsor', 'Org:32+Size:25+Ready:30+Domain:10', 'DRY_RUN_LOCAL_ONLY', '3SVK-REF-99AABBCC', nowIso, 'NEW', '', '', '', '', ''],
    ['RUN-SEED', 'Swiftops MSME Solutions', 'Devansh Verma', 'devansh@swiftops.in', 'swiftops.in', 'MSME_SaaS', 8, 'low', 60, 'Workflow_Audit', 'Org:30+Size:10+Ready:10+Domain:10', 'DRY_RUN_LOCAL_ONLY', '3SVK-REF-DDEEFF00', nowIso, 'NEW', '', '', '', '', '']
  ];
  w2AppendRows_(cleanSheet, sampleLeads);
}

function w2AppendRows_(sheet, rows) {
  if (!rows || rows.length === 0) return;
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function w2LogWebhookSafe_(eventId, outcome, eventType, targetRef, summary) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  w2EnsureTabsAndColumns_(ss);
  ss.getSheetByName(W2_CONFIG.SHEETS.WEBHOOKS).appendRow([
    eventId, outcome, eventType, targetRef, summary, new Date().toISOString()
  ]);
}

function w2LogRunMetrics_(runId, status, totalIn, writtenCount, skippedCount, durationMs, notes) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  w2EnsureTabsAndColumns_(ss);
  ss.getSheetByName(W2_CONFIG.SHEETS.LOGS).appendRow([
    runId, status, totalIn, writtenCount, skippedCount, durationMs, notes, new Date().toISOString()
  ]);
}
