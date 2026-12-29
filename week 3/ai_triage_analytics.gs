const W3_CONFIG = {
  SHEETS: {
    RAW: 'Raw_Sample_Leads',
    CLEAN: 'Clean_Leads',
    QUEUE: 'Outreach_Queue',
    ESCALATIONS: 'Escalations',
    WEBHOOK_LOG: 'Webhook_Logs',
    WEBHOOK_LOG_ALT: 'Webhook_Log',
    APPROVAL: 'Approval_Queue',
    SUPPRESSION: 'Suppression_List',
    OPS_SUMMARY: 'Ops_Summary',
    LOGS: 'Run_Logs'
  },
  INTENTS: [
    'INTERESTED_DEMO',
    'SPONSOR_INQUIRY',
    'NOT_NOW',
    'UNSUBSCRIBE',
    'UNKNOWN'
  ],
  HIGH_VALUE_INTENTS: ['INTERESTED_DEMO', 'SPONSOR_INQUIRY'],
  APPROVAL_STATUS: {
    PENDING: 'PENDING_REVIEW',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
    DISPATCHED: 'DISPATCHED_FOLLOWUP',
    BLOCKED: 'BLOCKED_SUPPRESSED'
  },
  THRESHOLDS: {
    CONFIDENCE_REVIEW_CUTOFF: 0.75,
    MAX_DAILY_LLM_CALLS: 100,
    MIN_MAIL_QUOTA_BUFFER: 10
  },
  LOCK_TIMEOUT_MS: 30000,
  RETRY: {
    MAX_ATTEMPTS: 3,
    BASE_DELAY_MS: 1000
  }
};

function setupWeek3Menu() {
  SpreadsheetApp.getUi()
    .createMenu('3SVK Week 3 AI Triage')
    .addItem('1. Init Week 3 Properties', 'initWeek3Properties')
    .addItem('2. Run Week 3 Pipeline', 'runWeek3Pipeline')
    .addItem('3. Dispatch Approved Follow-Ups', 'dispatchApprovedFollowUps')
    .addItem('4. Rebuild Ops_Summary KPIs', 'buildKpiSummary')
    .addItem('5. Run Classifier Tests', 'runClassifierTests')
    .addToUi();
}

function initWeek3Properties() {
  const props = PropertiesService.getScriptProperties();
  const defaults = {
    DRY_RUN: 'true',
    LLM_API_URL: '',
    LLM_API_KEY: '',
    LLM_MODEL: 'gpt-4o-mini',
    SENDER_NAME: '3SVK Ecosystem Platform'
  };

  Object.keys(defaults).forEach((key) => {
    if (props.getProperty(key) === null) {
      props.setProperty(key, defaults[key]);
    }
  });
}

function runWeek3Pipeline() {
  const runId = 'W3-RUN-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(W3_CONFIG.LOCK_TIMEOUT_MS)) {
    w3LogRunMetrics_(runId, 'ABORTED_LOCK', 0, 0, 0, 0, 'Lock held by another execution.');
    return { status: 'ABORTED_LOCK', runId: runId };
  }

  try {
    initWeek3Properties();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    w3EnsureSheets_(ss);

    const suppressionSet = w3LoadSuppressionIndex_(ss);
    const syncedBounces = w3SyncBouncesToSuppression_(ss, suppressionSet, runId);

    const replies = w3CollectPendingReplies_(ss);
    const stats = {
      totalClassified: 0,
      llmSuccess: 0,
      fallbackUsed: 0,
      routedToApproval: 0,
      addedToSuppression: syncedBounces,
      skippedAlreadyProcessed: 0
    };

    const approvalSheet = ss.getSheetByName(W3_CONFIG.SHEETS.APPROVAL);
    const existingApprovalKeys = w3LoadExistingApprovalKeys_(approvalSheet);
    const approvalRowsToAppend = [];
    const nowIso = new Date().toISOString();

    for (let i = 0; i < replies.length; i++) {
      const item = replies[i];
      const normalizedEmail = String(item.email || '').trim().toLowerCase();
      const domain = w3ExtractDomain_(normalizedEmail, item.rootDomain);
      const dedupeKey = `${item.sourceEventId}|${normalizedEmail}`;

      if (existingApprovalKeys.has(dedupeKey)) {
        stats.skippedAlreadyProcessed++;
        continue;
      }

      if (item.eventType === 'bounce') {
        if (w3AddToSuppression_(ss, suppressionSet, normalizedEmail, domain, 'BOUNCE', item.sourceEventId, runId)) {
          stats.addedToSuppression++;
        }
        continue;
      }

      const classification = classifyReplyIntent(item.replyText, stats);
      const maskedSnippet = w3MaskSensitiveText_(item.replyText);

      if (classification.intent === 'UNSUBSCRIBE') {
        if (w3AddToSuppression_(ss, suppressionSet, normalizedEmail, domain, 'UNSUBSCRIBE_REPLY', item.sourceEventId, runId)) {
          stats.addedToSuppression++;
        }
        w3UpdateCleanLeadStatus_(ss, normalizedEmail, 'SUPPRESSED', 'UNSUBSCRIBE_CLASSIFICATION', nowIso);
        continue;
      }

      const needsHumanApproval =
        W3_CONFIG.HIGH_VALUE_INTENTS.includes(classification.intent) ||
        classification.confidence < W3_CONFIG.THRESHOLDS.CONFIDENCE_REVIEW_CUTOFF;

      if (needsHumanApproval) {
        if (isSuppressed(normalizedEmail, domain, suppressionSet)) {
          continue;
        }

        const approvalId = 'APR-' + Utilities.getUuid().slice(0, 8).toUpperCase();
        const draftedReply = w3DraftFollowUpReply_(item, classification);

        approvalRowsToAppend.push([
          approvalId,
          runId,
          item.sourceEventId,
          item.companyName,
          item.contactName,
          normalizedEmail,
          item.tier,
          maskedSnippet,
          classification.intent,
          classification.confidence,
          classification.next_action,
          classification.source,
          draftedReply.subject,
          draftedReply.body,
          W3_CONFIG.APPROVAL_STATUS.PENDING,
          '',
          nowIso
        ]);

        existingApprovalKeys.add(dedupeKey);
        stats.routedToApproval++;
      }
    }

    w3AppendRows_(approvalSheet, approvalRowsToAppend);
    w3RecordClassifierStats_(stats);
    buildKpiSummary();

    const durationMs = Date.now() - startTime;
    const notes = `Classified=${stats.totalClassified} | LLM=${stats.llmSuccess} | Fallback=${stats.fallbackUsed} | ApprovalQueued=${stats.routedToApproval} | Suppressed=${stats.addedToSuppression}`;
    w3LogRunMetrics_(runId, 'SUCCESS', replies.length, stats.routedToApproval, stats.addedToSuppression, durationMs, notes);

    return {
      status: 'SUCCESS',
      runId: runId,
      stats: stats
    };
  } catch (err) {
    w3LogRunMetrics_(runId, 'ERROR', 0, 0, 0, Date.now() - startTime, `${err.name}: ${err.message}`);
    throw err;
  } finally {
    lock.releaseLock();
  }
}

