# Daily Run Trigger (NetSuite Starts The Daily Sanmar Update)

GitHub's own schedule starts this repository's runs many hours late or not at
all (12/1/2026: the run set for 00:17 UTC had not started 14 hours later; only
one scheduled run of the production workflow had ever started, 8.5 hours
late). So NetSuite's scheduler starts the daily run instead. It runs on time,
needs no computer on, and uses no Claude usage.

## How It Works

1. NetSuite scheduled script `suitescript/bsg_daily_vendor_run_ss.js` makes one
   HTTPS call to GitHub: start `production-pipeline.yml` with `daily=true`.
2. The workflow fixes everything else for a daily run: Sanmar, update only,
   live, no item cap, price guard on. Other inputs sent with `daily=true` are
   ignored, and a price hold override is refused.
3. The workflow's `guard` job lets the daily update run once: if another daily
   run did the work (or is doing it) in the last 18 hours, the new one ends
   at once without touching NetSuite. So a late GitHub schedule, or two
   starters, cannot run it twice.

The script reads and writes nothing in NetSuite.

## One-Time Setup

### 1. GitHub Token (Andy)

GitHub > profile picture > Settings > Developer settings > Personal access
tokens > Fine-grained tokens > Generate new token.

- Token name: `NetSuite Daily Vendor Run`
- Expiration: the longest offered (it must be renewed when it expires; put a
  reminder on the calendar)
- Repository access: Only select repositories > `API-Integrations`
- Permissions > Repository permissions > Actions: Read and write
  (nothing else)

Copy the token. It is shown once.

### 2. NetSuite API Secret (Andy)

Setup > Company > API Secrets > Create New.

- Name: `BSG GitHub Actions`
- ID: `_bsg_github_actions` (NetSuite shows it as
  `custsecret_bsg_github_actions`)
- Password: paste the token
- Restrictions: allow for the script in step 3 (add after it exists) and the
  domain `api.github.com`

The token is never visible to the script or in any log.

### 3. Script And Deployment (Andy)

1. Upload `suitescript/bsg_daily_vendor_run_ss.js` to SuiteScripts > BSG.
2. Customization > Scripting > Scripts > New, pick the file.
   Name: `BSG - Start Daily Vendor Run`. ID: `_bsg_daily_vendor_run`.
3. Parameters (all optional; the defaults in the file are right for
   production today):

   | ID | Type | Use |
   |---|---|---|
   | `_bsg_dvr_secret` | Free-Form Text | API Secret ID |
   | `_bsg_dvr_repo` | Free-Form Text | owner/repository |
   | `_bsg_dvr_workflow` | Free-Form Text | workflow file |
   | `_bsg_dvr_ref` | Free-Form Text | branch |
   | `_bsg_dvr_notify` | List/Record: Employee | emailed if the start fails |

4. Deploy: Status Scheduled, Daily, start time 1:00 AM. The update has a
   5.8 hour time budget, so 1:00 AM finishes before the workday.

### 4. Test

On the deployment, choose Save And Execute once. In GitHub > Actions a run
named `Daily Sanmar Update` appears within a minute. If the daily update
already ran in the last 18 hours it ends at once with the notice "already
ran"; that still proves the trigger works.

## When It Fails

The script execution shows Failed, the reason is in its Execution Log, and the
employee in `_bsg_dvr_notify` gets an email titled "FAILED: Daily Sanmar
Update Did Not Start". Usual causes: the token expired (401), the token lost
the Actions permission (403), or the branch or workflow file was renamed
(404 or 422).

## GitHub's Schedule

Removed on 12/2/2026. It started 8 to 16 hours late, in the middle of the
working day, and that late run then made the guard skip NetSuite's 1:00 AM
start the following night. NetSuite's scheduled script is the only starter of
the daily run. If it ever has to be replaced, start a run by hand with
`daily=true` until the replacement is in place.
