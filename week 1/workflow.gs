/**
 * ============================================================================
 * 3SVK Ecosystem Platform — Week 1 Deliverable (Task ID: TSK-DCF9295F)
 * Module: B2B Lead Enrichment, Deduplication & Automated Verification Funnel
 * File: workflow.gs (Google Apps Script — V8 Runtime)
 *
 * Architecture:
 *  1. Data Hygiene & Normalization (trimming, casing, email/domain parsing)
 *  2. Deduplication & Routing (Leads_Master lookup -> Clean_Leads / Review_Needed)
 *  3. Deterministic Revenue-Fit Scoring (0–100 + tier tagging)
 *  4. Resilience & Quota Guards (LockService, PropertiesService, backoff, Run_Logs)
 *  5. Decoupled Verification Funnel Schema (PII-free mapping for certificates.json)
 * ============================================================================
 */

const CONFIG = {
  SHEETS: {
    RAW: 'Raw_Sample_Leads',
    MASTER: 'Leads_Master',
    CLEAN: 'Clean_Leads',
    REVIEW: 'Review_Needed',
    LOGS: 'Run_Logs'
  },
  QUOTA: {
    MAX_DAILY_RUNS: 50,
    MAX_DAILY_URL_FETCHES: 200,
    LOCK_TIMEOUT_MS: 30000
  },
  RETRY: {
    MAX_ATTEMPTS: 3,
    BASE_DELAY_MS: 1000
  },
  // Free-mail domains ignored when extracting corporate root domains
  FREE_EMAIL_DOMAINS: new Set([
    'gmail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com',
    'live.com', 'icloud.com', 'protonmail.com', 'proton.me', 'rediffmail.com',
    'aol.com', 'zoho.com', 'mail.com'
  ]),
  // Acronyms preserved during company/contact title-casing
  PRESERVE_ACRONYMS: new Set([
    'AI', 'ML', 'IT', 'B2B', 'SAAS', 'MSME', 'API', 'LLP', 'LLC', 'INC', 'PVT', 'LTD', 'IIT', 'NIT', 'STEM', 'HR'
  ])
};

/**
 * Adds a custom menu to the bound Google Sheet for one-click execution.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('3SVK Workflow')
    .addItem('1. Seed Sample Data & Tabs', 'seedSampleWorkspace')
    .addItem('2. Run Test Pipeline', 'runTestPipeline')
    .addItem('3. Initialize Script Properties Template', 'initScriptPropertiesTemplate')
    .addToUi();
}

/**
 * Initializes placeholder keys in PropertiesService without hardcoding secrets.
 * Reviewers or admins can populate real values under Project Settings > Script Properties.
 */
function initScriptPropertiesTemplate() {
  const props = PropertiesService.getScriptProperties();
  const defaults = {
    ENRICHMENT_API_URL: '',
    ENRICHMENT_API_KEY: '',
    WEBHOOK_URL: '',
    VERIFICATION_HASH_SALT: '3svk-demo-salt-replace-in-prod'
  };

  Object.keys(defaults).forEach((key) => {
    if (props.getProperty(key) === null) {
      props.setProperty(key, defaults[key]);
    }
  });
  Logger.log('Script Properties template initialized.');
}

/* ============================================================================
 * MAIN RUNNER: runTestPipeline()
 * ============================================================================ */

/**
 * End-to-end sample runner.
 * Acquires a script lock, validates daily quota, auto-seeds synthetic data if
 * Raw_Sample_Leads is empty, processes leads, and writes structured logs.
 */
