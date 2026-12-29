/**
 * ============================================================================
 * 3SVK Ecosystem Platform — Week 4 Capstone Deliverable (Task ID: TSK-19DE62A2)
 * Module: End-to-End Master Orchestrator, Health Diagnostics & Regression Suite
 * File: master_orchestrator.gs (Google Apps Script — V8 Runtime)
 *
 * Unifies:
 *  - Week 1 (workflow.gs): Hygiene, Deduplication, Scoring, Decoupled Ref IDs
 *  - Week 2 (outreach_webhook_engine.gs): State Machine, DRY_RUN, doPost, SLA
 *  - Week 3 (ai_triage_analytics.gs): AI Triage + Fallback, HITL, Suppression, KPIs
 *
 * Core Entrypoints:
 *  - onOpen()                       : Unified "3SVK Automation" admin menu
 *  - runEndToEndCapstone(options)   : Checkpointed, fault-isolated orchestrator
 *  - resumeCapstonePipeline()       : Resumes from last uncommitted stage
 *  - runHealthCheck(options)        : Preflight diagnostics -> System_Health tab
 *  - runCapstoneTests()             : 10-assertion automated regression suite
 *  - runVerificationPrivacyAudit()  : Zero-PII & certificates.json isolation check
 * ============================================================================
 */

const W4_CONFIG = {
  VERSION: '4.1.0',
  ORCHESTRATOR_LEASE_KEY: 'W4_ACTIVE_RUN_LEASE',
  CHECKPOINT_KEY: 'W4_CHECKPOINT_STATE',
  LEASE_TTL_MS: 6 * 60 * 1000, // 6 minutes (Apps Script standard execution cap)
  MAX_DAILY_ORCHESTRATION_RUNS: 24,
  SHEETS: {
    SYSTEM_HEALTH: 'System_Health',
    LOGS: 'Run_Logs',
    RAW: 'Raw_Sample_Leads',
    MASTER: 'Leads_Master',
    CLEAN: 'Clean_Leads',
    REVIEW: 'Review_Needed',
    QUEUE: 'Outreach_Queue',
    ESCALATIONS: 'Escalations',
    WEBHOOK_PREFERRED: 'Webhook_Logs',
    WEBHOOK_ALT: 'Webhook_Log',
    APPROVAL: 'Approval_Queue',
    SUPPRESSION: 'Suppression_List',
    OPS_SUMMARY: 'Ops_Summary'
  },
  REQUIRED_SCHEMAS: {
    Raw_Sample_Leads: [
      'company_name', 'contact_name', 'email', 'website', 'org_type',
      'team_size', 'automation_readiness', 'referral_source'
    ],
    Leads_Master: [
      'normalized_email', 'domain_company_key', 'company_name', 'root_domain',
      'assigned_tier', 'fit_score', 'added_at'
    ],
    Clean_Leads: [
      'run_id', 'company_name', 'contact_name', 'email', 'root_domain',
      'org_type', 'team_size', 'automation_readiness', 'fit_score', 'tier',
      'score_breakdown', 'enrichment_status', 'decoupled_partner_ref_id', 'processed_at',
      'outreach_status', 'dispatch_id', 'dispatched_at', 'last_event_at',
      'last_event_type', 'sla_escalated_at'
    ],
    Review_Needed: [
      'run_id', 'company_name', 'contact_name', 'email', 'root_domain',
      'org_type', 'conflict_type', 'reason', 'processed_at'
    ],
    Outreach_Queue: [
      'dispatch_id', 'run_id', 'partner_ref_id', 'company_name', 'contact_name',
      'email', 'tier', 'fit_score', 'delivery_mode', 'status', 'subject', 'body', 'queued_at'
    ],
    Escalations: [
      'sla_run_id', 'dispatch_id', 'partner_ref_id', 'company_name', 'email',
      'tier', 'dispatched_at', 'hours_elapsed', 'escalation_status', 'escalated_at'
    ],
    Webhook_Logs: [
      'event_id', 'outcome', 'event_type', 'target_ref', 'summary', 'received_at'
    ],
    Approval_Queue: [
      'approval_id', 'run_id', 'source_event_id', 'company_name', 'contact_name',
      'email', 'tier', 'masked_reply_snippet', 'classified_intent', 'confidence',
      'next_action', 'classifier_source', 'draft_subject', 'draft_body',
      'approval_status', 'reviewed_at', 'queued_at'
    ],
    Suppression_List: [
      'suppressed_email', 'suppressed_domain', 'reason', 'source_event_id', 'run_id', 'suppressed_at'
    ],
    Ops_Summary: ['metric', 'value', 'benchmark', 'notes'],
    Run_Logs: [
      'run_id', 'status', 'total_input', 'clean_written', 'review_written',
      'duration_ms', 'notes', 'timestamp'
    ],
    System_Health: [
      'category', 'component', 'status', 'details', 'recommendation', 'checked_at'
    ]
  },
  // Script Properties audited without ever printing secret values
  PROPERTY_SPECS: [
    { key: 'DRY_RUN', required: true, isSecret: false, placeholderPattern: null },
    { key: 'WEBHOOK_SHARED_TOKEN', required: true, isSecret: true, placeholderPattern: /change-me|replace/i },
    { key: 'VERIFICATION_HASH_SALT', required: true, isSecret: true, placeholderPattern: /replace-in-prod|demo-salt/i },
    { key: 'SLA_DIGEST_RECIPIENT', required: true, isSecret: true, placeholderPattern: /example\.com/i },
    { key: 'SENDER_NAME', required: false, isSecret: false, placeholderPattern: null },
    { key: 'ENRICHMENT_API_URL', required: false, isSecret: true, placeholderPattern: null },
    { key: 'ENRICHMENT_API_KEY', required: false, isSecret: true, placeholderPattern: null },
    { key: 'WEBHOOK_URL', required: false, isSecret: true, placeholderPattern: null },
    { key: 'LLM_API_URL', required: false, isSecret: true, placeholderPattern: null },
    { key: 'LLM_API_KEY', required: false, isSecret: true, placeholderPattern: null },
    { key: 'LLM_MODEL', required: false, isSecret: false, placeholderPattern: null }
  ],
  REQUIRED_FUNCTIONS: [
    'runTestPipeline',
    'normalizeLeadRecord_',
    'checkDuplicate_',
    'calculateRevenueFitScore_',
    'mapToDecoupledVerificationSchema_',
    'runWeek2Pipeline',
    'doPost',
    'checkSlaBreaches',
    'w2AssertTransition_',
    'w2ConstantTimeEqual_',
    'runWeek3Pipeline',
    'classifyReplyIntent',
    'w3ValidateClassificationSchema_',
    'w3DeterministicClassify_',
    'w3MaskSensitiveText_',
    'isSuppressed',
    'dispatchApprovedFollowUps',
    'buildKpiSummary'
  ]
};

/* ============================================================================
 * 1. CUSTOM GOOGLE SHEETS ADMIN MENU (onOpen)
 * ============================================================================ */

