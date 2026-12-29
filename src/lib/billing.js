// Billing: open jobs, the Finish summary and the email to billing.
//
// A job is everything one technician submitted for one facility since it was last billed,
// over any number of days. The technician taps Finish when they are done at that facility;
// the email goes out once every record in the job has uploaded.

import { BILLING_EMAIL } from '../config.js';
import { CATALOG } from './partsFind.js';
import { money, usDate } from './calc.js';

export const QUIET_DAYS = 3; // remind to Finish when a job has had no new unit for this long

export const facilityKey = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

const BILLABLE = new Set(['pending', 'uploading', 'uploaded', 'error']);

// Records submitted before billing existed, and imported reports, are never billed by the app.
export function isBillable(r) {
  return BILLABLE.has(r.status) && !r.imported && !r.billing;
}

// Open jobs from the records on this tablet, newest activity first.
export function openJobs(records, today = new Date()) {
  const groups = new Map();
  for (const r of records) {
    if (!isBillable(r)) continue;
    const k = facilityKey(r.values?.facility);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const drafts = records.filter((r) => r.status === 'draft');
  return [...groups.entries()].map(([key, recs]) => {
    recs.sort((a, b) => (a.submittedAt || '').localeCompare(b.submittedAt || ''));
    const last = recs[recs.length - 1];
    const dates = recs.map((r) => r.date).filter(Boolean).sort();
    const lastAt = Date.parse(last.submittedAt || last.createdAt || 0);
    return {
      key,
      facility: last.values?.facility || 'No facility',
      records: recs,
      first: dates[0],
      last: dates[dates.length - 1],
      lastRecord: last,
      quietDays: Math.floor((today.getTime() - lastAt) / 864e5),
      drafts: drafts.filter((d) => facilityKey(d.values?.facility) === key),
      waiting: recs.filter((r) => r.status !== 'uploaded').length,
    };
  }).sort((a, b) => (b.lastRecord.submittedAt || '').localeCompare(a.lastRecord.submittedAt || ''));
}

const uomOf = (no) => CATALOG.find((p) => p[0] === no)?.[3] || 'EACH';

const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

export function serviceLabel(r) {
  const pam = r.serviceType === 'Preventative annual maintenance';
  if (r.mode === 'full') return pam ? 'Machine + vaporizer preventative annual maintenance' : 'Machine + vaporizer certification';
  if (pam) return 'Vaporizer preventative annual maintenance';
  return r.serviceType === 'Full cleaning and calibration' ? 'Vaporizer cleaning and calibration' : 'Vaporizer efficacy test';
}

// One bill group (all of a job, or one PO): services and parts with prices.
function billGroup(recs) {
  const services = new Map();
  const parts = new Map();
  for (const r of recs) {
    const fee = num(r.fee);
    const sk = serviceLabel(r) + '|' + fee;
    const s = services.get(sk) || { label: serviceLabel(r), price: fee, qty: 0 };
    s.qty += 1;
    services.set(sk, s);
    for (const p of r.parts || []) {
      const pk = p.no + '|' + p.desc + '|' + p.price;
      const x = parts.get(pk) || { no: p.no, desc: p.desc, price: p.price, qty: 0, uom: uomOf(p.no) };
      x.qty += Number(p.qty) || 0;
      parts.set(pk, x);
    }
  }
  const lines = [
    ...[...services.values()].map((s) => ({ kind: 'service', ...s })),
    ...[...parts.values()].map((p) => ({ kind: 'part', ...p })),
  ].map((l) => ({ ...l, amount: l.price == null ? null : l.price * l.qty }));
  const total = lines.reduce((t, l) => t + (l.amount || 0), 0);
  const unpriced = lines.filter((l) => l.price == null).length;
  return { lines, total, unpriced, serials: recs.map((r) => r.values?.vSn || r.values?.mSn).filter(Boolean) };
}

// The whole bill, split by who pays when any unit has a Bill to or PO #.
export function billSummary(recs) {
  const anyPo = recs.some((r) => (r.values?.billTo || '').trim() || (r.values?.po || '').trim());
  let groups;
  if (!anyPo) groups = [{ billTo: '', po: '', ...billGroup(recs) }];
  else {
    const by = new Map();
    for (const r of recs) {
      const billTo = (r.values?.billTo || '').trim();
      const po = (r.values?.po || '').trim();
      const k = billTo.toLowerCase() + '|' + po.toLowerCase();
      if (!by.has(k)) by.set(k, { billTo, po, recs: [] });
      by.get(k).recs.push(r);
    }
    groups = [...by.values()]
      .sort((a, b) => (!a.billTo && !a.po) - (!b.billTo && !b.po) || a.billTo.localeCompare(b.billTo))
      .map((g) => ({ billTo: g.billTo, po: g.po, ...billGroup(g.recs) }));
  }
  const total = groups.reduce((t, g) => t + g.total, 0);
  const unpriced = groups.reduce((t, g) => t + g.unpriced, 0);
  return { groups, total, unpriced, units: recs.length, split: anyPo };
}

export function lineText(l) {
  const qty = l.kind === 'part' && l.uom === 'FOOT' ? l.qty + "'" : l.qty + 'x';
  const what = l.kind === 'part' ? l.no + (l.no === 'Custom' ? ': ' : ' ') + l.desc : l.label;
  const each = l.price == null ? 'price not set' : money(l.price) + (l.kind === 'part' && l.uom === 'FOOT' ? ' per ft' : ' each');
  return { qty, what, each, amount: l.amount == null ? '' : money(l.amount) };
}

export function groupTitle(g) {
  if (!g.billTo && !g.po) return 'No Bill to or PO given';
  return [g.billTo || 'Bill to not given', g.po ? 'PO# ' + g.po : 'no PO#'].join(' - ');
}

export function dateRange(first, last) {
  if (!first) return '';
  return first === last ? usDate(first) : usDate(first) + ' to ' + usDate(last);
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// links: [{ label, url }] to the report folders (or PDFs if the folder could not be found).
// Billing CC: Bob only when any of these records was service done in the shop.
export function billingCc(recs) {
  const shop = recs.some((r) => r?.location === 'Shop');
  return [...new Set([...BILLING_EMAIL.cc, ...(shop ? BILLING_EMAIL.shopCc || [] : [])])];
}

export function billingEmail(job, recs, links = []) {
  const sum = billSummary(recs);
  const dates = recs.map((r) => r.date).filter(Boolean).sort();
  const first = String(job.tech || recs[0]?.tech || 'The technician').split(' ')[0];
  const n = recs.length;
  const subject = (job.additional ? 'Additional billing: ' : 'Billing: ') + job.facility + ' - ' + n + ' unit' + (n === 1 ? '' : 's') + ' - ' + (job.tech || '');
  const td = 'padding:3px 10px 3px 0;vertical-align:top';
  const table = (g) => '<table cellpadding="0" style="border-collapse:collapse;font-size:14px">'
    + g.lines.map((l) => {
      const t = lineText(l);
      return '<tr><td style="' + td + ';white-space:nowrap"><b>' + esc(t.qty) + '</b></td><td style="' + td + '">' + esc(t.what)
        + '</td><td style="' + td + ';color:#555;white-space:nowrap">' + esc(t.each) + '</td><td style="' + td + ';text-align:right;white-space:nowrap">' + esc(t.amount) + '</td></tr>';
    }).join('')
    + '<tr><td></td><td style="' + td + ';border-top:1px solid #ccc"><b>' + (sum.split ? 'Subtotal' : 'Total') + '</b></td><td style="border-top:1px solid #ccc"></td><td style="' + td + ';border-top:1px solid #ccc;text-align:right"><b>' + money(g.total) + '</b></td></tr>'
    + '</table>';
  const body = '<p>Hi ' + esc(BILLING_EMAIL.greeting) + ',</p>'
    + '<p>' + esc(first) + ' just uploaded the ' + (job.additional ? 'additional ' : '') + 'billing for <b>' + esc(job.facility) + '</b>'
    + (dates.length ? ' (' + esc(dateRange(dates[0], dates[dates.length - 1])) + ')' : '') + '. '
    + (links.length ? 'Reports can be viewed here: ' + links.map((l) => '<a href="' + esc(l.url) + '">' + esc(l.label) + '</a>').join(', ') + '.' : '') + '</p>'
    + '<p>Please bill the following:</p>'
    + sum.groups.map((g) => (sum.split ? '<p style="margin:16px 0 4px"><b>' + esc(groupTitle(g)) + '</b> (' + g.serials.length + ' unit' + (g.serials.length === 1 ? '' : 's') + ')</p>' : '')
      + table(g)
      + (g.serials.length ? '<p style="color:#777;font-size:12px;margin:4px 0 0">Serial numbers: ' + esc(g.serials.join(', ')) + '</p>' : '')).join('')
    + (sum.split ? '<p style="margin-top:16px"><b>Total for ' + esc(job.facility) + ': ' + money(sum.total) + '</b></p>' : '')
    + (sum.unpriced ? '<p style="color:#a33">' + sum.unpriced + ' line' + (sum.unpriced === 1 ? ' has' : 's have') + ' no price set (custom parts); please price ' + (sum.unpriced === 1 ? 'it' : 'them') + '.</p>' : '')
    + '<p style="color:#777;font-size:12px">Sent from the Service Sheet app when ' + esc(first) + ' finished this job. Prices are as entered on each record.</p>';
  return {
    subject,
    body: { contentType: 'HTML', content: body },
    toRecipients: BILLING_EMAIL.to.map((a) => ({ emailAddress: { address: a } })),
    ccRecipients: billingCc(recs).map((a) => ({ emailAddress: { address: a } })),
  };
}

// Bill to / PO # pairs used before at a facility, most recent first, for suggestions.
export function knownPayers(records, facility) {
  const k = facilityKey(facility);
  const seen = new Map();
  const sorted = [...records].sort((a, b) => (b.submittedAt || b.createdAt || '').localeCompare(a.submittedAt || a.createdAt || ''));
  for (const r of sorted) {
    if (facilityKey(r.values?.facility) !== k) continue;
    const billTo = (r.values?.billTo || '').trim();
    const po = (r.values?.po || '').trim();
    if (!billTo && !po) continue;
    const key = billTo.toLowerCase();
    if (!seen.has(key)) seen.set(key, { billTo, po });
  }
  return [...seen.values()];
}

// After billing went out, a technician corrected a record in a way billing sees: say what it
// was and what it is now, for that one unit.
export function correctionEmail(job, rec, links = []) {
  const before = { ...rec, mode: job.before.mode, serviceType: job.before.serviceType, fee: job.before.fee, parts: job.before.parts,
    values: { ...rec.values, billTo: job.before.billTo, po: job.before.po } };
  const sn = rec.values?.vSn || rec.values?.mSn || rec.tn;
  const first = String(job.tech || rec.tech || 'The technician').split(' ')[0];
  const part = (title, r) => {
    const g = billSummary([r]).groups[0];
    const who = (r.values?.billTo || r.values?.po) ? ' (' + groupTitle(g) + ')' : '';
    return '<p style="margin:12px 0 4px"><b>' + esc(title) + '</b>' + esc(who) + '</p><table style="border-collapse:collapse;font-size:14px">'
      + g.lines.map((l) => { const t = lineText(l); return '<tr><td style="padding:3px 10px 3px 0"><b>' + esc(t.qty) + '</b></td><td style="padding:3px 10px 3px 0">' + esc(t.what) + '</td><td style="padding:3px 10px 3px 0;color:#555">' + esc(t.each) + '</td><td style="padding:3px 0;text-align:right">' + esc(t.amount) + '</td></tr>'; }).join('')
      + '<tr><td></td><td style="padding:3px 10px 3px 0;border-top:1px solid #ccc"><b>Total</b></td><td style="border-top:1px solid #ccc"></td><td style="padding:3px 0;border-top:1px solid #ccc;text-align:right"><b>' + money(g.total) + '</b></td></tr></table>';
  };
  const body = '<p>Hi ' + esc(BILLING_EMAIL.greeting) + ',</p>'
    + '<p>' + esc(first) + ' corrected the record for <b>' + esc(job.facility) + '</b>, vaporizer SN ' + esc(sn) + ' (' + esc(rec.tn) + '), after its billing was sent. Please update the bill for this unit.'
    + (links.length ? ' Report: ' + links.map((l) => '<a href="' + esc(l.url) + '">' + esc(l.label) + '</a>').join(', ') + '.' : '') + '</p>'
    + part('Was billed', before) + part('Should be', rec)
    + '<p style="color:#777;font-size:12px">Sent from the Service Sheet app. Only this unit changed; the rest of that billing stands.</p>';
  return {
    subject: 'Corrected billing: ' + job.facility + ' - SN ' + sn + ' - ' + (job.tech || ''),
    body: { contentType: 'HTML', content: body },
    toRecipients: BILLING_EMAIL.to.map((a) => ({ emailAddress: { address: a } })),
    ccRecipients: billingCc([rec]).map((a) => ({ emailAddress: { address: a } })),
  };
}