function runTestPipeline() {
  const runId = 'RUN-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmmss');
  const startTime = Date.now();
  const lock = LockService.getScriptLock();

  // 1. Concurrency Guard
  if (!lock.tryLock(CONFIG.QUOTA.LOCK_TIMEOUT_MS)) {
    logRunMetrics_(runId, 'ABORTED_LOCK', 0, 0, 0, 0, 'Another pipeline execution holds the lock.');
    return { status: 'ABORTED_LOCK', runId: runId };
  }

  try {
    // 2. Quota Guard
    const quotaCheck = checkAndIncrementDailyQuota_('DAILY_RUN_COUNT', CONFIG.QUOTA.MAX_DAILY_RUNS);
    if (!quotaCheck.allowed) {
      logRunMetrics_(runId, 'QUOTA_EXCEEDED', 0, 0, 0, 0, quotaCheck.message);
      return { status: 'QUOTA_EXCEEDED', runId: runId };
    }

    // 3. Ensure all required tabs exist & seed synthetic data if Raw tab is empty
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ensureWorkspaceTabs_(ss);
    const rawSheet = ss.getSheetByName(CONFIG.SHEETS.RAW);
    if (rawSheet.getLastRow() <= 1) {
      seedSampleWorkspace();
    }

    // 4. Load Master deduplication index
    const masterSheet = ss.getSheetByName(CONFIG.SHEETS.MASTER);
    const masterIndex = buildMasterIndex_(masterSheet);

    // 5. Read incoming raw leads
    const rawValues = rawSheet.getDataRange().getValues();
    if (rawValues.length <= 1) {
      logRunMetrics_(runId, 'NO_DATA', 0, 0, 0, Date.now() - startTime, 'Raw_Sample_Leads is empty.');
      return { status: 'NO_DATA', runId: runId };
    }

    const headers = rawValues[0].map((h) => String(h).trim().toLowerCase());
    const cleanRows = [];
    const masterAdditions = [];
    const reviewRows = [];
    const verificationPayloads = [];

    const batchEmails = new Set();
    const batchDomainCompanyKeys = new Set();
    const processedAt = new Date().toISOString();

    // 6. Process each row
    for (let i = 1; i < rawValues.length; i++) {
      const rowObj = rowToObject_(headers, rawValues[i]);
      const normalized = normalizeLeadRecord_(rowObj);
      const validationIssues = validateLeadRecord_(normalized);

      // Route incomplete/invalid records to Review_Needed
      if (validationIssues.length > 0) {
        reviewRows.push([
          runId,
          normalized.companyName || rowObj.company_name || '',
          normalized.contactName || rowObj.contact_name || '',
          normalized.email || rowObj.email || '',
          normalized.rootDomain,
          normalized.orgType,
          'INVALID_DATA',
          validationIssues.join('; '),
          processedAt
        ]);
        continue;
      }

      // Deduplicate against Leads_Master and within current batch
      const dupReason = checkDuplicate_(normalized, masterIndex, batchEmails, batchDomainCompanyKeys);
      if (dupReason) {
        reviewRows.push([
          runId,
          normalized.companyName,
          normalized.contactName,
          normalized.email,
          normalized.rootDomain,
          normalized.orgType,
          'DUPLICATE_CONFLICT',
          dupReason,
          processedAt
        ]);
        continue;
      }

      // Deterministic Revenue-Fit Scoring (0–100)
      const scoreResult = calculateRevenueFitScore_(normalized);

      // Optional External Enrichment (guarded by PropertiesService + exponential backoff)
      const enrichmentStatus = enrichLeadSafely_(normalized);

      // Build Decoupled Verification Funnel Schema (zero PII)
      const verificationRecord = mapToDecoupledVerificationSchema_(normalized, scoreResult, runId);
      verificationPayloads.push(verificationRecord);

      // Register in batch dedupe sets
      batchEmails.add(normalized.email);
      if (normalized.domainCompanyKey) {
        batchDomainCompanyKeys.add(normalized.domainCompanyKey);
      }

      cleanRows.push([
        runId,
        normalized.companyName,
        normalized.contactName,
        normalized.email,
        normalized.rootDomain || 'FREE_MAIL_IGNORED',
        normalized.orgType,
        normalized.teamSize,
        normalized.automationReadiness,
        scoreResult.score,
        scoreResult.tier,
        scoreResult.breakdown,
        enrichmentStatus,
        verificationRecord.partner_ref_id,
        processedAt
      ]);

      masterAdditions.push([
        normalized.email,
        normalized.domainCompanyKey,
        normalized.companyName,
        normalized.rootDomain,
        scoreResult.tier,
        scoreResult.score,
        processedAt
      ]);
    }

    // 7. Batch-write outputs (minimizes SpreadsheetApp I/O)
    appendRows_(ss.getSheetByName(CONFIG.SHEETS.CLEAN), cleanRows);
    appendRows_(ss.getSheetByName(CONFIG.SHEETS.REVIEW), reviewRows);
    appendRows_(masterSheet, masterAdditions);

    // 8. Optional Webhook Notification (only fires if WEBHOOK_URL is set in Script Properties)
    notifyWebhookSafely_({
      run_id: runId,
      processed: rawValues.length - 1,
      clean_count: cleanRows.length,
      review_count: reviewRows.length,
      decoupled_partner_refs: verificationPayloads.slice(0, 5) // sample PII-free payload
    });

    const durationMs = Date.now() - startTime;
    const summaryNote = `Processed ${rawValues.length - 1} rows | Daily runs used: ${quotaCheck.currentCount}/${CONFIG.QUOTA.MAX_DAILY_RUNS}`;
    logRunMetrics_(runId, 'SUCCESS', rawValues.length - 1, cleanRows.length, reviewRows.length, durationMs, summaryNote);

    Logger.log(`[${runId}] Complete: ${cleanRows.length} clean, ${reviewRows.length} review (${durationMs}ms).`);
    return {
      status: 'SUCCESS',
      runId: runId,
      cleanCount: cleanRows.length,
      reviewCount: reviewRows.length,
      sampleVerificationRecord: verificationPayloads[0] || null
    };
  } catch (err) {
    const durationMs = Date.now() - startTime;
    logRunMetrics_(runId, 'ERROR', 0, 0, 0, durationMs, `${err.name}: ${err.message}`);
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * 1. DATA HYGIENE & NORMALIZATION
 * ============================================================================ */

/**
 * Normalizes a single raw lead object.
 * @param {Object} raw
 * @return {Object} normalized lead record
 */
function normalizeLeadRecord_(raw) {
  const companyName = normalizeTitleCase_(raw.company_name || '');
  const contactName = normalizeTitleCase_(raw.contact_name || '');
  const email = String(raw.email || '').trim().toLowerCase();
  const website = String(raw.website || '').trim().toLowerCase();
  const orgType = normalizeOrgType_(raw.org_type || '');
  const teamSize = parseInt(String(raw.team_size || '0').replace(/[^0-9]/g, ''), 10) || 0;
  const automationReadiness = String(raw.automation_readiness || 'low').trim().toLowerCase();
  const referralSource = String(raw.referral_source || 'direct').trim().toLowerCase();

  const rootDomain = extractRootDomain_(email, website);
  const companySlug = companyName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const domainCompanyKey = rootDomain ? `${rootDomain}|${companySlug}` : '';

  return {
    companyName: companyName,
    contactName: contactName,
    email: email,
    website: website,
    rootDomain: rootDomain,
    domainCompanyKey: domainCompanyKey,
    orgType: orgType,
    teamSize: teamSize,
    automationReadiness: automationReadiness,
    referralSource: referralSource
  };
}

/**
 * Collapses whitespace and applies smart Title Case while preserving B2B acronyms.
 */
function normalizeTitleCase_(str) {
  return String(str)
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      const upper = word.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (CONFIG.PRESERVE_ACRONYMS.has(upper)) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

/**
 * Standardizes organization categories for deterministic scoring.
 */
function normalizeOrgType_(rawType) {
  const t = String(rawType).trim().toLowerCase();
  if (/edtech|college|university|institute|campus|academy/.test(t)) return 'EdTech_College';
  if (/sponsor|training|workshop|community|foundation/.test(t)) return 'Training_Sponsor';
  if (/msme|saas|startup|software|tech|agency|sme/.test(t)) return 'MSME_SaaS';
  return 'Other_B2B';
}

/**
 * Extracts a clean corporate root domain from website or email,
 * ignoring free-mail providers (gmail, yahoo, outlook, etc.).
 */
function extractRootDomain_(email, website) {
  let candidate = '';

  // Prefer explicit website URL if present
  if (website) {
    candidate = website
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .split(/[/?#]/)[0]
      .trim()
      .toLowerCase();
  }

  // Fallback to email domain if website is absent
  if (!candidate && email.includes('@')) {
    candidate = email.split('@')[1].trim().toLowerCase();
  }

  if (!candidate || !candidate.includes('.') || CONFIG.FREE_EMAIL_DOMAINS.has(candidate)) {
    return '';
  }

  // Handle common two-part ccTLDs (e.g., ac.in, co.in, co.uk, edu.in)
  const parts = candidate.split('.');
  if (parts.length >= 3 && /^(co|ac|edu|org|gov|net)$/.test(parts[parts.length - 2])) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

/**
 * Validates required fields and email format.
 * @return {string[]} list of validation errors
 */
function validateLeadRecord_(lead) {
  const issues = [];
  const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

  if (!lead.companyName) issues.push('Missing company_name');
  if (!lead.contactName) issues.push('Missing contact_name');
  if (!lead.email) {
    issues.push('Missing email');
  } else if (!emailRegex.test(lead.email)) {
    issues.push('Invalid email syntax');
  }

  // Flag free-mail leads that also lack a corporate website
  if (lead.email && !lead.rootDomain) {
    issues.push('Free-mail address with no verifiable corporate domain');
  }

  return issues;
}

/* ============================================================================
 * 2. DEDUPLICATION & ROUTING
 * ============================================================================ */

/**
 * Builds fast O(1) lookup Sets from Leads_Master.
 */
function buildMasterIndex_(masterSheet) {
  const emails = new Set();
  const domainCompanyKeys = new Set();

  if (masterSheet.getLastRow() <= 1) {
    return { emails: emails, domainCompanyKeys: domainCompanyKeys };
  }

  const data = masterSheet.getRange(2, 1, masterSheet.getLastRow() - 1, 2).getValues();
  data.forEach(([email, key]) => {
    if (email) emails.add(String(email).trim().toLowerCase());
    if (key) domainCompanyKeys.add(String(key).trim().toLowerCase());
  });

  return { emails: emails, domainCompanyKeys: domainCompanyKeys };
}

/**
 * Checks whether a lead duplicates Leads_Master or an earlier row in the same batch.
 * @return {string} empty string if unique, otherwise conflict reason
 */
function checkDuplicate_(lead, masterIndex, batchEmails, batchKeys) {
  if (masterIndex.emails.has(lead.email)) {
    return 'Email already exists in Leads_Master';
  }
  if (lead.domainCompanyKey && masterIndex.domainCompanyKeys.has(lead.domainCompanyKey)) {
    return 'Domain + Company key already exists in Leads_Master';
  }
  if (batchEmails.has(lead.email)) {
    return 'Duplicate email within current import batch';
  }
  if (lead.domainCompanyKey && batchKeys.has(lead.domainCompanyKey)) {
    return 'Duplicate Domain + Company key within current import batch';
  }
  return '';
}

/* ============================================================================
 * 3. DETERMINISTIC REVENUE-FIT SCORING (0–100, NON-SALES)
 * ============================================================================ */

/**
 * Computes a transparent, deterministic fit score (0–100) and assigns a routing tier.
 *
 * Weights:
 *  - Organization Type:      up to 35 pts
 *  - Team Size Signal:       up to 25 pts
 *  - Automation Readiness:   up to 30 pts
 *  - Corporate Domain Bonus: up to 10 pts
 */
function calculateRevenueFitScore_(lead) {
  // Component A: Org Type (0–35)
  const orgWeights = {
    EdTech_College: 35,
    Training_Sponsor: 32,
    MSME_SaaS: 30,
    Other_B2B: 15
  };
  const orgScore = orgWeights[lead.orgType] || 15;

  // Component B: Team Size Signal (0–25)
  let sizeScore = 5;
  if (lead.teamSize >= 100) sizeScore = 25;
  else if (lead.teamSize >= 25) sizeScore = 20;
  else if (lead.teamSize >= 10) sizeScore = 15;
  else if (lead.teamSize >= 3) sizeScore = 10;

  // Component C: Automation Readiness (0–30)
  const readinessWeights = {
    high: 30,
    medium: 20,
    low: 10
  };
  const readinessScore = readinessWeights[lead.automationReadiness] || 10;

  // Component D: Corporate Domain Signal (0–10)
  const domainScore = lead.rootDomain ? 10 : 0;

  const totalScore = Math.min(100, orgScore + sizeScore + readinessScore + domainScore);

  // Deterministic Tier Routing
  let tier = 'Ecosystem_Explore';
  if (lead.orgType === 'Training_Sponsor' && totalScore >= 65) {
    tier = 'Workshop_Sponsor';
  } else if (lead.orgType === 'MSME_SaaS' && totalScore >= 60) {
    tier = 'Workflow_Audit';
  } else if (lead.orgType === 'EdTech_College' && totalScore >= 65) {
    tier = 'Partner_Referral';
  } else if (totalScore >= 75) {
    tier = 'Workflow_Audit';
  }

  return {
    score: totalScore,
    tier: tier,
    breakdown: `Org:${orgScore} + Size:${sizeScore} + Ready:${readinessScore} + Domain:${domainScore}`
  };
}

/* ============================================================================
 * 4. RESILIENCE, QUOTA GUARDS & EXPONENTIAL BACKOFF
 * ============================================================================ */

/**
 * Tracks daily usage counters in PropertiesService keyed by date (YYYY-MM-DD)
 * so quota limits fail gracefully without hitting Apps Script hard exceptions.
 */
function checkAndIncrementDailyQuota_(counterPrefix, maxLimit) {
  const props = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const key = `${counterPrefix}_${today}`;
  const current = parseInt(props.getProperty(key) || '0', 10);

  if (current >= maxLimit) {
    return {
      allowed: false,
      currentCount: current,
      message: `Daily guard reached for ${counterPrefix} (${current}/${maxLimit}).`
    };
  }

  props.setProperty(key, String(current + 1));
  return { allowed: true, currentCount: current + 1, message: 'OK' };
}

/**
 * Wraps UrlFetchApp.fetch with try/catch, quota checking, and exponential backoff.
 */
function fetchWithBackoff_(url, options) {
  const quota = checkAndIncrementDailyQuota_('DAILY_URL_FETCH', CONFIG.QUOTA.MAX_DAILY_URL_FETCHES);
  if (!quota.allowed) {
    return { ok: false, statusCode: 429, error: quota.message };
  }

  const fetchOpts = Object.assign({ muteHttpExceptions: true }, options || {});

  for (let attempt = 1; attempt <= CONFIG.RETRY.MAX_ATTEMPTS; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, fetchOpts);
      const code = response.getResponseCode();

      if (code >= 200 && code < 300) {
        return { ok: true, statusCode: code, body: response.getContentText() };
      }

      // Retry only on rate limits (429) or transient server errors (5xx)
      if (code === 429 || code >= 500) {
        if (attempt < CONFIG.RETRY.MAX_ATTEMPTS) {
          const delayMs = CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
          Utilities.sleep(delayMs);
          continue;
        }
      }
      return { ok: false, statusCode: code, error: `HTTP ${code}` };
    } catch (err) {
      if (attempt < CONFIG.RETRY.MAX_ATTEMPTS) {
        const delayMs = CONFIG.RETRY.BASE_DELAY_MS * Math.pow(2, attempt - 1);
        Utilities.sleep(delayMs);
      } else {
        return { ok: false, statusCode: 0, error: err.message };
      }
    }
  }
  return { ok: false, statusCode: 0, error: 'Max retry attempts exhausted' };
}

/**
 * Optional domain enrichment lookup using PropertiesService credentials.
 * Falls back cleanly to DRY_RUN_SKIPPED when no external endpoint is configured.
 */
function enrichLeadSafely_(lead) {
  const props = PropertiesService.getScriptProperties();
  const apiUrl = props.getProperty('ENRICHMENT_API_URL');
  const apiKey = props.getProperty('ENRICHMENT_API_KEY');

  if (!apiUrl || !apiKey) {
    return 'DRY_RUN_LOCAL_ONLY';
  }

  const result = fetchWithBackoff_(`${apiUrl}?domain=${encodeURIComponent(lead.rootDomain)}`, {
    method: 'get',
    headers: { Authorization: `Bearer ${apiKey}` }
  });

  return result.ok ? 'ENRICHED_API' : `API_FALLBACK (${result.error})`;
}

/**
 * Optional summary webhook dispatcher (reads WEBHOOK_URL from PropertiesService).
 */
function notifyWebhookSafely_(payload) {
  const webhookUrl = PropertiesService.getScriptProperties().getProperty('WEBHOOK_URL');
  if (!webhookUrl) return;

  fetchWithBackoff_(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload)
  });
}

/* ============================================================================
 * 5. DECOUPLED VERIFICATION FUNNEL MAPPING (ZERO PII)
 * ============================================================================ */

/**
 * Maps internal B2B partner/referral touchpoints into a PII-free schema that
 * stays strictly decoupled from public certificate records (certificates.json).
 *
 * Security Guarantee:
 *  - Never outputs contact_name, email, phone, or internal CRM notes.
 *  - Uses a salted SHA-256 hash of the corporate domain to create an opaque
 *    `partner_ref_id` that can be referenced for ecosystem attribution without
 *    exposing partner contact PII in static verification JSON files.
 */
function mapToDecoupledVerificationSchema_(lead, scoreResult, runId) {
  const salt = PropertiesService.getScriptProperties().getProperty('VERIFICATION_HASH_SALT') || '3svk-default-salt';
  const digestBytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    `${salt}:${lead.rootDomain}:${lead.orgType}`,
    Utilities.Charset.UTF_8
  );
  const shortHash = digestBytes
    .slice(0, 8)
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2))
    .join('')
    .toUpperCase();

  return {
    schema_version: '1.0',
    partner_ref_id: `3SVK-REF-${shortHash}`,
    organization_tier: scoreResult.tier,
    organization_category: lead.orgType,
    verification_scope: 'ECOSYSTEM_PARTNER_ATTRIBUTION_ONLY',
    certificates_json_link: {
      // Public certificates.json only stores this opaque ref ID if sponsored/referred
      sponsor_ref_id: scoreResult.tier === 'Workshop_Sponsor' ? `3SVK-REF-${shortHash}` : null,
      partner_ref_id: scoreResult.tier === 'Partner_Referral' ? `3SVK-REF-${shortHash}` : null,
      pii_exposed: false
    },
    audit_run_id: runId
  };
}