/**
 * Registers the unified "3SVK Automation" operator menu when the workbook opens.
 */
function onOpen() {
  const ui = SpreadsheetApp.getUi();
  const utilsMenu = ui.createMenu('Utilities & Maintenance')
    .addItem('Initialize All Properties (DRY_RUN=true)', 'initAllPlatformProperties')
    .addItem('Auto-Heal Missing Tabs & Headers', 'autoHealWorkspace')
    .addItem('Dispatch Approved Follow-Ups (Week 3)', 'dispatchApprovedFollowUps')
    .addItem('Run Privacy & Verification Audit', 'runVerificationPrivacyAudit')
    .addItem('Reset Saved Pipeline Checkpoint', 'clearPipelineCheckpoint')
    .addItem('Install Recommended Triggers (Hourly SLA + Daily Run)', 'installRecommendedTriggers');

  ui.createMenu('3SVK Automation')
    .addItem('1. Run Health Check', 'runHealthCheck')
    .addItem('2. Run Full Pipeline (End-to-End)', 'runEndToEndCapstone')
    .addItem('3. Resume Pipeline from Checkpoint', 'resumeCapstonePipeline')
    .addItem('4. Refresh KPIs (Ops_Summary)', 'refreshKpisMenuAction')
    .addItem('5. Run Test Suite (10 Assertions)', 'runCapstoneTests')
    .addSeparator()
    .addSubMenu(utilsMenu)
    .addToUi();
}

/**
 * Initializes all Week 1–3 Script Properties safely with DRY_RUN = true.
 */
function initAllPlatformProperties() {
  if (typeof initScriptPropertiesTemplate === 'function') initScriptPropertiesTemplate();
  if (typeof initWeek2Properties === 'function') initWeek2Properties();
  if (typeof initWeek3Properties === 'function') initWeek3Properties();
  w4NotifyUi_('3SVK Automation', 'All Script Properties initialized (DRY_RUN = true).');
}

/**
 * Menu callback to rebuild Ops_Summary and show confirmation toast.
 */
function refreshKpisMenuAction() {
  w4RequireFunction_('buildKpiSummary', 'ai_triage_analytics.gs');
  const result = buildKpiSummary();
  w4NotifyUi_('KPI Refresh', `Ops_Summary updated (${result.rowsWritten} rows).`);
  return result;
}

/* ============================================================================
 * 2. UNIFIED MASTER ORCHESTRATOR (runEndToEndCapstone)
 * ============================================================================ */

/**
 * Chains Week 1 -> Pre-Dispatch Suppression Guard -> Week 2 -> Week 3 -> Privacy Audit
 * inside isolated try/catch stage blocks with persistent checkpoints and an
 * expiring PropertiesService lease.
 *
 * Design Note (Concurrency):
 * Weeks 1–3 acquire and release LockService.getScriptLock() inside their own
 * finally blocks. An expiring PropertiesService lease prevents overlapping
 * master runs while allowing each week's inner ScriptLock to function cleanly.
 *
 * @param {Object=} options Optional config ({ resume: boolean, dispatchApproved: boolean }).
 *                          Time-driven trigger event objects are safely ignored.
 * @return {Object} Structured orchestration summary.
 */
