/**
 * 3SVK Week 2: Outreach Dispatch, Webhook Ingestion & SLA Escalation Engine
 * States: NEW -> QUEUED -> DISPATCHED -> REPLIED | ESCALATED  (ESCALATED -> REPLIED allowed)
 * Delivery guarantee: at most once. An uncertain send is never retried automatically.
 */

const W2_CFG = {
  LEADS: 'Clean_Leads', QUEUE: 'Outreach_Queue', ESC: 'Escalations',
  LOGS: 'Run_Logs', HOOKS: 'Webhook_Log',
  MIN_SCORE: 70, BATCH_SIZE: 25, DEFAULT_SLA_HOURS: 48, MAX_RETRIES: 3
};

// Replace the wording with your Week 1 templates. {{placeholders}} are filled per lead.
const TEMPLATES = {
  Workflow_Audit: {
    subject: 'A workflow audit idea for {{company}}',
    body: 'Hi {{name}},\n\nWe would like to offer {{company}} a short workflow audit.\nReply if you are interested.\n\n3SVK Team'
  },
  Workshop_Sponsor: {
    subject: '{{company}} x 3SVK workshop sponsorship',
    body: 'Hi {{name}},\n\nWould {{company}} like to sponsor an upcoming 3SVK workshop?\n\n3SVK Team'
  },
  Partner_Referral: {
    subject: 'Partner referral opportunity for {{company}}',
    body: 'Hi {{name}},\n\nWe are building a referral network and thought of {{company}}.\n\n3SVK Team'
  }
};

// Accepted header names in Clean_Leads. Add yours here if they differ.
const ALIASES = {
  id: ['Lead_ID', 'ID'],
  email: ['Email', 'Work_Email', 'Contact_Email'],
  name: ['Name', 'Contact_Name', 'Full_Name', 'First_Name'],
  company: ['Company', 'Company_Name', 'Organization'],
  score: ['Score', 'Lead_Score'],
  template: ['Template', 'Outreach_Template', 'Tier', 'Segment']
};

const STATE_COLS = ['Lead_ID', 'Outreach_Status', 'Queued_At', 'Send_Attempted_At',
  'Dispatched_At', 'Dispatch_Mode', 'Responded_At', 'Response_Type', 'Last_Error'];

/* ---------- Setup ---------- */

function setupWeek2() {
  const p = props_();
  if (p.getProperty('DRY_RUN') === null) p.setProperty('DRY_RUN', 'true');
  if (!p.getProperty('WEBHOOK_TOKEN')) {
    p.setProperty('WEBHOOK_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) p.setProperty('SPREADSHEET_ID', active.getId());
  sheet_(W2_CFG.LEADS, STATE_COLS);
  Logger.log('Setup done. DRY_RUN=' + p.getProperty('DRY_RUN') +
    '. The token is in Project Settings > Script Properties.');
}

function installTriggers() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'runWeek2Pipeline')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('runWeek2Pipeline').timeBased().everyHours(1).create();
}

/* ---------- Pipeline ---------- */

function runWeek2Pipeline() {
  const dispatch = dispatchOutreach();
  const sla = checkSlaBreaches();
  Logger.log(JSON.stringify({ dispatch: dispatch, sla: sla }));
}