/* ============================================================================
 * SHEET INITIALIZATION, LOGGING & SYNTHETIC TEST DATA SEEDER
 * ============================================================================ */

function ensureWorkspaceTabs_(ss) {
  const schemas = {
    [CONFIG.SHEETS.RAW]: [
      'company_name', 'contact_name', 'email', 'website', 'org_type',
      'team_size', 'automation_readiness', 'referral_source'
    ],
    [CONFIG.SHEETS.MASTER]: [
      'normalized_email', 'domain_company_key', 'company_name', 'root_domain',
      'assigned_tier', 'fit_score', 'added_at'
    ],
    [CONFIG.SHEETS.CLEAN]: [
      'run_id', 'company_name', 'contact_name', 'email', 'root_domain',
      'org_type', 'team_size', 'automation_readiness', 'fit_score', 'tier',
      'score_breakdown', 'enrichment_status', 'decoupled_partner_ref_id', 'processed_at'
    ],
    [CONFIG.SHEETS.REVIEW]: [
      'run_id', 'company_name', 'contact_name', 'email', 'root_domain',
      'org_type', 'conflict_type', 'reason', 'processed_at'
    ],
    [CONFIG.SHEETS.LOGS]: [
      'run_id', 'status', 'total_input', 'clean_written', 'review_written',
      'duration_ms', 'notes', 'timestamp'
    ]
  };

  Object.keys(schemas).forEach((sheetName) => {
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
    }
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, schemas[sheetName].length).setValues([schemas[sheetName]]);
      sheet.setFrozenRows(1);
    }
  });
}