function classifyReplyIntent(replyText, stats) {
  const tracker = stats || { totalClassified: 0, llmSuccess: 0, fallbackUsed: 0 };
  tracker.totalClassified++;

  const cleanText = String(replyText || '').trim();
  if (!cleanText) {
    tracker.fallbackUsed++;
    return {
      intent: 'UNKNOWN',
      confidence: 0.3,
      next_action: 'Route to manual review due to empty reply text',
      source: 'FALLBACK_EMPTY'
    };
  }

  const props = PropertiesService.getScriptProperties();
  const apiUrl = String(props.getProperty('LLM_API_URL') || '').trim();
  const apiKey = String(props.getProperty('LLM_API_KEY') || '').trim();
  const model = String(props.getProperty('LLM_MODEL') || 'gpt-4o-mini').trim();

  if (apiUrl && apiKey) {
    const quota = w3CheckAndIncrementDailyQuota_('W3_DAILY_LLM_CALLS', W3_CONFIG.THRESHOLDS.MAX_DAILY_LLM_CALLS);
    if (quota.allowed) {
      const llmResult = w3CallLlmClassifier_(apiUrl, apiKey, model, cleanText);
      if (llmResult.ok) {
        tracker.llmSuccess++;
        return Object.assign({}, llmResult.data, { source: 'LLM_API' });
      }
    }
  }

  tracker.fallbackUsed++;
  const fallbackResult = w3DeterministicClassify_(cleanText);
  return Object.assign({}, fallbackResult, { source: 'DETERMINISTIC_FALLBACK' });
}