function dispatchOutreach() {
  return withLock_(() => {
    const started = Date.now();
    const m = { queued: 0, dispatched: 0, skipped: 0, failed: 0 };
    const dry = isDryRun_();
    try {
      const t = table_(W2_CFG.LEADS, STATE_COLS);
      const seen = {}; // emails already contacted or claimed
      t.rows.forEach(r => {
        const s = String(r.get('Outreach_Status'));
        if (s && s !== 'NEW') seen[email_(r)] = true;
      });

      // Phase 1: NEW -> QUEUED
      t.rows.forEach(r => {
        const status = String(r.get('Outreach_Status') || 'NEW');
        if (status !== 'NEW' || Number(field_(r, 'score')) < W2_CFG.MIN_SCORE) return;
        const email = email_(r);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || seen[email]) {
          r.set('Last_Error', seen[email] ? 'Duplicate email' : 'Invalid email');
          m.skipped++;
          return;
        }
        seen[email] = true;
        if (!r.get('Lead_ID')) r.set('Lead_ID', 'L-' + Utilities.getUuid().slice(0, 8));
        r.set('Outreach_Status', 'QUEUED');
        r.set('Queued_At', new Date());
        m.queued++;
      });
      SpreadsheetApp.flush();

      // Phase 2: QUEUED -> DISPATCHED
      let quota = dry ? Infinity : MailApp.getRemainingDailyQuota();
      const pending = t.rows.filter(r =>
        r.get('Outreach_Status') === 'QUEUED' && !r.get('Send_Attempted_At'));

      for (const r of pending.slice(0, W2_CFG.BATCH_SIZE)) {
        if (quota < 1) { m.skipped++; continue; } // stays QUEUED for a later run
        const email = email_(r);
        if (!dry && !isAllowed_(email)) {
          r.set('Last_Error', 'Not in LIVE_ALLOWLIST');
          m.skipped++;
          continue;
        }
        try {
          const msg = render_(r);
          // Claim the row BEFORE sending, so a crash cannot cause a second send.
          r.set('Send_Attempted_At', new Date());
          SpreadsheetApp.flush();
          if (dry) {
            append_(W2_CFG.QUEUE, {
              Timestamp: new Date(), Lead_ID: r.get('Lead_ID'), To: email,
              Template: msg.template, Subject: msg.subject, Body: msg.body, Mode: 'DRY_RUN'
            });
          } else {
            withBackoff_(() => MailApp.sendEmail(email, msg.subject, msg.body));
            quota--;
          }
          r.set('Outreach_Status', 'DISPATCHED');
          r.set('Dispatched_At', new Date());
          r.set('Dispatch_Mode', dry ? 'DRY_RUN' : 'LIVE');
          r.set('Last_Error', '');
          SpreadsheetApp.flush();
          m.dispatched++;
        } catch (err) {
          r.set('Last_Error', 'Check manually: ' + err.message);
          m.failed++;
        }
      }
    } catch (err) {
      m.failed++;
      m.error = err.message;
    }
    logRun_('dispatchOutreach', m, started);
    return m;
  });
}

/* ---------- SLA escalation ---------- */

function checkSlaBreaches() {
  return withLock_(() => {
    const started = Date.now();
    const m = { escalated: 0, digested: 0, failed: 0 };
    try {
      const hours = Number(props_().getProperty('SLA_HOURS')) || W2_CFG.DEFAULT_SLA_HOURS;
      const cutoff = Date.now() - hours * 3600000;
      const leads = table_(W2_CFG.LEADS, STATE_COLS);
      const escCols = ['Timestamp', 'Lead_ID', 'Email', 'Reason', 'Digest_Sent_At'];
      const known = {};
      table_(W2_CFG.ESC, escCols).rows.forEach(r => known[r.get('Lead_ID')] = true);

      leads.rows.forEach(r => {
        if (r.get('Outreach_Status') !== 'DISPATCHED') return;
        const sent = new Date(r.get('Dispatched_At')).getTime();
        if (!sent || sent > cutoff) return;
        const id = r.get('Lead_ID');
        if (!known[id]) {
          append_(W2_CFG.ESC, { Timestamp: new Date(), Lead_ID: id, Email: email_(r),
            Reason: 'No response after ' + hours + 'h' });
          known[id] = true;
        }
        r.set('Outreach_Status', 'ESCALATED');
        m.escalated++;
      });
      SpreadsheetApp.flush();

      // One digest covering everything not yet reported (includes earlier failures).
      const open = table_(W2_CFG.ESC, escCols).rows.filter(r => !r.get('Digest_Sent_At'));
      if (open.length) {
        const subject = '[3SVK] ' + open.length + ' lead(s) need follow-up';
        const body = open.map(r => r.get('Lead_ID') + ' - ' + r.get('Reason')).join('\n');
        if (isDryRun_()) {
          append_(W2_CFG.QUEUE, { Timestamp: new Date(), To: 'INTERNAL_ALERT',
            Template: 'SLA_Digest', Subject: subject, Body: body, Mode: 'DRY_RUN' });
        } else {
          const to = props_().getProperty('ALERT_EMAIL');
          if (!to) throw new Error('ALERT_EMAIL is not set');
          if (MailApp.getRemainingDailyQuota() < 1) throw new Error('Mail quota exhausted');
          withBackoff_(() => MailApp.sendEmail(to, subject, body));
        }
        open.forEach(r => r.set('Digest_Sent_At', new Date()));
        m.digested = open.length;
      }
    } catch (err) {
      m.failed++;
      m.error = err.message;
    }
    logRun_('checkSlaBreaches', m, started);
    return m;
  });
}

/* ---------- Webhook ---------- */

/**
 * Body: {"token":"...","event_id":"evt-1","lead_id":"TEST-1","event":"reply"}
 * Events: reply | meeting_booked | bounce
 * Apps Script cannot set HTTP status codes or read headers, so the token travels
 * in the body and the result code is returned in the JSON.
 */