function runEndToEndCapstone(options) {
  const isCustomOpts = Boolean(
    options &&
    typeof options === 'object' &&
    ('resume' in options || 'dispatchApproved' in options)
  );
  const opts = Object.assign({ resume: false, dispatchApproved: false }, isCustomOpts ? options : {});
  const startTime = Date.now();

  const existingCheckpoint = opts.resume ? w4LoadCheckpoint_() : null;
  const isResuming = Boolean(existingCheckpoint && existingCheckpoint.status === 'FAILED_RESUMABLE');
  const orchId = isResuming
    ? existingCheckpoint.orchestrationId
    : 'CAP-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');

  // 1. Acquire non-blocking orchestrator lease
  const leaseResult = w4AcquireOrchestratorLease_(orchId);
  if (!leaseResult.acquired) {
    w4LogRun_(orchId, 'ORCH_ABORTED_LEASE', 0, 0, 0, 0, leaseResult.reason);
    w4NotifyUi_('Pipeline Busy', leaseResult.reason);
    return { status: 'ABORTED_LEASE', orchestrationId: orchId, reason: leaseResult.reason };
  }

  // 2. Enforce daily orchestration cap
  const quota = w4CheckAndIncrementDailyQuota_('W4_DAILY_ORCH_RUNS', W4_CONFIG.MAX_DAILY_ORCHESTRATION_RUNS);
  if (!quota.allowed) {
    w4ReleaseOrchestratorLease_(orchId);
    const msg = `Daily orchestration cap reached (${quota.currentCount}/${W4_CONFIG.MAX_DAILY_ORCHESTRATION_RUNS}).`;
    w4LogRun_(orchId, 'ORCH_QUOTA_EXCEEDED', 0, 0, 0, 0, msg);
    w4NotifyUi_('Quota Limit', msg);
    return { status: 'QUOTA_EXCEEDED', orchestrationId: orchId, reason: msg };
  }

  const checkpoint = isResuming
    ? existingCheckpoint
    : {
        orchestrationId: orchId,
        status: 'IN_PROGRESS',
        startedAt: new Date().toISOString(),
        completedStages: [],
        warnings: [],
        failedStage: null,
        lastError: null
      };

  const completedSet = new Set(checkpoint.completedStages || []);
  const stageResults = {};
  let haltedByCriticalError = false;

  const stages = [
    {
      id: 'STAGE_0_PREFLIGHT',
      label: 'Preflight Health Check & Auto-Heal',
      critical: true,
      execute: () => {
        initAllPlatformProperties();
        const health = runHealthCheck({ autoHeal: true, silent: true });
        if (health.failCount > 0) {
          throw new Error(`Health check reported ${health.failCount} FAIL item(s). Inspect System_Health.`);
        }
        return { overall: health.overallStatus, warns: health.warnCount, fails: health.failCount };
      }
    },
    {
      id: 'STAGE_1_W1_INGESTION',
      label: 'Week 1: Hygiene, Deduplication & Fit Scoring',
      critical: true,
      execute: () => {
        w4RequireFunction_('runTestPipeline', 'workflow.gs');
        const res = runTestPipeline();
        if (res && (res.status === 'ABORTED_LOCK' || res.status === 'QUOTA_EXCEEDED')) {
          throw new Error(`Week 1 halted with status: ${res.status}`); } return res; } }, { id: 'STAGE_2_SUPPRESSION_SYNC', label: 'Cross-Week Guard: Pre-Dispatch Suppression Sync', critical: true, execute: () => w4PreFilterSuppressedCleanLeads_() }, { id: 'STAGE_3_W2_OUTREACH', label: 'Week 2: Idempotent Outreach Dispatch', critical: true, execute: () => { w4RequireFunction_('runWeek2Pipeline', 'outreach_webhook_engine.gs'); const res = runWeek2Pipeline(); if (res && res.status === 'ABORTED_LOCK') { throw new Error('Week 2 dispatch aborted due to active ScriptLock.'); } return res; } }, { id: 'STAGE_4_W2_SLA_CHECK', label: 'Week 2: 48-Hour SLA Escalation Check', critical: false, execute: () => { w4RequireFunction_('checkSlaBreaches', 'outreach_webhook_engine.gs'); return checkSlaBreaches(); } }, { id: 'STAGE_5_W3_TRIAGE', label: 'Week 3: AI Reply Triage, HITL & Suppression', critical: true, execute: () => { w4RequireFunction_('runWeek3Pipeline', 'ai_triage_analytics.gs'); const res = runWeek3Pipeline(); if (res && res.status === 'ABORTED_LOCK') { throw new Error('Week 3 triage aborted due to active ScriptLock.'); } return res; } }, { id: 'STAGE_5B_APPROVED_DISPATCH', label: 'Week 3 (Optional): Dispatch Approved Follow-Ups', critical: false, skip: () => !opts.dispatchApproved, execute: () => { w4RequireFunction_('dispatchApprovedFollowUps', 'ai_triage_analytics.gs'); return dispatchApprovedFollowUps(); } }, { id: 'STAGE_6_KPI_REFRESH', label: 'Week 3: Rebuild Ops_Summary KPIs', critical: false, execute: () => { w4RequireFunction_('buildKpiSummary', 'ai_triage_analytics.gs'); return buildKpiSummary(); } }, { id: 'STAGE_7_PRIVACY_AUDIT', label: 'Week 4: Verification Funnel & Zero-PII Audit', critical: false, execute: () => runVerificationPrivacyAudit({ silent: true }) } ];  try { for (let i = 0; i < stages.length; i++) { const stage = stages[i];  if (typeof stage.skip === 'function' && stage.skip()) { stageResults[stage.id] = { status: 'SKIPPED_OPTIONAL' }; continue; }  if (completedSet.has(stage.id)) { stageResults[stage.id] = { status: 'SKIPPED_ALREADY_COMMITTED' }; continue; }  const stageStart = Date.now(); try { const output = stage.execute(); const elapsed = Date.now() - stageStart;  stageResults[stage.id] = { status: 'COMMITTED', durationMs: elapsed, output: output }; completedSet.add(stage.id); checkpoint.completedStages = Array.from(completedSet); checkpoint.failedStage = null; checkpoint.lastError = null; checkpoint.updatedAt = new Date().toISOString(); w4SaveCheckpoint_(checkpoint);  w4LogRun_(orchId, `STEP_OK:${stage.id}`, 1, 1, 0, elapsed, `${stage.label} committed.`); } catch (stageErr) { const elapsed = Date.now() - stageStart; const errMsg = `${stageErr.name}: ${stageErr.message}`; stageResults[stage.id] = { status: 'FAILED', durationMs: elapsed, error: errMsg };  w4LogRun_(orchId, `STEP_ERR:${stage.id}`, 1, 0, 1, elapsed, `${stage.label} failed —${errMsg}`);

        if (stage.critical) {
          checkpoint.status = 'FAILED_RESUMABLE';
          checkpoint.failedStage = stage.id;
          checkpoint.lastError = errMsg;
          checkpoint.updatedAt = new Date().toISOString();
          w4SaveCheckpoint_(checkpoint);
          haltedByCriticalError = true;
          break;
        } else {
          checkpoint.warnings.push(`${stage.id}:${errMsg}`);
          checkpoint.updatedAt = new Date().toISOString();
          w4SaveCheckpoint_(checkpoint);
        }
      }
    }

    const totalMs = Date.now() - startTime;
    let finalStatus = 'COMPLETED';
    if (haltedByCriticalError) {
      finalStatus = 'FAILED_RESUMABLE';
    } else if (checkpoint.warnings.length > 0) {
      finalStatus = 'COMPLETED_WITH_WARNINGS';
    }

    checkpoint.status = finalStatus;
    checkpoint.finishedAt = new Date().toISOString();
    w4SaveCheckpoint_(checkpoint);

    const summaryNote = `Mode=${isResuming ? 'RESUME' : 'FRESH'} \vert{} Committed=${checkpoint.completedStages.length}/${stages.length} \vert{} Warnings=${checkpoint.warnings.length} | FailedStage=${checkpoint.failedStage \vert{}\vert{} 'NONE'}`; w4LogRun_(orchId, `ORCH_${finalStatus}`, stages.length, checkpoint.completedStages.length, checkpoint.warnings.length, totalMs, summaryNote);
    w4NotifyUi_(`Capstone ${finalStatus}`, summaryNote);  return { status: finalStatus, orchestrationId: orchId, durationMs: totalMs, resumed: isResuming, completedStages: checkpoint.completedStages, warnings: checkpoint.warnings, failedStage: checkpoint.failedStage, stageResults: stageResults }; } finally { w4ReleaseOrchestratorLease_(orchId); } }  /** * Resumes the last FAILED_RESUMABLE orchestration without re-running committed stages. */ function resumeCapstonePipeline() { return runEndToEndCapstone({ resume: true }); }  /** * Clears any saved checkpoint so the next run executes all stages from STAGE_0. */ function clearPipelineCheckpoint() { PropertiesService.getScriptProperties().deleteProperty(W4_CONFIG.CHECKPOINT_KEY); w4NotifyUi_('Checkpoint Cleared', 'Saved orchestration checkpoint has been reset.'); }  /** * Synchronizes Week 3 Suppression_List into Clean_Leads BEFORE Week 2 dispatches, * preventing previously opted-out or bounced emails/domains from entering Outreach_Queue. */ function w4PreFilterSuppressedCleanLeads_() { if (typeof w3LoadSuppressionIndex_ !== 'function' \vert{}\vert{} typeof isSuppressed !== 'function') { return { skipped: true, reason: 'Week 3 suppression helpers unavailable.' }; }  const lock = LockService.getScriptLock(); if (!lock.tryLock(30000)) { throw new Error('Could not acquire ScriptLock for pre-dispatch suppression sync.'); }  try { const ss = SpreadsheetApp.getActiveSpreadsheet(); const cleanSheet = ss.getSheetByName(W4_CONFIG.SHEETS.CLEAN); if (!cleanSheet \vert{}\vert{} cleanSheet.getLastRow() <= 1) { return { checked: 0, newlySuppressed: 0 }; }  const suppressionIndex = w3LoadSuppressionIndex_(ss); const data = cleanSheet.getDataRange().getValues(); const colMap = w4GetColumnMap_(data[0]); if (colMap.email === undefined \vert{}\vert{} colMap.outreach_status === undefined) { return { checked: 0, newlySuppressed: 0 }; }  const nowIso = new Date().toISOString(); let newlySuppressed = 0;  for (let r = 1; r < data.length; r++) { const status = String(data[r][colMap.outreach_status] \vert{}\vert{} 'NEW').trim().toUpperCase(); if (status !== 'NEW' && status !== 'QUEUED' && status !== '') continue;  const email = String(data[r][colMap.email] \vert{}\vert{} '').trim().toLowerCase(); const rawDomain = colMap.root_domain !== undefined ? String(data[r][colMap.root_domain] \vert{}\vert{} '') : ''; const domain = rawDomain && rawDomain !== 'FREE_MAIL_IGNORED' ? rawDomain.trim().toLowerCase() : (email.includes('@') ? email.split('@')[1] : '');  if (isSuppressed(email, domain, suppressionIndex)) { cleanSheet.getRange(r + 1, colMap.outreach_status + 1).setValue('SUPPRESSED'); if (colMap.last_event_at !== undefined) { cleanSheet.getRange(r + 1, colMap.last_event_at + 1).setValue(nowIso); } if (colMap.last_event_type !== undefined) { cleanSheet.getRange(r + 1, colMap.last_event_type + 1).setValue('PRE_DISPATCH_SUPPRESSION_GUARD'); } newlySuppressed++; } }  return { checked: data.length - 1, newlySuppressed: newlySuppressed }; } finally { lock.releaseLock(); } }  /* ============================================================================ * 3. SELF-HEALTH CHECK & PREFLIGHT DIAGNOSTICS (runHealthCheck) * ============================================================================ */  /** * Verifies required tabs & column headers, Weeks 1–3 function wiring, DRY_RUN * safety flag, Script Properties (strictly masked), daily quotas, triggers, and * checkpoint state—writing a snapshot to the System_Health tab. * * @param {Object=} options { autoHeal: boolean, silent: boolean } * @return {Object} Health diagnostics report. */ function runHealthCheck(options) { const isCustomOpts = Boolean( options && typeof options === 'object' && ('autoHeal' in options \vert{}\vert{} 'silent' in options) ); const opts = Object.assign({ autoHeal: false, silent: false }, isCustomOpts ? options : {}); const runId = 'HLTH-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss'); const startTime = Date.now(); const checkedAt = new Date().toISOString(); const ss = SpreadsheetApp.getActiveSpreadsheet();  if (opts.autoHeal) { autoHealWorkspace({ silent: true }); }  const checks = []; const pushCheck = (category, component, status, details, recommendation) => { checks.push({ category, component, status, details, recommendation }); };  // A. Module & Function Wiring const missingFns = W4_CONFIG.REQUIRED_FUNCTIONS.filter((fn) => !w4IsGlobalFunction_(fn)); if (missingFns.length === 0) { pushCheck('MODULES', 'Weeks 1–3 Functions', 'PASS', `All ${W4_CONFIG.REQUIRED_FUNCTIONS.length} core functions detected.`, 'None');
  } else {
    pushCheck('MODULES', 'Weeks 1–3 Functions', 'FAIL', `Missing: ${missingFns.join(', ')}`, 'Ensure workflow.gs, outreach_webhook_engine.gs, and ai_triage_analytics.gs are loaded.');
  }

  // B. Workbook Tabs & Required Header Validation
  Object.keys(W4_CONFIG.REQUIRED_SCHEMAS).forEach((expectedTab) => {
    const resolvedSheet = expectedTab === W4_CONFIG.SHEETS.WEBHOOK_PREFERRED
      ? (ss.getSheetByName(W4_CONFIG.SHEETS.WEBHOOK_PREFERRED) || ss.getSheetByName(W4_CONFIG.SHEETS.WEBHOOK_ALT))
      : ss.getSheetByName(expectedTab);

    if (!resolvedSheet) {
      pushCheck('SCHEMA', expectedTab, 'FAIL', 'Tab missing from workbook.', 'Run Utilities -> Auto-Heal Missing Tabs & Headers.');
      return;
    }

    const lastCol = resolvedSheet.getLastColumn();
    if (resolvedSheet.getLastRow() === 0 || lastCol === 0) {
      pushCheck('SCHEMA', resolvedSheet.getName(), 'FAIL', 'Tab exists but header row is empty.', 'Run autoHealWorkspace() to restore headers.');
      return;
    }

    if (expectedTab === W4_CONFIG.SHEETS.OPS_SUMMARY) {
      pushCheck('SCHEMA', expectedTab, 'PASS', `Tab present (${resolvedSheet.getLastRow()} rows).`, 'None');
      return;
    }

    // System_Health stores a banner in row 1 and column headers in row 2 once populated
    const headerRowIdx = (expectedTab === W4_CONFIG.SHEETS.SYSTEM_HEALTH && resolvedSheet.getLastRow() >= 2 &&
      String(resolvedSheet.getRange(2, 1).getValue()).trim().toLowerCase() === 'category') ? 2 : 1;

    const actualHeaders = resolvedSheet
      .getRange(headerRowIdx, 1, 1, lastCol)
      .getValues()[0]
      .map((h) => String(h).trim().toLowerCase());

    const requiredCols = W4_CONFIG.REQUIRED_SCHEMAS[expectedTab];
    const missingCols = requiredCols.filter((c) => !actualHeaders.includes(c));
    if (missingCols.length === 0) {
      pushCheck('SCHEMA', resolvedSheet.getName(), 'PASS', `All ${requiredCols.length} required columns verified (${Math.max(0, resolvedSheet.getLastRow() - headerRowIdx)} data rows).`, 'None');
    } else {
      pushCheck('SCHEMA', resolvedSheet.getName(), 'WARN', `Missing column(s): ${missingCols.join(', ')}`, 'Run autoHealWorkspace() to backfill columns.'); } });  // C. DRY_RUN Safety & Script Properties Hygiene (Secret Values Never Printed) const props = PropertiesService.getScriptProperties(); const dryRunVal = props.getProperty('DRY_RUN'); const isDryRunSafe = dryRunVal === null \vert{}\vert{} String(dryRunVal).trim().toLowerCase() !== 'false'; pushCheck( 'SAFETY', 'DRY_RUN Flag', isDryRunSafe ? 'PASS' : 'WARN', isDryRunSafe ? 'DRY_RUN is enabled (safe sandbox mode).' : 'DRY_RUN is FALSE (LIVE email dispatch active).', isDryRunSafe ? 'Keep true during testing/evaluation.' : 'Flip DRY_RUN=true before running synthetic test batches.' );  W4_CONFIG.PROPERTY_SPECS.forEach((spec) => { const val = props.getProperty(spec.key); const hasValue = val !== null && String(val).trim() !== '';  if (!hasValue) { pushCheck( 'PROPERTIES', spec.key, spec.required ? 'WARN' : 'PASS', spec.isSecret ? 'NOT_SET (secret masked)' : 'NOT_SET', spec.required ? `Configure ${spec.key} in Project Settings -> Script Properties.` : 'Optional; offline fallback/dry-run active.'
      );
      return;
    }

    const isPlaceholder = Boolean(spec.placeholderPattern && spec.placeholderPattern.test(String(val)));
    if (isPlaceholder) {
      pushCheck(
        'PROPERTIES',
        spec.key,
        'WARN',
        spec.isSecret ? `SET [len=${String(val).length}, demo placeholder detected]` : `${val} (placeholder)`, 'Rotate to a unique production value before live rollout.' ); } else { pushCheck( 'PROPERTIES', spec.key, 'PASS', spec.isSecret ? `SET [len=${String(val).length}, value redacted]` : `SET (${String(val)})`, 'None' ); } });  // D. Remaining Daily Quotas const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); try { const mailLeft = MailApp.getRemainingDailyQuota(); pushCheck( 'QUOTAS', 'MailApp Daily Remaining', mailLeft > 15 ? 'PASS' : 'WARN', `${mailLeft} emails remaining today (safety buffer = 10).`,
      mailLeft > 15 ? 'None' : 'Pause live outreach until daily quota resets.'
    );
  } catch (err) {
    pushCheck('QUOTAS', 'MailApp Daily Remaining', 'WARN', `Quota check error: ${err.message}`, 'Verify MailApp OAuth scope.'); }  const w1Runs = parseInt(props.getProperty(`DAILY_RUN_COUNT_${today}`) || '0', 10);
  const w1Fetches = parseInt(props.getProperty(`DAILY_URL_FETCH_${today}`) \vert{}\vert{} '0', 10); const w3Llm = parseInt(props.getProperty(`W3_DAILY_LLM_CALLS_${today}`) || '0', 10);
  const w4Orch = parseInt(props.getProperty(`W4_DAILY_ORCH_RUNS_${today}`) \vert{}\vert{} '0', 10);  pushCheck('QUOTAS', 'Week 1 Pipeline Runs', w1Runs < 50 ? 'PASS' : 'WARN', `${w1Runs}/50 used today.`, w1Runs < 50 ? 'None' : 'Daily cap reached.');
  pushCheck('QUOTAS', 'Week 1 UrlFetch Calls', w1Fetches < 200 ? 'PASS' : 'WARN', `${w1Fetches}/200 used today.`, w1Fetches < 200 ? 'None' : 'Daily cap reached.');
  pushCheck('QUOTAS', 'Week 3 LLM Calls', w3Llm < 100 ? 'PASS' : 'WARN', `${w3Llm}/100 used today.`, w3Llm < 100 ? 'None' : 'Deterministic fallback active.');
  pushCheck('QUOTAS', 'Week 4 Orchestrator Runs', w4Orch < W4_CONFIG.MAX_DAILY_ORCHESTRATION_RUNS ? 'PASS' : 'WARN', `${w4Orch}/${W4_CONFIG.MAX_DAILY_ORCHESTRATION_RUNS} used today.`, 'None');

  // E. Triggers & Saved Checkpoint State
  const triggers = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  const hasSlaTrigger = triggers.includes('checkSlaBreaches');
  pushCheck(
    'TRIGGERS',
    'SLA Escalation Trigger',
    hasSlaTrigger ? 'PASS' : 'WARN',
    hasSlaTrigger ? 'Time-driven trigger active for checkSlaBreaches.' : 'No hourly SLA trigger installed.',
    hasSlaTrigger ? 'None' : 'Run Utilities -> Install Recommended Triggers.'
  );

  const savedCp = w4LoadCheckpoint_();
  pushCheck(
    'STATE',
    'Last Orchestration Checkpoint',
    savedCp && savedCp.status === 'FAILED_RESUMABLE' ? 'WARN' : 'PASS',
    savedCp ? `${savedCp.orchestrationId} \vert{}${savedCp.status} | Stages=${(savedCp.completedStages \vert{}\vert{} []).length}` : 'No checkpoint recorded yet.', savedCp && savedCp.status === 'FAILED_RESUMABLE' ? 'Resolve error and click Resume Pipeline from Checkpoint.' : 'None' );  // Tally and write System_Health tab const passCount = checks.filter((c) => c.status === 'PASS').length; const warnCount = checks.filter((c) => c.status === 'WARN').length; const failCount = checks.filter((c) => c.status === 'FAIL').length; const overallStatus = failCount > 0 ? 'FAIL' : (warnCount > 0 ? 'WARN' : 'PASS');  const healthSheet = w4GetOrCreateSheet_(ss, W4_CONFIG.SHEETS.SYSTEM_HEALTH); healthSheet.clearContents();  const bannerAndHeaders = [ ['3SVK ECOSYSTEM — SYSTEM HEALTH DIAGNOSTICS', `Run: ${runId}`, `Overall: ${overallStatus}`, `PASS: ${passCount} | WARN: ${warnCount} \vert{} FAIL:${failCount}`, `DRY_RUN=${isDryRunSafe}`, checkedAt], ['category', 'component', 'status', 'details', 'recommendation', 'checked_at'] ]; const rows = bannerAndHeaders.concat(checks.map((c) => [c.category, c.component, c.status, c.details, c.recommendation, checkedAt])); healthSheet.getRange(1, 1, rows.length, 6).setValues(rows); healthSheet.setFrozenRows(2);  const summaryMsg = `Overall=${overallStatus} | PASS=${passCount} WARN=${warnCount} FAIL=${failCount}`; w4LogRun_(runId, `HEALTH_${overallStatus}`, checks.length, passCount, warnCount + failCount, Date.now() - startTime, summaryMsg);

  if (!opts.silent) {
    w4NotifyUi_(`Health Check: ${overallStatus}`, summaryMsg);
  }

  return { runId, overallStatus, passCount, warnCount, failCount, checks };
}

