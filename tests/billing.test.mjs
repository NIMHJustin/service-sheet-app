import test from 'node:test';
import assert from 'node:assert/strict';
import { openJobs, billSummary, billingEmail, knownPayers, lineText, isBillable } from '../src/lib/billing.js';
import { sendBillingJob } from '../src/lib/upload.js';
import { SHAREPOINT } from '../src/config.js';

let n = 0;
const rec = (o = {}) => ({
  id: 'r' + ++n, tn: 'MH2612' + String(n).padStart(2, '0') + 'A', status: 'uploaded', tech: 'Mike Hernandez', mode: 'vap',
  serviceType: 'Efficacy test', fee: '100.00', date: '2026-12-14', submittedAt: '2026-12-14T15:00:00Z',
  values: { facility: 'AccuLabs', vSn: 'SN' + n }, parts: [], progress: { pdf: { webUrl: 'https://sp/pdf/' + n } }, ...o,
  values: { facility: 'AccuLabs', vSn: 'SN' + n, ...(o.values || {}) },
});

test('open jobs group unbilled records by facility over several days; billed, legacy and imported are left out', () => {
  const rs = [
    rec({ date: '2026-12-14' }), rec({ date: '2026-12-15', values: { facility: ' acculabs ' }, submittedAt: '2026-12-15T15:00:00Z' }),
    rec({ values: { facility: 'UCSB' } }),
    rec({ billing: { jobId: 'x' } }), rec({ billing: { legacy: true } }), rec({ imported: true }),
    rec({ status: 'draft' }),
  ];
  const jobs = openJobs(rs, new Date('2026-12-15T20:00:00Z'));
  assert.deepEqual(jobs.map((j) => [j.facility, j.records.length]), [[' acculabs ', 2], ['UCSB', 1]]);
  assert.equal(jobs[0].first, '2026-12-14');
  assert.equal(jobs[0].last, '2026-12-15');
  assert.equal(jobs[0].drafts.length, 1);
  assert.equal(isBillable(rs[3]), false);
  const quiet = openJobs([rec({ submittedAt: '2026-12-10T15:00:00Z' })], new Date('2026-12-15T20:00:00Z'));
  assert.ok(quiet[0].quietDays >= 3);
});

test('the bill counts services by type and price and adds up parts, feet shown with a foot mark', () => {
  const rs = [
    rec({ mode: 'full', fee: '225.00', parts: [{ no: '931500', desc: 'Hose', qty: 3, price: 2 }] }),
    rec({ mode: 'full', fee: '225.00', parts: [{ no: '931500', desc: 'Hose', qty: 2, price: 2 }, { no: '901301', desc: 'Seal', qty: 4, price: 5 }] }),
    rec({ fee: '100.00' }), rec({ fee: '80.00' }),
    rec({ serviceType: 'Full cleaning and calibration', fee: '150', parts: [{ no: 'Custom', desc: 'Knob', qty: 1, price: null }] }),
  ];
  const s = billSummary(rs);
  assert.equal(s.split, false);
  const g = s.groups[0];
  const txt = g.lines.map((l) => { const t = lineText(l); return t.qty + ' ' + t.what + ' | ' + t.each + ' | ' + t.amount; });
  assert.deepEqual(txt, [
    '2x Machine + vaporizer certification | $225.00 each | $450.00',
    '1x Vaporizer efficacy test | $100.00 each | $100.00',
    '1x Vaporizer efficacy test | $80.00 each | $80.00',
    '1x Vaporizer cleaning and calibration | $150.00 each | $150.00',
    "5' 931500 Hose | $2.00 per ft | $10.00",
    '4x 901301 Seal | $5.00 each | $20.00',
    '1x Custom: Knob | price not set | ',
  ]);
  assert.equal(s.total, 810);
  assert.equal(s.unpriced, 1);
});

test('the bill splits by Bill to and PO when units have them', () => {
  const rs = [
    rec({ values: { facility: 'UCSB', billTo: 'Heidi Myers', po: 'GW0000658745' } }),
    rec({ values: { facility: 'UCSB', billTo: 'heidi myers', po: 'GW0000658745' } }),
    rec({ values: { facility: 'UCSB', billTo: 'Tod Kippin', po: 'GW0000665874' } }),
    rec({ values: { facility: 'UCSB' } }),
  ];
  const s = billSummary(rs);
  assert.equal(s.split, true);
  assert.deepEqual(s.groups.map((g) => [g.billTo, g.po, g.serials.length, g.total]), [
    ['Heidi Myers', 'GW0000658745', 2, 200], ['Tod Kippin', 'GW0000665874', 1, 100], ['', '', 1, 100],
  ]);
  const m = billingEmail({ facility: 'UCSB', tech: 'Mike Hernandez' }, rs, [{ label: 'UCSB reports', url: 'https://sp/f' }]);
  assert.ok(m.body.content.includes('Heidi Myers - PO# GW0000658745'));
  assert.ok(m.body.content.includes('No Bill to or PO given'));
  assert.ok(m.body.content.includes('Total for UCSB: $400.00'));
});