function doPost(e) {
  let data;
  try {
    data = JSON.parse(e.postData.contents);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
  } catch (err) {
    return reply_(400, 'Invalid JSON');
  }
  const expected = props_().getProperty('WEBHOOK_TOKEN');
  if (!expected || data.token !== expected) return reply_(401, 'Unauthorized');

  const events = ['reply', 'meeting_booked', 'bounce'];
  const valid = v => typeof v === 'string' && v.length > 0 && v.length <= 100;
  if (!valid(data.event_id) || !valid(data.lead_id) || events.indexOf(data.event) === -1) {
    return reply_(422, 'Need event_id, lead_id and a supported event');
  }

  try {
    return withLock_(() => {
      const hookCols = ['Timestamp', 'Event_ID', 'Lead_ID', 'Event', 'Result'];
      const dup = table_(W2_CFG.HOOKS, hookCols).rows
        .some(r => String(r.get('Event_ID')) === data.event_id);
      if (dup) return reply_(200, 'Duplicate event ignored');

      const lead = table_(W2_CFG.LEADS, STATE_COLS).rows
        .filter(r => String(r.get('Lead_ID')) === data.lead_id)[0];
      let code = 200, result;
      if (!lead) {
        code = 404; result = 'Unknown lead';
      } else {
        const status = lead.get('Outreach_Status');
        if (status !== 'DISPATCHED' && status !== 'ESCALATED') {
          code = 409; result = 'No change from status ' + (status || 'NEW');
        } else if (data.event === 'bounce') {
          lead.set('Outreach_Status', 'ESCALATED');
          lead.set('Response_Type', 'bounce');
          const escCols = ['Timestamp', 'Lead_ID', 'Email', 'Reason', 'Digest_Sent_At'];
          const exists = table_(W2_CFG.ESC, escCols).rows
            .some(r => r.get('Lead_ID') === data.lead_id);
          if (!exists) {
            append_(W2_CFG.ESC, { Timestamp: new Date(), Lead_ID: data.lead_id,
              Email: email_(lead), Reason: 'Email bounced' });
          }
          result = 'Marked ESCALATED';
        } else {
          lead.set('Outreach_Status', 'REPLIED');
          lead.set('Response_Type', data.event);
          lead.set('Responded_At', new Date());
          result = 'Marked REPLIED';
        }
      }
      // Only a safe summary is logged: never the token or message contents.
      // Failed events are not stored under their ID, so they can be retried.
      append_(W2_CFG.HOOKS, { Timestamp: new Date(), Event_ID: code === 200 ? data.event_id : '',
        Lead_ID: data.lead_id, Event: data.event, Result: code + ' ' + result });
      SpreadsheetApp.flush();
      return reply_(code, result);
    });
  } catch (err) {
    console.error('doPost: ' + err.message);
    return reply_(500, 'Temporary error, please retry');
  }
}

/* ---------- Test helpers (synthetic data only) ---------- */

function seedTestLeads() {
  requireDryRun_();
  const t = table_(W2_CFG.LEADS, STATE_COLS);
  if (t.rows.some(r => String(r.get('Lead_ID')).indexOf('TEST-') === 0)) return;
  const key = k => ALIASES[k].filter(a => t.has(a))[0] || ALIASES[k][0];
  [['TEST-1', 'Asha', 'Demo Labs', 92, 'Workflow_Audit'],
   ['TEST-2', 'Ravi', 'Sample Works', 81, 'Workshop_Sponsor'],
   ['TEST-3', 'Meera', 'Mock Traders', 74, 'Partner_Referral'],
   ['TEST-4', 'Low', 'Below Cutoff', 40, 'Workflow_Audit']].forEach(x => {
    const row = { Lead_ID: x[0] };
    row[key('email')] = x[0].toLowerCase() + '@example.com';
    row[key('name')] = x[1];
    row[key('company')] = x[2];
    row[key('score')] = x[3];
    row[key('template')] = x[4];
    append_(W2_CFG.LEADS, row);
  });
}

function backdateTestLeads() {
  requireDryRun_();
  table_(W2_CFG.LEADS, STATE_COLS).rows.forEach(r => {
    if (String(r.get('Lead_ID')).indexOf('TEST-') === 0 &&
        r.get('Outreach_Status') === 'DISPATCHED') {
      r.set('Dispatched_At', new Date(Date.now() - 49 * 3600000));
    }
  });
}