/**
 * Creates or backfills any missing tabs/headers across Weeks 1–4.
 */
function autoHealWorkspace(options) {
  const isCustomOpts = Boolean(options && typeof options === 'object' && 'silent' in options);
  const opts = Object.assign({ silent: false }, isCustomOpts ? options : {});
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  if (typeof ensureWorkspaceTabs_ === 'function') ensureWorkspaceTabs_(ss);
  if (typeof w2EnsureTabsAndColumns_ === 'function') w2EnsureTabsAndColumns_(ss);
  if (typeof w3EnsureSheets_ === 'function') w3EnsureSheets_(ss);

  const healthSheet = w4GetOrCreateSheet_(ss, W4_CONFIG.SHEETS.SYSTEM_HEALTH);
  if (healthSheet.getLastRow() === 0) {
    healthSheet.getRange(1, 1, 1, 6).setValues([W4_CONFIG.REQUIRED_SCHEMAS.System_Health]);
    healthSheet.setFrozenRows(1);
  }

  if (!opts.silent) {
    w4NotifyUi_('Auto-Heal Complete', 'Verified and restored all Week 1–4 tabs and headers.');
  }
  return { status: 'HEALED' };
}

/* ============================================================================
 * 4. VERIFICATION FUNNEL & ZERO-PII PRIVACY AUDIT
 * ============================================================================ */