test('known payers per facility, newest first, for suggestions', () => {
  const rs = [
    rec({ submittedAt: '2026-12-01T00:00:00Z', values: { facility: 'UCSB', billTo: 'Ron Keiflin', po: 'OLD' } }),
    rec({ submittedAt: '2026-12-10T00:00:00Z', values: { facility: 'UCSB', billTo: 'Ron Keiflin', po: 'GW0000658770' } }),
    rec({ values: { facility: 'Other', billTo: 'X', po: '1' } }),
  ];
  assert.deepEqual(knownPayers(rs, 'ucsb'), [{ billTo: 'Ron Keiflin', po: 'GW0000658770' }]);
});

test('billing email: subject, greeting, link and lines in the format billing asked for', () => {
  const rs = [rec({ date: '2026-12-14' }), rec({ date: '2026-12-15', parts: [{ no: '211102', desc: 'O-ring', qty: 2, price: 3 }] })];
  const m = billingEmail({ facility: 'AccuLabs', tech: 'Mike Hernandez' }, rs, [{ label: 'AccuLabs reports', url: 'https://sp/folder' }]);
  assert.equal(m.subject, 'Billing: AccuLabs - 2 units - Mike Hernandez');
  assert.deepEqual(m.toRecipients.map((r) => r.emailAddress.address), ['marie@vetequip.com']);
  assert.deepEqual(m.ccRecipients, []);
  const c = m.body.content;
  assert.ok(c.startsWith('<p>Hi Marie,</p>'));
  assert.ok(c.includes('Mike just uploaded the billing for <b>AccuLabs</b> (12/14/2026 to 12/15/2026)'), c.slice(0, 300));
  assert.ok(c.includes('<a href="https://sp/folder">AccuLabs reports</a>'));
  assert.ok(c.includes('2x</b></td><td style="padding:3px 10px 3px 0;vertical-align:top">Vaporizer efficacy test'));
  assert.ok(c.includes('211102 O-ring'));
  assert.ok(c.includes('$206.00'));
  const add = billingEmail({ facility: 'AccuLabs', tech: 'Mike Hernandez', additional: true }, rs.slice(0, 1));
  assert.equal(add.subject, 'Additional billing: AccuLabs - 1 unit - Mike Hernandez');
});

function fakeGraph({ mailFails = false } = {}) {
  const mail = [];
  const site = '/sites/' + SHAREPOINT.siteId;
  return {
    mail,
    get: async (u) => {
      if (u.startsWith(site + '/lists')) return { value: [{ id: 'L1', displayName: SHAREPOINT.recordsList }, { id: 'L2', displayName: SHAREPOINT.partsList }] };
      if (u.startsWith(site + '/drives')) return { value: [{ id: 'D1', name: SHAREPOINT.certificatesLibrary }] };
      if (u === '/drives/D1/list?$select=id') return { id: 'L3' };
      if (u.startsWith('/drives/D1/root:/2026/AccuLabs')) return { webUrl: 'https://sp/2026/AccuLabs' };
      throw new Error('unexpected ' + u);
    },
    post: async (u, body) => {
      if (mailFails) { const e = new Error('Access is denied.'); throw e; }
      assert.equal(u, '/me/sendMail');
      mail.push(body.message);
      return '';
    },
  };
}

test('sending a finished job links the facility folder and marks it sent; a mail failure marks it failed', async () => {
  const g = fakeGraph();
  let cache = null;
  const job = { id: 'j1', facility: 'AccuLabs', tech: 'Mike Hernandez', recordIds: ['a'], status: 'queued' };
  const out = await sendBillingJob(job, [rec(), rec()], { graph: g, cache: { get: () => cache, set: (v) => { cache = v; } } });
  assert.equal(out.status, 'sent');
  assert.equal(g.mail.length, 1);
  assert.ok(g.mail[0].body.content.includes('href="https://sp/2026/AccuLabs"'));
  const bad = await sendBillingJob(job, [rec()], { graph: g, mailGraph: fakeGraph({ mailFails: true }), cache: { get: () => cache, set: () => {} } });
  assert.equal(bad.status, 'failed');
  assert.ok(bad.error.includes('Access is denied'));
});

test('billing email copies Bob only for shop service', async () => {
  const { billingCc } = await import('../src/lib/billing.js');
  assert.deepEqual(billingCc([{ location: 'Field' }]), []);
  assert.deepEqual(billingCc([{ location: 'Field' }, { location: 'Shop' }]), ['bob@vetequip.com']);
});

test('preventative annual maintenance has its own billing line', async () => {
  const { serviceLabel } = await import('../src/lib/billing.js');
  assert.equal(serviceLabel({ mode: 'vap', serviceType: 'Preventative annual maintenance' }), 'Vaporizer preventative annual maintenance');
  assert.equal(serviceLabel({ mode: 'full', serviceType: 'Preventative annual maintenance' }), 'Machine + vaporizer preventative annual maintenance');
  assert.equal(serviceLabel({ mode: 'full', serviceType: 'Efficacy test' }), 'Machine + vaporizer certification');
});