function testDoPost() {
  requireDryRun_();
  const token = props_().getProperty('WEBHOOK_TOKEN');
  const call = body => doPost({ postData: { contents: body } }).getContent();
  const make = o => JSON.stringify(Object.assign(
    { token: token, event_id: 'evt-001', lead_id: 'TEST-1', event: 'reply' }, o));
  Logger.log('bad JSON  : ' + call('{oops'));
  Logger.log('bad token : ' + call(make({ token: 'wrong' })));
  Logger.log('bad event : ' + call(make({ event: 'delete' })));
  Logger.log('reply     : ' + call(make({})));
  Logger.log('duplicate : ' + call(make({})));
  Logger.log('bounce    : ' + call(make({ event_id: 'evt-002', lead_id: 'TEST-2', event: 'bounce' })));
  Logger.log('unknown   : ' + call(make({ event_id: 'evt-003', lead_id: 'NOPE' })));
}

/* ---------- Helpers ---------- */

function props_() { return PropertiesService.getScriptProperties(); }

// Fail safe: anything other than the exact text "false" means dry run.
function isDryRun_() { return props_().getProperty('DRY_RUN') !== 'false'; }

function requireDryRun_() {
  if (!isDryRun_()) throw new Error('Test helpers run only when DRY_RUN=true');
}

// Live mode sends only to addresses you list yourself (comma separated).
function isAllowed_(email) {
  return String(props_().getProperty('LIVE_ALLOWLIST') || '')
    .toLowerCase().split(',').map(s => s.trim()).indexOf(email) !== -1;
}

function ss_() {
  const id = props_().getProperty('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

// Returns the sheet, creating it and any missing columns.
function sheet_(name, cols) {
  const sh = ss_().getSheetByName(name) || ss_().insertSheet(name);
  const width = sh.getLastColumn();
  const head = width ? sh.getRange(1, 1, 1, width).getValues()[0] : [];
  const have = head.map(norm_);
  const missing = cols.filter(c => have.indexOf(norm_(c)) === -1);
  if (missing.length) {
    sh.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
  }
  return sh;
}

function norm_(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }

// Header-based access, so column order in your workbook does not matter.
function table_(name, cols) {
  const sh = sheet_(name, cols);
  const values = sh.getDataRange().getValues();
  const index = {};
  values[0].forEach((h, i) => index[norm_(h)] = i);
  const rows = values.slice(1).map((v, n) => ({
    get: h => { const i = index[norm_(h)]; return i === undefined ? '' : v[i]; },
    set: (h, val) => {
      const i = index[norm_(h)];
      v[i] = safe_(val);
      sh.getRange(n + 2, i + 1).setValue(v[i]);
    }
  }));
  return { rows: rows, has: h => index[norm_(h)] !== undefined };
}

function append_(name, obj) {
  const sh = sheet_(name, Object.keys(obj));
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(norm_);
  const row = head.map(() => '');
  Object.keys(obj).forEach(k => row[head.indexOf(norm_(k))] = safe_(obj[k]));
  sh.appendRow(row);
}

// Blocks spreadsheet formula injection from untrusted text.
function safe_(v) {
  return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v;
}

function field_(row, key) {
  for (const a of ALIASES[key]) {
    const v = row.get(a);
    if (v !== '') return v;
  }
  return '';
}

function email_(row) { return String(field_(row, 'email')).trim().toLowerCase(); }

function render_(row) {
  let name = String(field_(row, 'template'));
  if (!TEMPLATES[name]) {
    const score = Number(field_(row, 'score'));
    name = score >= 85 ? 'Workflow_Audit' : score >= 75 ? 'Workshop_Sponsor' : 'Partner_Referral';
  }
  const data = { name: field_(row, 'name') || 'there', company: field_(row, 'company') || 'your team' };
  const fill = s => s.replace(/\{\{(\w+)\}\}/g, (_, k) => String(data[k]));
  return { template: name, subject: fill(TEMPLATES[name].subject), body: fill(TEMPLATES[name].body) };
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

// Retries only rate-limit rejections, where the call was refused and nothing was sent.
function withBackoff_(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      const throttled = /too many times in a short time|rate limit/i.test(err.message);
      if (!throttled || attempt >= W2_CFG.MAX_RETRIES) throw err;
      Utilities.sleep(Math.pow(2, attempt) * 1000 + Math.floor(Math.random() * 500));
    }
  }
}

function logRun_(fn, metrics, started) {
  append_(W2_CFG.LOGS, {
    Timestamp: new Date(), Function: fn, Mode: isDryRun_() ? 'DRY_RUN' : 'LIVE',
    Duration_ms: Date.now() - started, Metrics: JSON.stringify(metrics)
  });
}

function reply_(code, message) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: code === 200, code: code, message: message }))
    .setMimeType(ContentService.MimeType.JSON);
}
