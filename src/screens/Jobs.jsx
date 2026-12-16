import { useState } from 'preact/hooks';
import { billSummary, dateRange, groupTitle, lineText, QUIET_DAYS } from '../lib/billing.js';
import { money } from '../lib/calc.js';
import { BILLING_EMAIL } from '../config.js';

const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

// Open jobs (one per facility, not billed yet) with Continue and Finish, and finished jobs whose
// billing email is waiting, sent or failed.
export function Jobs({ open, sentJobs = [], onContinue, onFinish, onRetry, online, mailBlocked, turnOnEmail }) {
  const [confirming, setConfirming] = useState(null);
  if (!open.length && !sentJobs.length && !mailBlocked) return null;
  const waitingJobs = sentJobs.filter((j) => j.status !== 'sent');
  const recentSent = sentJobs.filter((j) => j.status === 'sent' && Date.now() - Date.parse(j.sentAt) < 7 * 864e5);
  return (
    <section class="card">
      <h2>Open jobs</h2>
      {mailBlocked && turnOnEmail && (
        <div class="banner warn" style="border-radius:10px">
          Emails to {BILLING_EMAIL.greeting} could not be sent: Microsoft has not yet let the app send email for you.
          {' '}<button type="button" class="btn small" disabled={!online} onClick={turnOnEmail}>Turn on email</button>
          <div style="font-size:14px;margin-top:4px">You sign in once more and tap Accept. Then the emails that failed go out on their own.</div>
        </div>
      )}
      {open.length > 0 && <p class="muted" style="margin:0">Tap <b>Finish</b> when you are completely done at a facility, even if the work took several days. {BILLING_EMAIL.greeting} gets one billing email for it once the records upload.</p>}
      {open.map((j) => (
        <div key={j.key} class="job">
          <div class="row">
            <div class="grow">
              <b>{j.facility}</b>
              <span class="muted"> · {plural(j.records.length, 'unit')} · {dateRange(j.first, j.last)}</span>
              {j.quietDays >= QUIET_DAYS && <div class="warn-text" style="font-size:14px">No new units since {shortDate(j.lastRecord.submittedAt)}. Finished here? Tap Finish.</div>}
            </div>
            {onContinue && <button type="button" class="btn small" onClick={() => onContinue(j)}>Continue</button>}
            <button type="button" class={'btn small' + (confirming === j.key ? '' : ' primary')} onClick={() => setConfirming(confirming === j.key ? null : j.key)}>{confirming === j.key ? 'Cancel' : 'Finish'}</button>
          </div>
          {confirming === j.key && <FinishPanel job={j} online={online} confirm={() => { setConfirming(null); onFinish(j); }} cancel={() => setConfirming(null)} />}
        </div>
      ))}
      {waitingJobs.map((j) => (
        <div key={j.id} class="row job">
          <div class="grow">
            <b>{j.kind === 'correction' ? 'Corrected billing: ' : j.additional ? 'Additional billing: ' : 'Billing: '}{j.facility}</b>
            <span class="muted"> · {plural(j.recordIds.length, 'unit')} · finished {shortDate(j.finishedAt)}</span>
            <div class={j.status === 'failed' ? 'bad' : 'muted'} style="font-size:14px">
              {j.status === 'failed' ? 'Email not sent: ' + j.error : 'Email to ' + BILLING_EMAIL.to.join(', ') + ' sends after the records upload.'}
            </div>
          </div>
          {j.status === 'failed' && onRetry && <button type="button" class="btn small" onClick={() => onRetry(j)}>Try again</button>}
        </div>
      ))}
      {recentSent.map((j) => (
        <div key={j.id} class="row job">
          <div class="grow muted">
            <b style="color:var(--ink)">{j.kind === 'correction' ? 'Corrected billing: ' : j.additional ? 'Additional billing: ' : 'Billing: '}{j.facility}</b> · {plural(j.recordIds.length, 'unit')} · emailed {shortDate(j.sentAt)}
          </div>
        </div>
      ))}
    </section>
  );
}

function FinishPanel({ job, confirm, cancel, online }) {
  const sum = billSummary(job.records);
  return (
    <div class="finish">
      <p style="margin:0">Billing email to <b>{BILLING_EMAIL.to.join(', ')}</b> for <b>{job.facility}</b>, {dateRange(job.first, job.last)}:</p>
      {sum.groups.map((g, i) => (
        <div key={i}>
          {sum.split && <div style="font-weight:600;margin-top:6px">{groupTitle(g)} <span class="muted" style="font-weight:400">({plural(g.serials.length, 'unit')})</span></div>}
          <table class="bill">
            <tbody>
              {g.lines.map((l, k) => {
                const t = lineText(l);
                return <tr key={k}><td><b>{t.qty}</b></td><td>{t.what}</td><td class="muted">{t.each}</td><td class="num">{t.amount}</td></tr>;
              })}
              <tr class="tot"><td /><td>{sum.split ? 'Subtotal' : 'Total'}</td><td /><td class="num">{money(g.total)}</td></tr>
            </tbody>
          </table>
        </div>
      ))}
      {sum.split && <p style="margin:0"><b>Total: {money(sum.total)}</b></p>}
      {job.drafts.length > 0 && <div class="banner warn" style="border-radius:10px">{plural(job.drafts.length, 'unit')} at {job.facility} {job.drafts.length === 1 ? 'is' : 'are'} still a draft and will not be billed. Submit {job.drafts.length === 1 ? 'it' : 'them'} first, or finish now and {job.drafts.length === 1 ? 'it' : 'they'} will be billed later as additional billing.</div>}
      {sum.unpriced > 0 && <p class="warn-text" style="margin:0">{plural(sum.unpriced, 'line')} with no price (custom parts). Billing will be asked to price {sum.unpriced === 1 ? 'it' : 'them'}.</p>}
      <p class="muted" style="margin:0">{job.waiting ? plural(job.waiting, 'record') + ' still to upload; the email goes out after ' + (job.waiting === 1 ? 'it uploads' : 'they upload') + (online ? '.' : ', when you are back online.') : 'Everything has uploaded; the email goes out now.'}</p>
      <div class="row" style="justify-content:flex-end">
        <button type="button" class="btn" onClick={cancel}>Not yet</button>
        <button type="button" class="btn primary" onClick={confirm}>Finish and send billing</button>
      </div>
    </div>
  );
}