/**
 * Confirms partner/CRM touchpoints remain isolated from public certificate
 * records (certificates.json) and contain no unmasked PII.
 */
function runVerificationPrivacyAudit(options) {
  const isCustomOpts = Boolean(options && typeof options === 'object' && 'silent' in options);
  const opts = Object.assign({ silent: false }, isCustomOpts ? options : {});
  const runId = 'PRIV-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const findings = [];

  // 1. Validate decoupled projection helper outputs zero PII
  if (typeof mapToDecoupledVerificationSchema_ === 'function') {
    const sampleLead = {
      companyName: 'Audit Synthetic Corp',
      contactName: 'Jane Synthetic',
      email: 'jane.synthetic@auditsynthetic.in',
      rootDomain: 'auditsynthetic.in',
      orgType: 'Training_Sponsor'
    };
    const projected = mapToDecoupledVerificationSchema_(sampleLead, { score: 92, tier: 'Workshop_Sponsor' }, runId);
    const serialized = JSON.stringify(projected).toLowerCase();

    if (serialized.includes('jane.synthetic@auditsynthetic.in') || serialized.includes('jane synthetic')) {
      findings.push('CRITICAL: PII leaked into mapToDecoupledVerificationSchema_() output.');
    }
    if (!projected.certificates_json_link || projected.certificates_json_link.pii_exposed !== false) {
      findings.push('CRITICAL: certificates_json_link.pii_exposed must explicitly be false.');
    }
    if (!/^3SVK-REF-[A-F0-9]{16}$/.test(projected.partner_ref_id || '')) {
      findings.push(`WARN: Unexpected partner_ref_id format (${projected.partner_ref_id}).`);
    }
  } else {
    findings.push('FAIL: mapToDecoupledVerificationSchema_() missing from workflow.gs.');
  }

  // 2. Scan Clean_Leads decoupled_partner_ref_id column for email/phone leakage
  const cleanSheet = ss.getSheetByName(W4_CONFIG.SHEETS.CLEAN);
  if (cleanSheet && cleanSheet.getLastRow() > 1) {
    const data = cleanSheet.getDataRange().getValues();
    const colMap = w4GetColumnMap_(data[0]);
    if (colMap.decoupled_partner_ref_id !== undefined) {
      for (let r = 1; r < data.length; r++) {
        const refVal = String(data[r][colMap.decoupled_partner_ref_id] || '').trim();
        if (refVal && (refVal.includes('@') || /\d{10}/.test(refVal))) {
          findings.push(`CRITICAL: Possible PII detected in Clean_Leads row ${r + 1} decoupled_partner_ref_id.`);
        }
      }
    }
  }

  // 3. Scan Approval_Queue masked_reply_snippet column for unmasked emails
  const aprSheet = ss.getSheetByName(W4_CONFIG.SHEETS.APPROVAL);
  if (aprSheet && aprSheet.getLastRow() > 1) {
    const data = aprSheet.getDataRange().getValues();
    const colMap = w4GetColumnMap_(data[0]);
    if (colMap.masked_reply_snippet !== undefined) {
      for (let r = 1; r < data.length; r++) {
        const snippet = String(data[r][colMap.masked_reply_snippet] || '');
        if (/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(snippet)) {
          findings.push(`WARN: Unmasked email found in Approval_Queue row ${r + 1}.`); } } } }  const status = findings.some((f) => f.startsWith('CRITICAL') \vert{}\vert{} f.startsWith('FAIL')) ? 'FAIL' : (findings.length > 0 ? 'WARN' : 'PASS');  const details = findings.length === 0 ? 'Zero PII detected in public verification projections and masked snippet logs.' : findings.join(' \vert{} ');  w4LogRun_(runId, `PRIVACY_${status}`, 3, findings.length === 0 ? 3 : 0, findings.length, Date.now() - startTime, details);
  if (!opts.silent) {
    w4NotifyUi_(`Privacy Audit: ${status}`, details.slice(0, 120));
  }

  return { runId, status, findings, details };
}