function w3CallLlmClassifier_(apiUrl, apiKey, model, replyText) {
  const systemPrompt = [
    'You are a B2B reply triage classifier.',
    'Return ONLY a strict JSON object with keys: intent, confidence, next_action.',
    'Allowed intent values: INTERESTED_DEMO, SPONSOR_INQUIRY, NOT_NOW, UNSUBSCRIBE, UNKNOWN.',
    'confidence must be a number between 0 and 1.',
    'next_action must be a concise string under 160 characters.'
  ].join(' ');

  const payload = {
    model: model,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: w3MaskSensitiveText_(replyText) }
    ]
  };

  const response = w3FetchWithBackoff_(apiUrl, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${apiKey}` },
    payload: JSON.stringify(payload)
  });

  if (!response.ok) {
    return { ok: false, error: response.error };
  }

  try {
    const outer = JSON.parse(response.body);
    let rawContent = '';

    if (outer.choices && outer.choices[0] && outer.choices[0].message && outer.choices[0].message.content) {
      rawContent = outer.choices[0].message.content;
    } else if (outer.intent !== undefined) {
      rawContent = JSON.stringify(outer);
    } else if (outer.text) {
      rawContent = outer.text;
    }

    const stripped = String(rawContent)
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const parsed = JSON.parse(stripped);
    const validated = w3ValidateClassificationSchema_(parsed);
    if (!validated.valid) {
      return { ok: false, error: validated.error };
    }
    return { ok: true, data: validated.data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function w3ValidateClassificationSchema_(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { valid: false, error: 'Response is not a JSON object' };
  }

  const intent = String(obj.intent || '').trim().toUpperCase();
  const confidence = Number(obj.confidence);
  const nextAction = String(obj.next_action || '').trim();

  if (!W3_CONFIG.INTENTS.includes(intent)) {
    return { valid: false, error: 'Invalid intent enum' };
  }
  if (isNaN(confidence) || confidence < 0 || confidence > 1) {
    return { valid: false, error: 'Invalid confidence range' };
  }
  if (!nextAction) {
    return { valid: false, error: 'Missing next_action' };
  }

  return {
    valid: true,
    data: {
      intent: intent,
      confidence: Math.round(confidence * 100) / 100,
      next_action: nextAction.slice(0, 160)
    }
  };
}

function w3DeterministicClassify_(replyText) {
  const text = String(replyText || '').toLowerCase();

  if (/\b(unsubscribe|opt[\s-]?out|remove me|stop emailing|do not contact|take me off)\b/.test(text)) {
    return {
      intent: 'UNSUBSCRIBE',
      confidence: 0.96,
      next_action: 'Add to permanent Suppression_List and halt all outreach'
    };
  }

  if (/\b(sponsor|sponsorship|workshop|co-host|talent showcase|campus event|branding package)\b/.test(text)) {
    return {
      intent: 'SPONSOR_INQUIRY',
      confidence: 0.88,
      next_action: 'Queue sponsorship brief draft for human approval'
    };
  }

  if (/\b(demo|walkthrough|workflow audit|schedule a call|book a meeting|interested|let'?s connect|send the brief|next tuesday|next week)\b/.test(text)) {
    return {
      intent: 'INTERESTED_DEMO',
      confidence: 0.86,
      next_action: 'Queue workflow audit calendar proposal for human approval'
    };
  }

  if (/\b(not now|next quarter|busy right now|circle back|later this year|no budget|maybe later|not at this time)\b/.test(text)) {
    return {
      intent: 'NOT_NOW',
      confidence: 0.82,
      next_action: 'Defer follow-up and keep lead inactive for 60 days'
    };
  }

  return {
    intent: 'UNKNOWN',
    confidence: 0.52,
    next_action: 'Escalate ambiguous reply to Approval_Queue for human triage'
  };
}

function dispatchApprovedFollowUps() {
  const runId = 'W3-APR-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(W3_CONFIG.LOCK_TIMEOUT_MS)) {
    w3LogRunMetrics_(runId, 'ABORTED_LOCK', 0, 0, 0, 0, 'Lock held during approval dispatch.');
    return { status: 'ABORTED_LOCK', runId: runId };
  }

  try {
    initWeek3Properties();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    w3EnsureSheets_(ss);

    const isDryRun = w3IsDryRunEnabled_();
    const suppressionSet = w3LoadSuppressionIndex_(ss);
    const approvalSheet = ss.getSheetByName(W3_CONFIG.SHEETS.APPROVAL);
    const data = approvalSheet.getDataRange().getValues();

    if (data.length <= 1) {
      w3LogRunMetrics_(runId, 'NO_DATA', 0, 0, 0, Date.now() - startTime, 'Approval_Queue is empty.');
      return { status: 'NO_DATA', runId: runId, dispatched: 0 };
    }

    const colMap = w3GetColumnMap_(data[0]);
    let remainingQuota = isDryRun ? 9999 : MailApp.getRemainingDailyQuota();
    let dispatched = 0;
    let blocked = 0;
    const nowIso = new Date().toISOString();

    for (let r = 1; r < data.length; r++) {
      const status = String(data[r][colMap.approval_status] || '').trim().toUpperCase();
      if (status !== W3_CONFIG.APPROVAL_STATUS.APPROVED) continue;

      const sheetRow = r + 1;
      const email = String(data[r][colMap.email] || '').trim().toLowerCase();
      const domain = w3ExtractDomain_(email, '');

      if (isSuppressed(email, domain, suppressionSet)) {
        approvalSheet.getRange(sheetRow, colMap.approval_status + 1).setValue(W3_CONFIG.APPROVAL_STATUS.BLOCKED);
        approvalSheet.getRange(sheetRow, colMap.reviewed_at + 1).setValue(nowIso);
        blocked++;
        continue;
      }

      if (!isDryRun && remainingQuota <= W3_CONFIG.THRESHOLDS.MIN_MAIL_QUOTA_BUFFER) {
        break;
      }

      const subject = String(data[r][colMap.draft_subject] || '');
      const body = String(data[r][colMap.draft_body] || '');
      const sendRes = w3DispatchEmailSafely_(email, subject, body, isDryRun);

      if (sendRes.ok) {
        approvalSheet.getRange(sheetRow, colMap.approval_status + 1).setValue(W3_CONFIG.APPROVAL_STATUS.DISPATCHED);
        approvalSheet.getRange(sheetRow, colMap.reviewed_at + 1).setValue(nowIso);
        if (!isDryRun) remainingQuota--;
        dispatched++;
      }
    }

    buildKpiSummary();
    w3LogRunMetrics_(
      runId,
      'APPROVAL_DISPATCH_OK',
      data.length - 1,
      dispatched,
      blocked,
      Date.now() - startTime,
      `Mode=${isDryRun ? 'DRY_RUN' : 'LIVE'} | Dispatched=${dispatched} | BlockedSuppressed=${blocked}`
    );

    return { status: 'SUCCESS', runId: runId, dispatched: dispatched, blocked: blocked };
  } finally {
    lock.releaseLock();
  }
}

function isSuppressed(email, domain, preloadedIndex) {
  const index = preloadedIndex || w3LoadSuppressionIndex_(SpreadsheetApp.getActiveSpreadsheet());
  const normEmail = String(email || '').trim().toLowerCase();
  const normDomain = String(domain || '').trim().toLowerCase();

  if (normEmail && index.emails.has(normEmail)) return true;
  if (normDomain && index.domains.has(normDomain)) return true;
  return false;
}

function w3LoadSuppressionIndex_(ss) {
  const emails = new Set();
  const domains = new Set();
  const sheet = ss.getSheetByName(W3_CONFIG.SHEETS.SUPPRESSION);

  if (!sheet || sheet.getLastRow() <= 1) {
    return { emails: emails, domains: domains };
  }

  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  data.forEach(([email, domain]) => {
    if (email) emails.add(String(email).trim().toLowerCase());
    if (domain) domains.add(String(domain).trim().toLowerCase());
  });

  return { emails: emails, domains: domains };
}

function w3AddToSuppression_(ss, suppressionSet, email, domain, reason, sourceEventId, runId) {
  const normEmail = String(email || '').trim().toLowerCase();
  const normDomain = String(domain || '').trim().toLowerCase();
  if (!normEmail && !normDomain) return false;
  if (isSuppressed(normEmail, normDomain, suppressionSet)) return false;

  const sheet = ss.getSheetByName(W3_CONFIG.SHEETS.SUPPRESSION);
  const nowIso = new Date().toISOString();
  sheet.appendRow([normEmail, normDomain, reason, sourceEventId, runId, nowIso]);

  if (normEmail) suppressionSet.emails.add(normEmail);
  if (normDomain) suppressionSet.domains.add(normDomain);
  return true;
}

function w3SyncBouncesToSuppression_(ss, suppressionSet, runId) {
  let added = 0;
  const cleanSheet = ss.getSheetByName(W3_CONFIG.SHEETS.CLEAN);
  if (!cleanSheet || cleanSheet.getLastRow() <= 1) return 0;

  const data = cleanSheet.getDataRange().getValues();
  const colMap = w3GetColumnMap_(data[0]);
  if (colMap.outreach_status === undefined || colMap.email === undefined) return 0;

  for (let r = 1; r < data.length; r++) {
    const status = String(data[r][colMap.outreach_status] || '').trim().toUpperCase();
    if (status === 'BOUNCED') {
      const email = String(data[r][colMap.email] || '').trim().toLowerCase();
      const domain = w3ExtractDomain_(email, colMap.root_domain !== undefined ? data[r][colMap.root_domain] : '');
      const refId = colMap.dispatch_id !== undefined ? String(data[r][colMap.dispatch_id] || 'CLEAN_BOUNCE') : 'CLEAN_BOUNCE';
      if (w3AddToSuppression_(ss, suppressionSet, email, domain, 'BOUNCE_SYNC', refId, runId)) {
        added++;
      }
    }
  }
  return added;
}

function buildKpiSummary() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  w3EnsureSheets_(ss);

  const rawCount = w3CountDataRows_(ss.getSheetByName(W3_CONFIG.SHEETS.RAW));
  const cleanSheet = ss.getSheetByName(W3_CONFIG.SHEETS.CLEAN);
  const queueCount = w3CountDataRows_(ss.getSheetByName(W3_CONFIG.SHEETS.QUEUE));
  const escalationCount = w3CountDataRows_(ss.getSheetByName(W3_CONFIG.SHEETS.ESCALATIONS));
  const suppressionCount = w3CountDataRows_(ss.getSheetByName(W3_CONFIG.SHEETS.SUPPRESSION));

  let cleanCount = 0;
  let dispatchedCount = 0;
  let repliedCount = 0;
  const tierSums = {};
  const tierCounts = {};

  if (cleanSheet && cleanSheet.getLastRow() > 1) {
    const cleanData = cleanSheet.getDataRange().getValues();
    const colMap = w3GetColumnMap_(cleanData[0]);
    cleanCount = cleanData.length - 1;

    for (let r = 1; r < cleanData.length; r++) {
      const status = colMap.outreach_status !== undefined ? String(cleanData[r][colMap.outreach_status] || '').trim().toUpperCase() : '';
      if (['DISPATCHED', 'REPLIED', 'ESCALATED', 'BOUNCED', 'SUPPRESSED'].includes(status)) {
        dispatchedCount++;
      }
      if (status === 'REPLIED') {
        repliedCount++;
      }

      const tier = colMap.tier !== undefined ? String(cleanData[r][colMap.tier] || 'Unassigned') : 'Unassigned';
      const score = colMap.fit_score !== undefined ? Number(cleanData[r][colMap.fit_score]) || 0 : 0;
      tierSums[tier] = (tierSums[tier] || 0) + score;
      tierCounts[tier] = (tierCounts[tier] || 0) + 1;
    }
  }

  let approvedCount = 0;
  let pendingApprovalCount = 0;
  const approvalSheet = ss.getSheetByName(W3_CONFIG.SHEETS.APPROVAL);
  if (approvalSheet && approvalSheet.getLastRow() > 1) {
    const aprData = approvalSheet.getDataRange().getValues();
    const aprMap = w3GetColumnMap_(aprData[0]);
    for (let r = 1; r < aprData.length; r++) {
      const st = String(aprData[r][aprMap.approval_status] || '').trim().toUpperCase();
      if (st === W3_CONFIG.APPROVAL_STATUS.APPROVED || st === W3_CONFIG.APPROVAL_STATUS.DISPATCHED) {
        approvedCount++;
      } else if (st === W3_CONFIG.APPROVAL_STATUS.PENDING) {
        pendingApprovalCount++;
      }
    }
  }

  const props = PropertiesService.getScriptProperties();
  const totalClassified = parseInt(props.getProperty('W3_METRIC_TOTAL_CLASSIFIED') || '0', 10);
  const llmSuccess = parseInt(props.getProperty('W3_METRIC_LLM_SUCCESS') || '0', 10);
  const fallbackUsed = parseInt(props.getProperty('W3_METRIC_FALLBACK_USED') || '0', 10);
  const fallbackRate = totalClassified > 0 ? ((fallbackUsed / totalClassified) * 100).toFixed(1) + '%' : '0.0%';

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const llmCallsToday = parseInt(props.getProperty(`W3_DAILY_LLM_CALLS_${today}`) || '0', 10);
  const isDryRun = w3IsDryRunEnabled_();
  let remainingMailQuota = 'N/A (DRY_RUN)';
  try {
    remainingMailQuota = String(MailApp.getRemainingDailyQuota());
  } catch (e) {
    remainingMailQuota = 'UNAVAILABLE';
  }

  const pct = (num, den) => (den > 0 ? ((num / den) * 100).toFixed(1) + '%' : '0.0%');
  const nowIso = new Date().toISOString();

  const summaryRows = [
    ['3SVK ECOSYSTEM OPERATIONS KPI SUMMARY', '', '', nowIso],
    ['', '', '', ''],
    ['FUNNEL CONVERSION METRICS', 'Count', 'Stage Conversion', 'Notes'],
    ['Raw Leads', rawCount, '100.0%', 'Raw_Sample_Leads input rows'],
    ['Clean Leads', cleanCount, pct(cleanCount, rawCount), 'Passed hygiene and dedupe'],
    ['Queued Outreach', queueCount, pct(queueCount, cleanCount), 'Outreach_Queue records'],
    ['Dispatched', dispatchedCount, pct(dispatchedCount, queueCount || cleanCount), 'Reached DISPATCHED or terminal state'],
    ['Replied', repliedCount, pct(repliedCount, dispatchedCount), 'Partner replies recorded'],
    ['Escalated (48h SLA)', escalationCount, pct(escalationCount, dispatchedCount), 'Escalations tab count'],
    ['Approved (HITL)', approvedCount, pct(approvedCount, repliedCount || approvedCount + pendingApprovalCount), `Pending Review: ${pendingApprovalCount}`],
    ['', '', '', ''],
    ['AVERAGE FIT SCORE BY TIER', 'Lead Count', 'Avg Fit Score', ''],
    ...Object.keys(tierCounts).sort().map((tier) => [
      tier,
      tierCounts[tier],
      (tierSums[tier] / tierCounts[tier]).toFixed(1),
      ''
    ]),
    ['', '', '', ''],
    ['AI CLASSIFIER & QUOTA HEALTH', 'Value', 'Limit / Target', 'Status'],
    ['Total Replies Classified', totalClassified, '-', 'Cumulative'],
    ['LLM API Succeeded', llmSuccess, '-', 'Strict JSON validated'],
    ['Deterministic Fallback Used', fallbackUsed, '-', `Fallback Rate: ${fallbackRate}`],
    ['Daily LLM Calls Used', llmCallsToday, W3_CONFIG.THRESHOLDS.MAX_DAILY_LLM_CALLS, llmCallsToday < W3_CONFIG.THRESHOLDS.MAX_DAILY_LLM_CALLS ? 'HEALTHY' : 'CAPPED'],
    ['MailApp Remaining Daily Quota', remainingMailQuota, `Buffer >= ${W3_CONFIG.THRESHOLDS.MIN_MAIL_QUOTA_BUFFER}`, isDryRun ? 'DRY_RUN_ENABLED' : 'LIVE_MODE'],
    ['Permanent Suppression List Size', suppressionCount, 'Zero Re-Queue', 'ACTIVE']
  ];

  const opsSheet = ss.getSheetByName(W3_CONFIG.SHEETS.OPS_SUMMARY);
  opsSheet.clearContents();
  opsSheet.getRange(1, 1, summaryRows.length, 4).setValues(summaryRows);
  return { status: 'UPDATED', rowsWritten: summaryRows.length };
}

function runClassifierTests() {
  const testCases = [
    {
      name: 'Demo Interest',
      text: 'Hi team, thanks for reaching out. Can we schedule a call next Tuesday to review the workflow audit brief? Reach me at demo.user@acme.io.',
      expectedIntent: 'INTERESTED_DEMO'
    },
    {
      name: 'Workshop Sponsorship',
      text: 'We would love to explore a workshop sponsorship package for the upcoming cohort talent showcase.',
      expectedIntent: 'SPONSOR_INQUIRY'
    },
    {
      name: 'Deferred Timing',
      text: 'Looks interesting, but we are busy right now with no budget. Please circle back next quarter.',
      expectedIntent: 'NOT_NOW'
    },
    {
      name: 'Opt-Out Compliance',
      text: 'Please unsubscribe me and remove me from future emails immediately.',
      expectedIntent: 'UNSUBSCRIBE'
    },
    {
      name: 'Ambiguous Low Confidence',
      text: 'Received, forwarding internally to check.',
      expectedIntent: 'UNKNOWN'
    }
  ];

  const stats = { totalClassified: 0, llmSuccess: 0, fallbackUsed: 0 };
  const results = testCases.map((tc) => {
    const out = classifyReplyIntent(tc.text, stats);
    const schemaCheck = w3ValidateClassificationSchema_(out);
    const passed = schemaCheck.valid && out.intent === tc.expectedIntent;
    return {
      test: tc.name,
      expected: tc.expectedIntent,
      actual: out.intent,
      confidence: out.confidence,
      source: out.source,
      schemaValid: schemaCheck.valid,
      passed: passed
    };
  });

  Logger.log(JSON.stringify({ summary: stats, results: results }, null, 2));
  return results;
}

function w3CollectPendingReplies_(ss) {
  const collected = [];
  const webhookSheet =
    ss.getSheetByName(W3_CONFIG.SHEETS.WEBHOOK_LOG) ||
    ss.getSheetByName(W3_CONFIG.SHEETS.WEBHOOK_LOG_ALT);

  const cleanLookup = w3BuildCleanLeadLookup_(ss);

  if (webhookSheet && webhookSheet.getLastRow() > 1) {
    const data = webhookSheet.getDataRange().getValues();
    const colMap = w3GetColumnMap_(data[0]);

    for (let r = 1; r < data.length; r++) {
      const outcome = String(data[r][colMap.outcome] || '').trim().toUpperCase();
      if (outcome !== 'PROCESSED') continue;

      const eventType = String(data[r][colMap.event_type] || '').trim().toLowerCase();
      const targetRef = String(data[r][colMap.target_ref] || '').trim().toLowerCase();
      const eventId = String(data[r][colMap.event_id] || `WH-ROW-${r + 1}`);
      const summary = String(data[r][colMap.summary] || '');
      const cleanLead = cleanLookup[targetRef] || {};

      collected.push({
        sourceEventId: eventId,
        eventType: eventType,
        email: cleanLead.email || (targetRef.includes('@') ? targetRef : ''),
        rootDomain: cleanLead.rootDomain || '',
        companyName: cleanLead.companyName || 'Partner Organization',
        contactName: cleanLead.contactName || 'Partner Contact',
        tier: cleanLead.tier || 'Workflow_Audit',
        replyText: summary
      });
    }
  }

  if (collected.length === 0) {
    return [
      {
        sourceEventId: 'SYN-REP-001',
        eventType: 'partner_reply',
        email: 'meera@punecloudsaas.com',
        rootDomain: 'punecloudsaas.com',
        companyName: 'Pune Cloud SAAS PVT LTD',
        contactName: 'Meera Kulkarni',
        tier: 'Workflow_Audit',
        replyText: 'Interested in the workflow audit brief. Can we schedule a demo call next week? Call +91-98200-11223.'
      },
      {
        sourceEventId: 'SYN-REP-002',
        eventType: 'partner_reply',
        email: 'rohan@nextgenworkshops.org',
        rootDomain: 'nextgenworkshops.org',
        companyName: 'Nextgen Workshop Foundation',
        contactName: 'Rohan Joshi',
        tier: 'Workshop_Sponsor',
        replyText: 'We are evaluating workshop sponsorship tiers for Q1 campus cohorts. Please share details.'
      },
      {
        sourceEventId: 'SYN-REP-003',
        eventType: 'partner_reply',
        email: 'aarav@sahyadriedtech.in',
        rootDomain: 'sahyadriedtech.in',
        companyName: 'Sahyadri Edtech Labs',
        contactName: 'Aarav Deshmukh',
        tier: 'Partner_Referral',
        replyText: 'Thanks, forwarding to the dean office for review.'
      },
      {
        sourceEventId: 'SYN-REP-004',
        eventType: 'partner_reply',
        email: 'devansh@swiftops.in',
        rootDomain: 'swiftops.in',
        companyName: 'Swiftops MSME Solutions',
        contactName: 'Devansh Verma',
        tier: 'Workflow_Audit',
        replyText: 'Please unsubscribe me and do not contact our domain again.'
      },
      {
        sourceEventId: 'SYN-REP-005',
        eventType: 'bounce',
        email: 'invalid-box@marathalogistics.co.in',
        rootDomain: 'marathalogistics.co.in',
        companyName: 'Maratha Logistics B2B',
        contactName: 'Siddharth More',
        tier: 'Ecosystem_Explore',
        replyText: '550 5.1.1 User unknown'
      }
    ];
  }

  return collected;
}

function w3BuildCleanLeadLookup_(ss) {
  const lookup = {};
  const cleanSheet = ss.getSheetByName(W3_CONFIG.SHEETS.CLEAN);
  if (!cleanSheet || cleanSheet.getLastRow() <= 1) return lookup;

  const data = cleanSheet.getDataRange().getValues();
  const colMap = w3GetColumnMap_(data[0]);

  for (let r = 1; r < data.length; r++) {
    const email = colMap.email !== undefined ? String(data[r][colMap.email] || '').trim().toLowerCase() : '';
    const dispatchId = colMap.dispatch_id !== undefined ? String(data[r][colMap.dispatch_id] || '').trim().toLowerCase() : '';
    const record = {
      email: email,
      rootDomain: colMap.root_domain !== undefined ? String(data[r][colMap.root_domain] || '') : '',
      companyName: colMap.company_name !== undefined ? String(data[r][colMap.company_name] || '') : '',
      contactName: colMap.contact_name !== undefined ? String(data[r][colMap.contact_name] || '') : '',
      tier: colMap.tier !== undefined ? String(data[r][colMap.tier] || 'Workflow_Audit') : 'Workflow_Audit'
    };
    if (email) lookup[email] = record;
    if (dispatchId) lookup[dispatchId] = record;
  }
  return lookup;
}

function w3DraftFollowUpReply_(item, classification) {
  const firstName = (item.contactName || 'Team').split(' ')[0];

  if (classification.intent === 'SPONSOR_INQUIRY') {
    return {
      subject: `Re: [3SVK Ecosystem] Workshop Sponsorship Overview — ${item.companyName}`,
      body: [
        `Hi ${firstName},`,
        '',
        `Thank you for your interest in sponsoring an applied AI & Workflow Engineering workshop with the 3SVK Ecosystem cohort.`,
        `Attached/linked below is our non-commercial sponsorship brief outlining session formats, open-source project showcases, and PII-free partner attribution.`,
        '',
        `Please share two time slots that work for a 15-minute alignment call.`,
        '',
        `— 3SVK Ecosystem Partnerships Team`
      ].join('\n')
    };
  }

  if (classification.intent === 'INTERESTED_DEMO') {
    return {
      subject: `Re: [3SVK Ecosystem] Workflow Audit Walkthrough — ${item.companyName}`,
      body: [
        `Hi ${firstName},`,
        '',
        `Glad to hear the workflow audit brief is relevant for ${item.companyName}.`,
        `We can walk through our lead hygiene, deduplication, and automated SLA escalation blueprint in 20 minutes.`,
        '',
        `Let us know your preferred slot next week and we will send a calendar invite.`,
        '',
        `— 3SVK Ecosystem Automation Team`
      ].join('\n')
    };
  }

  return {
    subject: `Re: [3SVK Ecosystem] Following Up — ${item.companyName}`,
    body: [
      `Hi ${firstName},`,
      '',
      `Thank you for your note. Please let us know if we can share any additional technical documentation or route this to the right point of contact at ${item.companyName}.`,
      '',
      `— 3SVK Ecosystem Team`
    ].join('\n')
  };
}

function w3MaskSensitiveText_(text) {
  return String(text || '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[MASKED_EMAIL]')
    .replace(/(\+?\d[\d\s\-()]{7,}\d)/g, '[MASKED_PHONE]')
    .replace(/https?:\/\/\S+/gi, '[MASKED_URL]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function w3FetchWithBackoff_(url, options) {
  const fetchOpts = Object.assign({ muteHttpExceptions: true }, options || {});
  for (let attempt = 1; attempt <= W3_CONFIG.RETRY.MAX_ATTEMPTS; attempt++) {
    try {
      const res = UrlFetchApp.fetch(url, fetchOpts);
      const code = res.getResponseCode();
      if (code >= 200 && code < 300) {
        return { ok: true, statusCode: code, body: res.getContentText() };
      }
      if ((code === 429 || code >= 500) && attempt < W3_CONFIG.RETRY.MAX_ATTEMPTS) {
        const delayMs = W3_CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
        Utilities.sleep(delayMs);
        continue;
      }
      return { ok: false, statusCode: code, error: `HTTP ${code}` };
    } catch (err) {
      if (attempt < W3_CONFIG.RETRY.MAX_ATTEMPTS) {
        const delayMs = W3_CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1);
        Utilities.sleep(delayMs);
      } else {
        return { ok: false, statusCode: 0, error: err.message };
      }
    }
  }
  return { ok: false, statusCode: 0, error: 'Max retry attempts exhausted' };
}

function w3DispatchEmailSafely_(toEmail, subject, body, isDryRun) {
  if (isDryRun) {
    return { ok: true, mode: 'DRY_RUN' };
  }
  const senderName = PropertiesService.getScriptProperties().getProperty('SENDER_NAME') || '3SVK Ecosystem Platform';
  for (let attempt = 1; attempt <= W3_CONFIG.RETRY.MAX_ATTEMPTS; attempt++) {
    try {
      MailApp.sendEmail({ to: toEmail, subject: subject, body: body, name: senderName });
      return { ok: true, mode: 'LIVE' };
    } catch (err) {
      if (attempt < W3_CONFIG.RETRY.MAX_ATTEMPTS) {
        Utilities.sleep(W3_CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1));
      } else {
        return { ok: false, error: err.message };
      }
    }
  }
  return { ok: false, error: 'Max retry attempts exhausted' };
}

function w3CheckAndIncrementDailyQuota_(prefix, maxLimit) {
  const props = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const key = `${prefix}_${today}`;
  const current = parseInt(props.getProperty(key) || '0', 10);
  if (current >= maxLimit) {
    return { allowed: false, currentCount: current };
  }
  props.setProperty(key, String(current + 1));
  return { allowed: true, currentCount: current + 1 };
}

function w3RecordClassifierStats_(stats) {
  const props = PropertiesService.getScriptProperties();
  const addProp = (key, delta) => {
    const prev = parseInt(props.getProperty(key) || '0', 10);
    props.setProperty(key, String(prev + delta));
  };
  addProp('W3_METRIC_TOTAL_CLASSIFIED', stats.totalClassified);
  addProp('W3_METRIC_LLM_SUCCESS', stats.llmSuccess);
  addProp('W3_METRIC_FALLBACK_USED', stats.fallbackUsed);
}

function w3UpdateCleanLeadStatus_(ss, email, newStatus, eventType, timestampIso) {
  const cleanSheet = ss.getSheetByName(W3_CONFIG.SHEETS.CLEAN);
  if (!cleanSheet || cleanSheet.getLastRow() <= 1 || !email) return;

  const data = cleanSheet.getDataRange().getValues();
  const colMap = w3GetColumnMap_(data[0]);
  if (colMap.email === undefined || colMap.outreach_status === undefined) return;

  for (let r = 1; r < data.length; r++) {
    if (String(data[r][colMap.email] || '').trim().toLowerCase() === email) {
      cleanSheet.getRange(r + 1, colMap.outreach_status + 1).setValue(newStatus);
      if (colMap.last_event_at !== undefined) {
        cleanSheet.getRange(r + 1, colMap.last_event_at + 1).setValue(timestampIso);
      }
      if (colMap.last_event_type !== undefined) {
        cleanSheet.getRange(r + 1, colMap.last_event_type + 1).setValue(eventType);
      }
      break;
    }
  }
}

function w3LoadExistingApprovalKeys_(approvalSheet) {
  const keys = new Set();
  if (!approvalSheet || approvalSheet.getLastRow() <= 1) return keys;
  const data = approvalSheet.getDataRange().getValues();
  const colMap = w3GetColumnMap_(data[0]);
  if (colMap.source_event_id === undefined || colMap.email === undefined) return keys;

  for (let r = 1; r < data.length; r++) {
    const k = `${String(data[r][colMap.source_event_id] || '').trim()}|${String(data[r][colMap.email] || '').trim().toLowerCase()}`;
    keys.add(k);
  }
  return keys;
}

function w3EnsureSheets_(ss) {
  const schemas = {
    [W3_CONFIG.SHEETS.APPROVAL]: [
      'approval_id', 'run_id', 'source_event_id', 'company_name', 'contact_name',
      'email', 'tier', 'masked_reply_snippet', 'classified_intent', 'confidence',
      'next_action', 'classifier_source', 'draft_subject', 'draft_body',
      'approval_status', 'reviewed_at', 'queued_at'
    ],
    [W3_CONFIG.SHEETS.SUPPRESSION]: [
      'suppressed_email', 'suppressed_domain', 'reason', 'source_event_id', 'run_id', 'suppressed_at'
    ],
    [W3_CONFIG.SHEETS.OPS_SUMMARY]: [
      'metric', 'value', 'benchmark', 'notes'
    ],
    [W3_CONFIG.SHEETS.LOGS]: [
      'run_id', 'status', 'total_input', 'clean_written', 'review_written',
      'duration_ms', 'notes', 'timestamp'
    ]
  };

  Object.keys(schemas).forEach((name) => {
    let sheet = ss.getSheetByName(name);
    if (!sheet) sheet = ss.insertSheet(name);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, schemas[name].length).setValues([schemas[name]]);
      sheet.setFrozenRows(1);
    }
  });
}

function w3ExtractDomain_(email, fallbackDomain) {
  if (fallbackDomain && fallbackDomain !== 'FREE_MAIL_IGNORED') {
    return String(fallbackDomain).trim().toLowerCase();
  }
  if (email && email.includes('@')) {
    return email.split('@')[1].trim().toLowerCase();
  }
  return '';
}

function w3IsDryRunEnabled_() {
  const val = PropertiesService.getScriptProperties().getProperty('DRY_RUN');
  return val === null || String(val).toLowerCase() !== 'false';
}

function w3GetColumnMap_(headerRow) {
  const map = {};
  headerRow.forEach((h, idx) => {
    map[String(h).trim().toLowerCase()] = idx;
  });
  return map;
}

function w3CountDataRows_(sheet) {
  if (!sheet) return 0;
  return Math.max(0, sheet.getLastRow() - 1);
}

function w3AppendRows_(sheet, rows) {
  if (!rows || rows.length === 0) return;
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function w3LogRunMetrics_(runId, status, totalIn, writtenCount, secondaryCount, durationMs, notes) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  w3EnsureSheets_(ss);
  ss.getSheetByName(W3_CONFIG.SHEETS.LOGS).appendRow([
    runId, status, totalIn, writtenCount, secondaryCount, durationMs, notes, new Date().toISOString()
  ]);
}
