/**
 * BSG - Start Daily Vendor Run
 *
 * Starts the daily Sanmar update in GitHub (repository
 * andybsgsports/API-Integrations, workflow production-pipeline.yml) at the
 * time this script is scheduled for.
 *
 * Why this exists (Andy, 2026-12-01): GitHub's own schedule starts this
 * repository's runs many hours late or not at all. NetSuite's scheduler runs
 * on time, with no computer on and no Claude usage.
 *
 * What it does: one HTTPS call to GitHub that says "start the daily run".
 * It sends only daily=true. The workflow itself fixes everything else
 * (Sanmar, update only, no item cap, price guard on) and refuses to run the
 * daily update twice in one day, so this script cannot widen what runs.
 *
 * What it does NOT do: it reads and writes nothing in NetSuite.
 *
 * Setup is in docs/DAILY_RUN_TRIGGER.md. The GitHub token is stored as a
 * NetSuite API Secret and is never visible to this script.
 *
 * Script parameters:
 *   custscript_bsg_dvr_secret   API Secret ID holding the GitHub token
 *                               (default custsecret_bsg_github_actions)
 *   custscript_bsg_dvr_repo     owner/repository
 *                               (default andybsgsports/API-Integrations)
 *   custscript_bsg_dvr_workflow workflow file (default production-pipeline.yml)
 *   custscript_bsg_dvr_ref      branch the workflow runs from
 *                               (default claude/beautiful-edison-VsMxT)
 *   custscript_bsg_dvr_notify   optional employee to email when the start
 *                               fails (sender and recipient)
 *
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 * @NModuleScope SameAccount
 */
define(['N/https', 'N/runtime', 'N/email', 'N/log'], (https, runtime, email, log) => {

    const DEFAULTS = {
        secret: 'custsecret_bsg_github_actions',
        repo: 'andybsgsports/API-Integrations',
        workflow: 'production-pipeline.yml',
        ref: 'claude/beautiful-edison-VsMxT'
    };

    const param = (script, id, fallback) => {
        const value = script.getParameter({ name: id });
        return value ? String(value).trim() : fallback;
    };

    const notifyFailure = (employeeId, detail) => {
        if (!employeeId) {
            return;
        }
        try {
            email.send({
                author: Number(employeeId),
                recipients: [Number(employeeId)],
                subject: 'FAILED: Daily Sanmar Update Did Not Start',
                body: 'NetSuite could not start the daily Sanmar update in GitHub.\n\n' +
                    detail + '\n\n' +
                    'The update did not run. Start it by hand or ask Claude to.'
            });
        } catch (e) {
            log.error({ title: 'Could not send the failure email', details: e });
        }
    };

    const execute = () => {
        const script = runtime.getCurrentScript();
        const secretId = param(script, 'custscript_bsg_dvr_secret', DEFAULTS.secret);
        const repo = param(script, 'custscript_bsg_dvr_repo', DEFAULTS.repo);
        const workflow = param(script, 'custscript_bsg_dvr_workflow', DEFAULTS.workflow);
        const ref = param(script, 'custscript_bsg_dvr_ref', DEFAULTS.ref);
        const notify = script.getParameter({ name: 'custscript_bsg_dvr_notify' });

        const url = 'https://api.github.com/repos/' + repo +
            '/actions/workflows/' + workflow + '/dispatches';

        let detail = '';
        try {
            // The token is substituted by NetSuite when the request is sent.
            const authorization = https.createSecureString({
                input: 'Bearer {' + secretId + '}'
            });
            const response = https.post({
                url: url,
                headers: {
                    'Authorization': authorization,
                    'Accept': 'application/vnd.github+json',
                    'X-GitHub-Api-Version': '2022-11-28',
                    'User-Agent': 'bsg-netsuite-daily-vendor-run',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ ref: ref, inputs: { daily: 'true' } })
            });

            // GitHub answers 204 with no body when the run was accepted.
            if (response.code === 204) {
                log.audit({
                    title: 'Daily Sanmar update started',
                    details: 'GitHub accepted the start for ' + repo + ' on ' + ref
                });
                return;
            }
            detail = 'GitHub answered ' + response.code + ': ' +
                String(response.body || '').substring(0, 500);
        } catch (e) {
            detail = 'The request could not be sent: ' + (e.name || '') + ' ' +
                (e.message || String(e));
        }

        log.error({ title: 'Daily Sanmar update did NOT start', details: detail });
        notifyFailure(notify, detail);
        // Fail the execution so it shows as Failed in the script's
        // Execution Log and Scheduled Script Status, not as a quiet success.
        throw new Error('Daily Sanmar update did not start. ' + detail);
    };

    return { execute };
});