function logRunMetrics_(runId, status, totalIn, cleanCount, reviewCount, durationMs, notes) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureWorkspaceTabs_(ss);
  const logSheet = ss.getSheetByName(CONFIG.SHEETS.LOGS);
  logSheet.appendRow([
    runId, status, totalIn, cleanCount, reviewCount, durationMs, notes, new Date().toISOString()
  ]);
}

function appendRows_(sheet, rows) {
  if (!rows || rows.length === 0) return;
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function rowToObject_(headers, row) {
  const obj = {};
  headers.forEach((h, idx) => {
    obj[h] = row[idx];
  });
  return obj;
}

/**
 * Seeds 18 synthetic B2B leads (including edge cases: messy casing, duplicates,
 * free-mail noise, invalid emails, missing fields) and 2 pre-existing Leads_Master rows.
 */
function seedSampleWorkspace() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureWorkspaceTabs_(ss);

  const masterSheet = ss.getSheetByName(CONFIG.SHEETS.MASTER);
  if (masterSheet.getLastRow() <= 1) {
    appendRows_(masterSheet, [
      ['dean@deccaninst.ac.in', 'deccaninst.ac.in|deccaninstituteoftech', 'Deccan Institute of Tech', 'deccaninst.ac.in', 'Partner_Referral', 85, '2026-12-19T10:00:00Z'],
      ['ops@kalyanisystems.io', 'kalyanisystems.io|kalyanisystemsllp', 'Kalyani Systems LLP', 'kalyanisystems.io', 'Workflow_Audit', 80, '2026-12-19T10:05:00Z']
    ]);
  }

  const rawSheet = ss.getSheetByName(CONFIG.SHEETS.RAW);
  if (rawSheet.getLastRow() > 1) {
    rawSheet.getRange(2, 1, rawSheet.getLastRow() - 1, rawSheet.getLastColumn()).clearContent();
  }

  const syntheticRows = [
    ['  sahyadri   edtech labs ', ' aarav deshmukh ', 'AARAV@SahyadriEdtech.in ', 'https://www.sahyadriedtech.in/about', 'EdTech Partner', 45, 'High', 'linkedin'],
    ['pune cloud saas pvt ltd', 'meera kulkarni', 'meera@punecloudsaas.com', 'punecloudsaas.com', 'MSME / SaaS', 30, 'High', 'referral'],
    ['nextgen workshop foundation', 'rohan joshi', 'rohan@nextgenworkshops.org', 'https://nextgenworkshops.org', 'Workshop Sponsor', 120, 'High', 'community'],
    ['deccan institute of tech', 'prof. nikhil rao', 'dean@deccaninst.ac.in', 'deccaninst.ac.in', 'College Partner', 200, 'Medium', 'direct'], // Master email duplicate
    ['Kalyani Systems LLP', 'sneha patil', 'sneha@kalyanisystems.io', 'https://kalyanisystems.io', 'MSME SaaS', 60, 'High', 'direct'], // Master domain+company duplicate
    ['vidya stem academy', 'ananya iyer', 'ananya.iyer@gmail.com', '', 'EdTech', 15, 'Medium', 'event'], // Free-mail + no website -> Review
    ['indus ai robotics', 'vikram shah', 'vikram@gmail.com', 'https://indusai.co.in', 'MSME SaaS', 18, 'High', 'webinar'], // Free-mail rescued by corporate website
    ['bharat skill sponsors', 'priya nair', 'priya@bharatskills.org', 'bharatskills.org', 'Training Sponsor', 85, 'Medium', 'partner'],
    ['pune cloud saas pvt ltd', 'meera kulkarni', 'MEERA@punecloudsaas.com', 'punecloudsaas.com', 'MSME / SaaS', 30, 'High', 'referral'], // In-batch duplicate
    ['apex automation llc', 'kabir mehta', 'kabir[at]apexauto.io', 'apexauto.io', 'SaaS', 12, 'High', 'direct'], // Invalid email syntax -> Review
    ['', 'missing company lead', 'info@nocompany.com', 'nocompany.com', 'MSME', 10, 'Low', 'direct'], // Missing company -> Review
    ['western ghat polytechnic', 'dr. sunita kale', 'placement@wgpoly.edu.in', 'https://wgpoly.edu.in', 'College Partner', 150, 'Medium', 'campus'],
    ['swiftops msme solutions', 'devansh verma', 'devansh@swiftops.in', 'swiftops.in', 'MSME', 8, 'Low', 'direct'],
    ['nova dev training hub', 'tanya kapoor', 'tanya@novadevhub.com', 'https://www.novadevhub.com', 'Workshop Sponsor', 40, 'High', 'event'],
    ['maratha logistics b2b', 'siddharth more', 'ops@marathalogistics.co.in', 'marathalogistics.co.in', 'Other', 110, 'Medium', 'referral'],
    ['zenith college of ai', 'prof. rajeshwari', 'hod@zenithai.ac.in', 'zenithai.ac.in', 'College Partner', 90, 'High', 'campus'],
    ['microcraft textiles', 'amitabh sen', '', 'microcraft.in', 'MSME', 22, 'Low', 'direct'], // Missing email -> Review
    ['elevate saas studio', 'ritika bose', 'ritika@elevatesaas.io', 'elevatesaas.io', 'SaaS', 55, 'High', 'webinar']
  ];

  appendRows_(rawSheet, syntheticRows);
  Logger.log(`Seeded ${syntheticRows.length} synthetic rows into ${CONFIG.SHEETS.RAW}.`);
}