/* ============================================================================
 * 5. AUTOMATED END-TO-END REGRESSION SUITE (10 ASSERTIONS)
 * ============================================================================ */

/**
 * Self-contained regression suite verifying 10 critical behaviors across
 * Weeks 1–4 without polluting production data or sending live emails.
 */
function runCapstoneTests() {
  const runId = 'TEST-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const results = [];

  const assertTest = (id, name, fn) => {
    try {
      const detail = fn();
      results.push({ id, name, passed: true, detail: detail || 'OK' });
    } catch (err) {
      results.push({ id, name, passed: false, detail: err.message });
    }
  };

  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  // T1: Normalization, ccTLD root domain extraction, free-mail filtering & deduplication
  assertTest('T1', 'Normalization & Deduplication', () => {
    w4RequireFunction_('normalizeLeadRecord_', 'workflow.gs');
    w4RequireFunction_('checkDuplicate_', 'workflow.gs');

    const norm = normalizeLeadRecord_({
      company_name: '  deccan  ai labs ',
      contact_name: ' rhea  nair ',
      email: 'RHEA@DeccanAI.ac.in ',
      website: 'https://www.deccanai.ac.in/contact',
      org_type: 'College Partner',
      team_size: '45',
      automation_readiness: 'High'
    });
    expect(norm.email === 'rhea@deccanai.ac.in', 'Email not lowercased/trimmed.');
    expect(norm.rootDomain === 'deccanai.ac.in', `Expected ccTLD deccanai.ac.in, got ${norm.rootDomain}.`);
    expect(norm.companyName.includes('AI'), 'Expected AI acronym to stay uppercase.');

    const freemail = normalizeLeadRecord_({
      company_name: 'Solo Studio',
      contact_name: 'Sam',
      email: 'sam@gmail.com',
      website: ''
    });
    expect(freemail.rootDomain === '', 'Free-mail address without website should yield empty rootDomain.');

    const masterIdx = {
      emails: new Set(['existing@corp.in']),
      domainCompanyKeys: new Set([norm.domainCompanyKey])
    };
    const dupEmail = checkDuplicate_({ email: 'existing@corp.in', domainCompanyKey: '' }, masterIdx, new Set(), new Set());
    const dupKey = checkDuplicate_(norm, masterIdx, new Set(), new Set());
    expect(Boolean(dupEmail) && Boolean(dupKey), 'Failed to catch master email or domain+company duplicate.');
    return 'Hygiene, ccTLD parsing, free-mail filter & dual dedupe passed.';
  });

  // T2: Deterministic 0–100 revenue-fit scoring & tier routing
  assertTest('T2', 'Scoring Thresholds & Tiers', () => {
    w4RequireFunction_('calculateRevenueFitScore_', 'workflow.gs');

    const sponsor = calculateRevenueFitScore_({
      orgType: 'Training_Sponsor',
      teamSize: 120,
      automationReadiness: 'high',
      rootDomain: 'sponsorhub.org'
    });
    const lowFit = calculateRevenueFitScore_({
      orgType: 'MSME_SaaS',
      teamSize: 5,
      automationReadiness: 'low',
      rootDomain: 'smallshop.in'
    });
    expect(sponsor.score >= 90 && sponsor.score <= 100, `Unexpected sponsor score: ${sponsor.score}`);
    expect(sponsor.tier === 'Workshop_Sponsor', `Expected Workshop_Sponsor, got ${sponsor.tier}`);
    expect(lowFit.score < 70, `Expected low-fit score < 70, got ${lowFit.score}`); return `Sponsor=${sponsor.score} (${sponsor.tier}), LowFit=${lowFit.score}.`;
  });

  // T3: State machine duplicate-send prevention
  assertTest('T3', 'Duplicate-Send Prevention (Idempotency)', () => {
    w4RequireFunction_('w2AssertTransition_', 'outreach_webhook_engine.gs');

    w2AssertTransition_('NEW', 'QUEUED');
    w2AssertTransition_('QUEUED', 'DISPATCHED');

    let blockedRepeat = false;
    try { w2AssertTransition_('DISPATCHED', 'DISPATCHED'); } catch (e) { blockedRepeat = true; }
    let blockedBackward = false;
    try { w2AssertTransition_('REPLIED', 'QUEUED'); } catch (e) { blockedBackward = true; }

    expect(blockedRepeat && blockedBackward, 'State machine allowed repeat or backward transition.');
    return 'Forward transitions permitted; repeat & backward sends blocked.';
  });

  // T4: Webhook invalid-token rejection (HTTP 401) & constant-time comparison
  assertTest('T4', 'Webhook Token Rejection (401)', () => {
    w4RequireFunction_('doPost', 'outreach_webhook_engine.gs');
    w4RequireFunction_('w2ConstantTimeEqual_', 'outreach_webhook_engine.gs');

    expect(w2ConstantTimeEqual_('tokenA', 'tokenA') === true, 'Constant-time equality failed.');
    expect(w2ConstantTimeEqual_('tokenA', 'tokenB') === false, 'Constant-time mismatch failed.');

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const whSheetBefore = ss.getSheetByName(W4_CONFIG.SHEETS.WEBHOOK_PREFERRED);
    const preRows = whSheetBefore ? whSheetBefore.getLastRow() : 0;

    try {
      const response = doPost({
        parameter: { token: 'INVALID_REGRESSION_TEST_TOKEN' },
        postData: { contents: JSON.stringify({ event_type: 'partner_reply', email: 'test@example.com' }) }
      });
      const parsed = JSON.parse(response.getContent());
      expect(parsed.http_status === 401 && parsed.ok === false, `Expected HTTP 401 rejection, got ${parsed.http_status}`);
    } finally {
      // Clean up the synthetic UNAUTHORIZED probe row if appended
      const whSheetAfter = ss.getSheetByName(W4_CONFIG.SHEETS.WEBHOOK_PREFERRED);
      if (whSheetAfter && whSheetAfter.getLastRow() > Math.max(1, preRows)) {
        const lastRow = whSheetAfter.getLastRow();
        const outcome = String(whSheetAfter.getRange(lastRow, 2).getValue() || '');
        if (outcome === 'UNAUTHORIZED') {
          whSheetAfter.deleteRow(lastRow);
        }
      }
    }
    return 'Rejected invalid token with HTTP 401 and verified constant-time check.';
  });

  // T5: 48-hour SLA escalation threshold & state guard
  assertTest('T5', 'SLA Escalation Rule (48h)', () => {
    w4RequireFunction_('w2AssertTransition_', 'outreach_webhook_engine.gs');
    expect(typeof W2_CONFIG !== 'undefined' && W2_CONFIG.THRESHOLDS.SLA_BREACH_HOURS === 48, 'Expected 48h SLA constant.');

    w2AssertTransition_('DISPATCHED', 'ESCALATED');
    let blockedFromReplied = false;
    try { w2AssertTransition_('REPLIED', 'ESCALATED'); } catch (e) { blockedFromReplied = true; }

    const cutoffMs = W2_CONFIG.THRESHOLDS.SLA_BREACH_HOURS * 60 * 60 * 1000;
    expect(50 * 3600000 >= cutoffMs && 12 * 3600000 < cutoffMs, 'SLA threshold boundary evaluation mismatch.');
    expect(blockedFromReplied, 'REPLIED lead must never escalate.');
    return '48h cutoff & DISPATCHED->ESCALATED transition enforced.';
  });

  // T6: Suppression blocking for both email and domain
  assertTest('T6', 'Suppression Blocking (Email & Domain)', () => {
    w4RequireFunction_('isSuppressed', 'ai_triage_analytics.gs');
    const mockIdx = {
      emails: new Set(['optout@alpha.in']),
      domains: new Set(['blockedcorp.org'])
    };
    expect(isSuppressed('OPTOUT@alpha.in', 'alpha.in', mockIdx) === true, 'Email suppression failed.');
    expect(isSuppressed('anyone@blockedcorp.org', 'blockedcorp.org', mockIdx) === true, 'Domain suppression failed.');
    expect(isSuppressed('clean@partner.io', 'partner.io', mockIdx) === false, 'False positive on unsuppressed lead.');
    return 'Email, domain & clean pass-through checks passed.';
  });

  // T7: Fallback classifier & strict JSON schema validation
  assertTest('T7', 'Fallback Classifier & JSON Schema Validation', () => {
    w4RequireFunction_('w3DeterministicClassify_', 'ai_triage_analytics.gs');
    w4RequireFunction_('w3ValidateClassificationSchema_', 'ai_triage_analytics.gs');

    const cases = [
      ['Can we schedule a workflow audit demo next week?', 'INTERESTED_DEMO'],
      ['Interested in a workshop sponsorship package.', 'SPONSOR_INQUIRY'],
      ['No budget now, circle back next quarter.', 'NOT_NOW'],
      ['Please unsubscribe me from emails.', 'UNSUBSCRIBE'],
      ['Forwarding internally.', 'UNKNOWN']
    ];
    cases.forEach(([text, expected]) => {
      const out = w3DeterministicClassify_(text);
      expect(out.intent === expected, `Expected ${expected}, got${out.intent}`);
      expect(w3ValidateClassificationSchema_(out).valid === true, `Schema failed for ${expected}`);
    });

    expect(w3ValidateClassificationSchema_({ intent: 'FAKE_ENUM', confidence: 0.9, next_action: 'x' }).valid === false, 'Invalid enum not rejected.');
    expect(w3ValidateClassificationSchema_({ intent: 'UNKNOWN', confidence: 1.5, next_action: 'x' }).valid === false, 'Out-of-range confidence not rejected.');
    return '5/5 intents matched; malformed enum & >1.0 confidence rejected.';
  });

  // T8: Public PII-guard & certificates.json isolation
  assertTest('T8', 'Public PII-Guard & Decoupled Ref Schema', () => {
    const audit = runVerificationPrivacyAudit({ silent: true });
    expect(audit.status === 'PASS', `Privacy audit failed: ${audit.details}`);

    w4RequireFunction_('w3MaskSensitiveText_', 'ai_triage_analytics.gs');
    const masked = w3MaskSensitiveText_('Call +91 98765 43210 or email secret@domain.in via https://private.site/doc');
    expect(!masked.includes('secret@domain.in'), 'Email not masked.');
    expect(!masked.includes('98765'), 'Phone not masked.');
    expect(!masked.includes('https://'), 'URL not masked.');
    return 'Zero-PII certificates.json projection & snippet masking verified.';
  });

  // T9: DRY_RUN safety guard verification
  assertTest('T9', 'DRY_RUN Safety Flag Guard', () => {
    const w2Dry = typeof w2IsDryRunEnabled_ === 'function' ? w2IsDryRunEnabled_() : true;
    const w3Dry = typeof w3IsDryRunEnabled_ === 'function' ? w3IsDryRunEnabled_() : true;
    expect(w2Dry === true && w3Dry === true, 'DRY_RUN must remain true during regression testing.');
    return 'DRY_RUN confirmed true across outreach & approval dispatchers.';
  });

  // T10: Human-in-the-loop approval gate & KPI summary tab rebuild
  assertTest('T10', 'HITL Approval Gate & KPI Summary Tab', () => {
    expect(typeof W3_CONFIG !== 'undefined' && W3_CONFIG.APPROVAL_STATUS.PENDING === 'PENDING_REVIEW', 'Expected PENDING_REVIEW gate.');
    expect(W3_CONFIG.THRESHOLDS.CONFIDENCE_REVIEW_CUTOFF === 0.75, 'Expected confidence review cutoff 0.75.');
    const kpiRes = buildKpiSummary();
    expect(kpiRes && kpiRes.status === 'UPDATED' && kpiRes.rowsWritten > 10, 'Ops_Summary KPI rebuild failed.');
    return `Approval gate verified; Ops_Summary rebuilt (${kpiRes.rowsWritten} rows).`; });  const passedCount = results.filter((r) => r.passed).length; const failedCount = results.length - passedCount; const overall = failedCount === 0 ? 'ALL_PASSED' : 'FAILURES_DETECTED'; const durationMs = Date.now() - startTime;  w4LogRun_( runId, `TESTS_${overall}`,
    results.length,
    passedCount,
    failedCount,
    durationMs,
    results.map((r) => `${r.id}:${r.passed ? 'PASS' : 'FAIL'}`).join(', ')
  );

  const report = { runId, status: overall, total: results.length, passed: passedCount, failed: failedCount, durationMs, results };
  Logger.log(JSON.stringify(report, null, 2));
  w4NotifyUi_(
    `Capstone Tests: ${passedCount}/${results.length} Passed`,
    failedCount === 0 ? 'All regression assertions passed.' : `Failures: ${results.filter((r) => !r.passed).map((r) => r.id).join(', ')}` ); return report; }  /* ============================================================================ * 6. TRIGGER MANAGEMENT & INTERNAL UTILITIES * ============================================================================ */  /** * Idempotently installs recommended production triggers: *  - checkSlaBreaches(): every 1 hour *  - runEndToEndCapstone(): daily at 08:00 (script timezone) */ function installRecommendedTriggers() { const existing = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction()); const installed = [];  if (!existing.includes('checkSlaBreaches')) { ScriptApp.newTrigger('checkSlaBreaches').timeBased().everyHours(1).create(); installed.push('checkSlaBreaches (hourly)'); } if (!existing.includes('runEndToEndCapstone')) { ScriptApp.newTrigger('runEndToEndCapstone').timeBased().everyDays(1).atHour(8).create(); installed.push('runEndToEndCapstone (daily 08:00)'); }  const msg = installed.length > 0 ? `Installed: ${installed.join(', ')}` : 'Recommended triggers already installed.';
  w4NotifyUi_('Trigger Setup', msg);
  return { installed };
}

