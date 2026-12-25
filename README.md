# 3SVK Week 2: Automated Outreach, Webhook & SLA Escalation Engine

A Google Apps Script project that works with a Google Sheet to prepare outreach emails, record replies and flag leads who have not responded.

**Internship task:** `TSK-FACFFF7F` (AI Automation & Workflow Engineering). It builds on the Week 1 lead enrichment and verification sheet.

## 📑 Contents
- What it does and how leads move
- Sheet tabs and email templates
- Step-by-step setup and testing
- Webhook, safety and settings

---

## 📌 What it does
1. Picks leads with a **score of 70 or more** from `Clean_Leads`.
2. Creates a personalised email from one of 3 templates.
3. In test mode, saves the email to a sheet tab **instead of sending it**.
4. Records replies, meetings and bounces received through a webhook.
5. Flags leads with **no response after 48 hours** and creates one summary alert.

## 🔄 Lead journey
```mermaid
flowchart LR
  NEW --> QUEUED --> DISPATCHED
  DISPATCHED -->|reply or meeting| REPLIED
  DISPATCHED -->|48h silence or bounce| ESCALATED
  ESCALATED -->|late reply| REPLIED
```

## 🗂️ Sheet tabs
| Tab | What it holds |
|---|---|
| Clean_Leads | Leads and their current status |
| Outreach_Queue | Test-mode emails and alerts |
| Escalations | Leads that need follow-up |
| Webhook_Log | Short record of incoming events |
| Run_Logs | Results and duration of each run |

## ✉️ Email templates
| Template | Purpose |
|---|---|
| Workflow_Audit | Offer a workflow review |
| Workshop_Sponsor | Invite a workshop sponsor |
| Partner_Referral | Propose a referral partnership |

If a lead has no template name, one is chosen by score: 85+ Workflow_Audit, 75 to 84 Workshop_Sponsor, below 75 Partner_Referral.

## 🚀 Step-by-step setup

### Step 1: Prepare the sheet
1. Open the Week 1 sheet and click **File > Make a copy**.
2. In `Clean_Leads`, replace real emails with fake ones such as `lead1@example.com`.

### Step 2: Add the code
1. Click **Extensions > Apps Script**.
2. Click **+ > Script** and name it `outreach_webhook_engine`.
3. Delete the empty function, paste the code and click **Save**.

### Step 3: Connect the script
1. Choose `setupWeek2` in the function dropdown and click **Run**.
2. Allow the permissions.
3. ✅ The log should say `Setup done. DRY_RUN=true`.

### Step 4: Add test leads
1. Run `seedTestLeads`.
2. ✅ `TEST-1` to `TEST-4` appear in `Clean_Leads`.

### Step 5: Run the pipeline
1. Run `runWeek2Pipeline`.
2. ✅ `TEST-1` to `TEST-3` show `DISPATCHED`, and messages appear in `Outreach_Queue`.
3. ✅ `TEST-4` is skipped because its score is below 70.

### Step 6: Check for duplicates
1. Run `runWeek2Pipeline` again.
2. ✅ No new messages appear.

### Step 7: Test the webhook inside Apps Script
1. Run `testDoPost` and open the execution log.
2. ✅ `TEST-1` becomes `REPLIED` and `TEST-2` becomes `ESCALATED`.

### Step 8: Test the 48-hour rule
1. Run `backdateTestLeads`.
2. Run `checkSlaBreaches`.
3. ✅ `TEST-3` becomes `ESCALATED`, and one alert is added to `Outreach_Queue`.

### Step 9: Deploy the web app
1. Click **Deploy > New deployment > gear icon > Web app**.
2. Set **Execute as: Me** and **Who has access: Anyone**.
3. Click **Deploy** and copy the URL ending in `/exec`.
4. Find `WEBHOOK_TOKEN` in **Project Settings > Script Properties**. Keep it private.

After changing code, use **Deploy > Manage deployments > Edit > New version**.

### Step 10: Test from your computer
Use the command in the **Webhook** section below. To see `Marked REPLIED`, use a lead that is `DISPATCHED` or `ESCALATED`, and a new `event_id`.

Windows PowerShell version:

```powershell
Invoke-RestMethod -Uri "WEB_APP_URL" -Method Post -ContentType "application/json" -Body '{"token":"YOUR_TOKEN","event_id":"evt-100","lead_id":"TEST-3","event":"meeting_booked"}'
```

### Step 11: Automate
Run `installTriggers` once. The pipeline then runs every hour.

## 🔗 Webhook
Deploy as a **Web app** (Execute as: Me, Access: Anyone), then send:

```bash
curl -L "WEB_APP_URL" -H "Content-Type: application/json" \
  -d '{"token":"YOUR_TOKEN","event_id":"evt-100","lead_id":"TEST-3","event":"meeting_booked"}'
```

Do not add `-X POST`, because the redirect from Apps Script must be followed as GET.

Events: `reply`, `meeting_booked`, `bounce`.

| Code in response | Meaning |
|---|---|
| 200 | Accepted, or duplicate safely ignored |
| 400 | Broken JSON |
| 401 | Wrong token |
| 404 | Unknown lead |
| 409 | Lead is not in a state that can change |
| 422 | Missing or unsupported details |
| 500 | Temporary error, try again |

The code is inside the JSON reply, as Apps Script web apps cannot set HTTP status codes.

## 🛡️ Safety features
- **No duplicate sends:** a lock, status checks, repeated-email checks and a timestamp saved before each send.
- **Test mode by default:** live sending needs `DRY_RUN` set to `false`, and recipients must be on an allowlist.
- **Protected webhook:** secret token, input checks and repeated-event detection.
- **Email limits:** daily quota is checked, rate-limit errors are retried with increasing delays, and each run handles up to 25 emails.
- **No secrets in code:** settings are stored in Script Properties.

## ⚙️ Settings (Script Properties)
| Name | Purpose |
|---|---|
| DRY_RUN | `true` for testing |
| WEBHOOK_TOKEN | Secret, created automatically |
| SPREADSHEET_ID | Sheet connection, set automatically |
| SLA_HOURS | Optional, default 48 |
| LIVE_ALLOWLIST | Allowed recipients in live mode |
| ALERT_EMAIL | Alert recipient in live mode |

## ⚠️ Limitations
- If a send fails or is interrupted, the lead needs a manual check. It is not resent automatically.
- Replies are recorded only when something calls the webhook. The script does not read an inbox.

## 🎓 Key learnings
Automation should be safe to run again, incoming data should always be checked, and testing should use fake data.