function w4AcquireOrchestratorLease_(orchId) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return { acquired: false, reason: 'Could not acquire short lock to check orchestrator lease.' };
  }
  try {
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty(W4_CONFIG.ORCHESTRATOR_LEASE_KEY);
    if (raw) {
      try {
        const lease = JSON.parse(raw);
        if (lease.expiresAtMs && Date.now() < lease.expiresAtMs) {
          return { acquired: false, reason: `Orchestrator lease held by ${lease.orchId} until${new Date(lease.expiresAtMs).toISOString()}.` };
        }
      } catch (ignore) {}
    }
    props.setProperty(W4_CONFIG.ORCHESTRATOR_LEASE_KEY, JSON.stringify({
      orchId,
      expiresAtMs: Date.now() + W4_CONFIG.LEASE_TTL_MS
    }));
    return { acquired: true };
  } finally {
    lock.releaseLock();
  }
}

function w4ReleaseOrchestratorLease_(orchId) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty(W4_CONFIG.ORCHESTRATOR_LEASE_KEY);
    if (!raw) return;
    const lease = JSON.parse(raw);
    if (lease.orchId === orchId) {
      props.deleteProperty(W4_CONFIG.ORCHESTRATOR_LEASE_KEY);
    }
  } catch (ignore) {
  } finally {
    lock.releaseLock();
  }
}

function w4CheckAndIncrementDailyQuota_(prefix, maxLimit) {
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

function w4SaveCheckpoint_(checkpointObj) {
  PropertiesService.getScriptProperties().setProperty(W4_CONFIG.CHECKPOINT_KEY, JSON.stringify(checkpointObj));
}

function w4LoadCheckpoint_() {
  const raw = PropertiesService.getScriptProperties().getProperty(W4_CONFIG.CHECKPOINT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function w4IsGlobalFunction_(fnName) {
  try {
    return typeof globalThis[fnName] === 'function';
  } catch (e) {
    return false;
  }
}

function w4RequireFunction_(fnName, sourceFile) {
  if (!w4IsGlobalFunction_(fnName)) {
    throw new Error(`Required function "${fnName}" missing. Verify ${sourceFile} is loaded in this project.`);
  }
}

function w4GetOrCreateSheet_(ss, sheetName) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) sheet = ss.insertSheet(sheetName);
  return sheet;
}

function w4GetColumnMap_(headerRow) {
  const map = {};
  headerRow.forEach((h, idx) => {
    map[String(h).trim().toLowerCase()] = idx;
  });
  return map;
}

function w4LogRun_(runId, status, totalIn, writtenCount, secondaryCount, durationMs, notes) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const logSheet = w4GetOrCreateSheet_(ss, W4_CONFIG.SHEETS.LOGS);
  if (logSheet.getLastRow() === 0) {
    logSheet.getRange(1, 1, 1, 8).setValues([W4_CONFIG.REQUIRED_SCHEMAS.Run_Logs]);
    logSheet.setFrozenRows(1);
  }
  logSheet.appendRow([
    runId, status, totalIn, writtenCount, secondaryCount, durationMs, notes, new Date().toISOString()
  ]);
}

function w4NotifyUi_(title, message) {
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(String(message), String(title), 6);
  } catch (ignore) {
    Logger.log(`[${title}]${message}`);
  }
}
