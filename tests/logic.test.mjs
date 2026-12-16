import test from 'node:test';
import assert from 'node:assert/strict';
import { tolerancePct, judge, readingStats, nextTrackingNumber, initials, safeName, certificateFileName, certificateFolder, partsSubtotal, itemsFailed } from '../src/lib/calc.js';
import { recordFields, partFields, inspectionDetails } from '../src/lib/fields.js';
import { uploadRecord } from '../src/lib/upload.js';
import { makeGraph, GraphError } from '../src/lib/graph.js';
import { mapFields, coerce, RECORD_COLUMNS, PART_COLUMNS, CERTIFICATE_COLUMNS } from '../src/lib/columns.js';
import { samples } from './samples.mjs';

test('tolerance is 20% for Penlon or Sigma Delta, else 15%', () => {
  assert.equal(tolerancePct({ vMfr: 'VetEquip', vModel: 'Tec 3' }), 15);
  assert.equal(tolerancePct({ vMfr: ' penlon ' }), 20);
  assert.equal(tolerancePct({ vMfr: 'Other', vModel: 'sigma  delta' }), 20);
});

test('pass/fail matches the spreadsheet formulas', () => {
  assert.equal(judge('1.15', 1, 15), true);
  assert.equal(judge('1.16', 1, 15), false);
  assert.equal(judge('0.85', 1, 15), true);
  assert.equal(judge('0.88', 1, 20), true);
  assert.equal(judge('5.75', 5, 15), true);
  assert.equal(judge('', 1, 15), null);
  assert.equal(judge('abc', 1, 15), null);
  const st = readingStats(samples.sareptaBoth.readings, 15);
  assert.deepEqual(st, { entered: 10, failed: 0 });
});

test('tracking numbers: two initials, date, next free letter', () => {
  assert.equal(initials('Justin Haynes'), 'JH');
  assert.equal(initials('John Vigil'), 'JV');
  assert.equal(nextTrackingNumber('Justin Haynes', '2026-11-20', []), 'JH261120A');
  assert.equal(nextTrackingNumber('Justin Haynes', '2026-11-20', ['JH261120A', 'JH261120B']), 'JH261120C');
});

test('file and folder names are safe for SharePoint', () => {
  assert.equal(safeName('VE2977 RC2'), 'VE2977_RC2');
  assert.equal(safeName('A/B: "C"?'), 'A_B_C');
  assert.equal(certificateFileName(samples.cedars), 'Cedars-Sinai_VE2977_RC2_JH261109B.pdf');
  assert.equal(certificateFolder(samples.cedars), '2026/Cedars-Sinai');
});

test('record fields map to the SharePoint columns', () => {
  const f = recordFields(samples.cedars, 'https://x/y.pdf');
  assert.equal(f.Title, 'JH261109B');
  assert.equal(f.RecordType, 'Machine + vaporizer');
  assert.equal(f.ServiceDate, '2026-11-09T12:00:00Z');
  assert.equal(f.ServiceCharge, 225);
  assert.equal(f.Out1LPM_2, 1.92);
  assert.equal(f.Out4LPM_5, 4.98);
  assert.equal(f.TolerancePct, 15);
  assert.equal(f.ReadingsFailed, 0);
  assert.equal(f.ConcentratorPresent, false);
  assert.equal(f.LeakO2, 'OK');
  assert.equal(f.LeakYoke, 'N/A');
  assert.equal(f.LeakAbsorber, undefined); // absorber not present
  assert.equal(f.CertificateUrl, 'https://x/y.pdf');
  assert.equal(f.PartsSubtotal, 202);
  assert.equal(f.PartsSummary, '421103 x1, 171434 x2');
  assert.equal(f.Phone, undefined);
  for (const v of Object.values(f)) assert.notEqual(v, '');
  const vap = recordFields(samples.clemsonPenlon, '');
  assert.equal(vap.RecordType, 'Vaporizer only');
  assert.equal(vap.TolerancePct, 20);
  assert.equal(vap.LeakVaporizer, 'OK');
  assert.equal(vap.LeakO2, undefined);
  assert.equal(vap.MachineMfr, undefined);
  assert.equal(vap.ConcentratorPresent, false);
  assert.equal(vap.AbsorberPresent, false);
  const both = recordFields(samples.sareptaBoth, '');
  assert.equal(both.ConcO2Pct, 95);
  assert.equal(both.ConcPsi, 16);
  assert.equal(both.LeakAbsorber, 'OK');
  assert.match(inspectionDetails(samples.sareptaBoth), /Manometer, calibration check: OK/);
});

test('parts rows and subtotal; custom parts carry no price', () => {
  assert.equal(partsSubtotal(samples.cedars.parts), 202);
  const p = partFields(samples.sareptaBoth, samples.sareptaBoth.parts[0]);
  assert.equal(p.ItemNumber, 'Custom');
  assert.equal(p.UnitPrice, undefined);
  assert.equal(p.Amount, undefined);
  assert.equal(p.Quantity, 1);
});

test('items marked Fail are counted', () => {
  const r = structuredClone(samples.cedars);
  r.values.o2Leak = 'Fail';
  r.values.fRates = 'Fail';
  assert.equal(itemsFailed(r), 2);
});

// ---- upload against a fake SharePoint ----

const cols = (names, extra = []) => ({ value: [{ name: 'Title', displayName: 'Tracking Number' }, ...names.map((n) => ({ name: n, displayName: n })), ...extra] });

function columnRoute(u, recordCols) {
  if (u.includes('/drives/D2/list?')) return { id: 'L3' };
  if (u.includes('/lists/L1/columns')) return recordCols;
  if (u.includes('/lists/L2/columns')) return cols(PART_COLUMNS);
  if (u.includes('/lists/L3/columns')) return cols(CERTIFICATE_COLUMNS);
  return null;
}

function fakeSharePoint({ failRecordOnce = false, duplicate = false, recordCols = cols(RECORD_COLUMNS), mailFails = false } = {}) {
  const state = { files: {}, records: [], parts: [], patched: 0, failed: false, mail: [] };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, opts) => {
    const u = decodeURIComponent(url);
    const c = columnRoute(u, recordCols);
    if (c) return json(200, c);
    if (u.includes('/lists?')) return json(200, { value: [{ id: 'L1', displayName: 'Service Records' }, { id: 'L2', displayName: 'Parts Used' }] });
    if (u.includes('/drives?')) return json(200, { value: [{ id: 'D1', name: 'Documents' }, { id: 'D2', name: 'Service Certificates' }] });
    if (opts.method === 'PUT' && u.includes('/drives/D2/root:/')) {
      const path = u.split('/root:/')[1].split(':/content')[0];
      state.files[path] = true;
      return json(201, { id: 'F' + Object.keys(state.files).length, webUrl: 'https://sp/' + path });
    }
    if (opts.method === 'POST' && u.endsWith('/me/sendMail')) {
      if (mailFails) return json(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } });
      state.mail.push(JSON.parse(opts.body).message); return new Response(null, { status: 202 });
    }
    if (opts.method === 'PATCH' && u.includes('/listItem/fields')) { state.patched++; return json(200, {}); }
    if (opts.method === 'PATCH' && /\/lists\/L1\/items\/R\d+\/fields/.test(u)) {
      const i = Number(u.match(/items\/R(\d+)/)[1]) - 1; Object.assign(state.records[i], JSON.parse(opts.body)); state.recordPatches = (state.recordPatches || 0) + 1; return json(200, {});
    }
    if (opts.method === 'DELETE' && /\/lists\/L2\/items\/P\d+/.test(u)) {
      const id = u.match(/items\/(P\d+)/)[1]; state.parts = state.parts.filter((x) => x._id !== id); return new Response(null, { status: 204 });
    }
    if (opts.method === 'POST' && u.includes('/lists/L1/items')) {
      if (failRecordOnce && !state.failed) { state.failed = true; return json(500, { error: { code: 'generalException', message: 'boom' } }); }
      const body = JSON.parse(opts.body);
      if (duplicate || state.records.some((r) => r.Title === body.fields.Title)) return json(409, { error: { code: 'nameAlreadyExists', message: 'duplicate value' } });
      state.records.push(body.fields);
      return json(201, { id: 'R' + state.records.length });
    }
    if (opts.method === 'GET' && u.includes('/lists/L1/items')) return json(200, { value: state.records.map((f, i) => ({ id: 'R' + (i + 1), fields: f })) });
    if (opts.method === 'POST' && u.includes('/lists/L2/items')) { state.partSeq = (state.partSeq || 0) + 1; const id = 'P' + state.partSeq; state.parts.push({ ...JSON.parse(opts.body).fields, _id: id }); return json(201, { id }); }
    if (opts.method === 'GET' && u.includes('/lists/L2/items')) return json(200, { value: state.parts.map((x) => ({ id: x._id })) });
    return json(404, { error: { code: 'notFound', message: 'no route ' + u } });
  };
  return { state, graph: makeGraph(async () => 'tok', fetchImpl) };
}

function deps(graph) {
  const saved = [];
  let cache = null;
  return {
    saved,
    d: {
      graph,
      cache: { get: () => cache, set: (v) => { cache = v; } },
      getFile: async () => new Blob(['x'], { type: 'image/jpeg' }),
      save: async (r) => { saved.push(structuredClone(r)); },
      makePdf: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
    },
  };
}

test('upload creates the certificate, attachments, record and parts once', async () => {
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  const rec = { ...structuredClone(samples.cedars), id: '1', status: 'pending', files: [{ id: 'f1', name: 'leak photo.jpg' }] };
  const out = await uploadRecord(rec, d);
  assert.equal(out.status, 'uploaded', out.error);
  assert.ok(sp.state.files['2026/Cedars-Sinai/Cedars-Sinai_VE2977_RC2_JH261109B.pdf']);
  assert.ok(sp.state.files['2026/Cedars-Sinai/JH261109B attachments/leak_photo.jpg']);
  assert.equal(sp.state.records.length, 1);
  assert.equal(sp.state.records[0].CertificateUrl, 'https://sp/2026/Cedars-Sinai/Cedars-Sinai_VE2977_RC2_JH261109B.pdf');
  assert.equal(sp.state.parts.length, 2);
  assert.equal(sp.state.patched, 1);
});

test('an interrupted upload resumes without duplicating anything', async () => {
  const sp = fakeSharePoint({ failRecordOnce: true });
  const { d } = deps(sp.graph);
  const rec = { ...structuredClone(samples.cedars), id: '1', status: 'pending' };
  const first = await uploadRecord(rec, d);
  assert.equal(first.status, 'error');
  assert.ok(first.progress.pdf);
  const second = await uploadRecord(first, d);
  assert.equal(second.status, 'uploaded', second.error);
  assert.equal(Object.keys(sp.state.files).length, 1);
  assert.equal(sp.state.records.length, 1);
  assert.equal(sp.state.parts.length, 2);
});

test('a record already in SharePoint with the same serial is adopted, a different one is refused', async () => {
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  sp.state.records.push({ Title: 'JH261109B', VapSN: 'VE2977 RC2' });
  const ok = await uploadRecord({ ...structuredClone(samples.cedars), id: '1', status: 'pending', parts: [] }, d);
  assert.equal(ok.status, 'uploaded', ok.error);
  assert.equal(sp.state.records.length, 1);
  const other = { ...structuredClone(samples.cedars), id: '2', status: 'pending', parts: [] };
  other.values.vSn = 'DIFFERENT';
  const bad = await uploadRecord(other, d);
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /already used/);
});

test('unknown column errors are explained in plain words', async () => {
  const fetchImpl = async (url, opts) => {
    const c = columnRoute(decodeURIComponent(url), cols(RECORD_COLUMNS));
    if (c) return new Response(JSON.stringify(c), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/lists?')) return new Response(JSON.stringify({ value: [{ id: 'L1', displayName: 'Service Records' }, { id: 'L2', displayName: 'Parts Used' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/drives?')) return new Response(JSON.stringify({ value: [{ id: 'D2', name: 'Service Certificates' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (opts.method === 'PUT') return new Response(JSON.stringify({ id: 'F1', webUrl: 'u' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    if (opts.method === 'PATCH') return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ error: { code: 'invalidRequest', message: "Field 'LeakYoke' is not recognized" } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  };
  const { d } = deps(makeGraph(async () => 'tok', fetchImpl));
  const out = await uploadRecord({ ...structuredClone(samples.cedars), id: '1', status: 'pending' }, d);
  assert.equal(out.status, 'error');
  assert.match(out.error, /no column named "LeakYoke"/);
});

test('columns are matched by display name; Hyperlink and missing optional columns are skipped', () => {
  const columns = [
    { name: 'Facility', displayName: 'Facility' },
    { name: 'Vap_x0020_SN', displayName: 'Vap SN' },
    { name: 'CertificateLink', displayName: 'CertificateUrl', hyperlinkOrPicture: {} },
  ];
  const r = mapFields({ Title: 'T', Facility: 'A', VapSN: 'B', CertificateUrl: 'u', Zip: '1' }, columns);
  assert.deepEqual(r.fields, { Title: 'T', Facility: 'A', Vap_x0020_SN: 'B' });
  assert.deepEqual(r.skipped, ['CertificateUrl']);
  assert.deepEqual(r.missing, ['Zip']);
});

test('a renamed Hyperlink certificate column no longer blocks the upload', async () => {
  const names = RECORD_COLUMNS.filter((n) => n !== 'CertificateUrl');
  const sp = fakeSharePoint({ recordCols: cols(names, [{ name: 'CertificateLink', displayName: 'CertificateUrl', hyperlinkOrPicture: {} }]) });
  const { d } = deps(sp.graph);
  const out = await uploadRecord({ ...structuredClone(samples.cedars), id: '1', status: 'pending' }, d);
  assert.equal(out.status, 'uploaded', out.error);
  assert.equal(sp.state.records[0].CertificateUrl, undefined);
  assert.equal(sp.state.records[0].CertificateLink, undefined);
});

test('all missing columns are reported together before anything is uploaded', async () => {
  const names = RECORD_COLUMNS.filter((n) => !['LeakO2', 'LeakYoke', 'ConcPsi'].includes(n));
  const sp = fakeSharePoint({ recordCols: cols(names) });
  const { d } = deps(sp.graph);
  const out = await uploadRecord({ ...structuredClone(samples.cedars), id: '1', status: 'pending' }, d);
  assert.equal(out.status, 'error');
  assert.match(out.error, /"ConcPsi", "LeakO2", "LeakYoke"|"LeakO2", "LeakYoke", "ConcPsi"/);
  assert.equal(Object.keys(sp.state.files).length, 0);
});

test('values are converted to each column type', () => {
  assert.deepEqual(coerce({ number: {} }, '90048'), { value: 90048 });
  assert.deepEqual(coerce({ currency: {} }, 225), { value: 225 });
  assert.ok(coerce({ number: {} }, 'abc').skip);
  assert.deepEqual(coerce({ text: {} }, 1.92), { value: '1.92' });
  assert.deepEqual(coerce({ text: {} }, true), { value: 'Yes' });
  assert.deepEqual(coerce({ boolean: {} }, 'Yes'), { value: true });
  assert.deepEqual(coerce({ choice: { choices: ['Machine + Vaporizer', 'Vaporizer only'] } }, 'Machine + vaporizer'), { value: 'Machine + Vaporizer' });
  assert.ok(coerce({ choice: { choices: ['A'] } }, 'B').skip);
  assert.deepEqual(coerce({ choice: { choices: ['A'], allowTextEntry: true } }, 'B'), { value: 'B' });
  const long = 'x'.repeat(300);
  const t = coerce({ text: { allowMultipleLines: false, maxLength: 255 } }, long);
  assert.equal(t.value.length, 255);
  assert.equal(coerce({ text: { allowMultipleLines: true } }, long).value.length, 300);
  assert.ok(coerce({ personOrGroup: {} }, 'x').skip);
});

test('errors name the step that failed', async () => {
  const sp = fakeSharePoint({ failRecordOnce: true });
  const { d } = deps(sp.graph);
  const out = await uploadRecord({ ...structuredClone(samples.cedars), id: '1', status: 'pending' }, d);
  assert.match(out.error, /^Saving the record: SharePoint error 500/);
});

test('a vaporizer-only shop record emails Marie, cc Bob, once, with the PDF link', async () => {
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  const vap = Object.values(samples).find((x) => x.mode === 'vap');
  const rec = { ...structuredClone(vap), id: '9', status: 'pending', location: 'Shop', parts: [] };
  const out = await uploadRecord(rec, d);
  assert.equal(out.status, 'uploaded', out.error);
  assert.equal(sp.state.mail.length, 1);
  const m = sp.state.mail[0];
  assert.deepEqual(m.toRecipients.map((r) => r.emailAddress.address), ['marie@vetequip.com']);
  assert.deepEqual(m.ccRecipients.map((r) => r.emailAddress.address), ['bob@vetequip.com']);
  assert.ok(m.subject.includes(rec.values.vSn) && m.subject.includes(rec.values.facility), m.subject);
  assert.ok(m.body.content.includes('href="' + out.progress.pdf.webUrl + '"'));
  assert.ok(m.body.content.includes('ready to be sent back'));
  await uploadRecord({ ...out, status: 'pending' }, d);
  assert.equal(sp.state.mail.length, 1);
});

test('no email for field work, machine records or imports; a mail failure does not block the upload', async () => {
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  const vap = Object.values(samples).find((x) => x.mode === 'vap');
  await uploadRecord({ ...structuredClone(vap), id: '1', status: 'pending', location: 'Field', parts: [] }, d);
  await uploadRecord({ ...structuredClone(samples.cedars), id: '2', status: 'pending', location: 'Shop' }, d);
  await uploadRecord({ ...structuredClone(vap), tn: 'JH250101A', id: '3', status: 'pending', location: 'Shop', imported: true, parts: [] }, d);
  assert.equal(sp.state.mail.length, 0);
  const sp2 = fakeSharePoint({ mailFails: true });
  const out = await uploadRecord({ ...structuredClone(vap), id: '4', status: 'pending', location: 'Shop', parts: [] }, deps(sp2.graph).d);
  assert.equal(out.status, 'uploaded', out.error);
  assert.ok(out.notes.some((n) => n.includes('was not sent')), out.notes.join('|'));
});

test('vaporizer-only records send No for concentrator and absorber', async () => {
  const { recordFields } = await import('../src/lib/fields.js');
  const vap = Object.values(samples).find((x) => x.mode === 'vap');
  const f = recordFields({ ...structuredClone(vap), toggles: {} }, '');
  assert.equal(f.ConcentratorPresent, false);
  assert.equal(f.AbsorberPresent, false);
});

test('no ready-to-ship email for a shop vaporizer that failed a reading or a checklist item', async () => {
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  const vap = Object.values(samples).find((x) => x.mode === 'vap');
  const { passedAllTesting } = await import('../src/lib/upload.js');
  assert.ok(passedAllTesting(vap));
  const badItem = structuredClone(vap);
  const ck = (await import('../src/data/forms.js')).checklistItems(badItem)[0];
  badItem.values[ck.id] = 'Fail';
  const badReading = structuredClone(vap);
  const k = Object.keys(badReading.readings).find((x) => /^a/.test(x) && badReading.readings[x] !== '' && badReading.readings[x] != null);
  badReading.readings[k] = '9.9';
  const none = { ...structuredClone(vap), readings: {} };
  for (const [i, r] of [badItem, badReading, none].entries()) {
    assert.equal(passedAllTesting(r), false, 'case ' + i);
    const out = await uploadRecord({ ...r, tn: 'JH2612' + i + '0A', id: 'x' + i, status: 'pending', location: 'Shop', parts: [] }, d);
    assert.equal(out.status, 'uploaded', out.error);
  }
  assert.equal(sp.state.mail.length, 0);
});

test('editing an uploaded record corrects it in SharePoint in place: same row, same certificate, parts replaced', async () => {
  const { reopenForEdit, billingChanged } = await import('../src/lib/upload.js');
  const sp = fakeSharePoint();
  const { d } = deps(sp.graph);
  const vap = Object.values(samples).find((x) => x.mode === 'vap');
  const first = await uploadRecord({ ...structuredClone(vap), id: 'e1', status: 'pending', parts: [{ no: '180104', desc: 'Seal', qty: 1, price: 5 }, { no: '180105', desc: 'Washer', qty: 2, price: 1 }] }, d);
  assert.equal(first.status, 'uploaded', first.error);
  assert.equal(sp.state.records.length, 1);
  assert.equal(sp.state.parts.length, 2);
  const files = Object.keys(sp.state.files).length;

  const ed = reopenForEdit(first);
  assert.equal(ed.status, 'draft');
  assert.equal(ed.edit.original.status, 'uploaded');
  ed.comments = 'Corrected reading';
  ed.parts = [{ no: '180104', desc: 'Seal', qty: 1, price: 5 }];
  assert.equal(billingChanged(ed) !== null, true);
  const second = await uploadRecord({ ...ed, status: 'pending' }, d);
  assert.equal(second.status, 'uploaded', second.error);
  assert.equal(second.tn, first.tn);
  assert.equal(sp.state.records.length, 1, 'no second row');
  assert.equal(sp.state.recordPatches, 1);
  assert.equal(sp.state.records[0].Comments, 'Corrected reading');
  assert.equal(sp.state.parts.length, 1, 'old parts replaced');
  assert.equal(Object.keys(sp.state.files).length, files, 'certificate replaced at the same path');

  const onlyReading = reopenForEdit(second);
  onlyReading.comments = 'x';
  assert.equal(billingChanged(onlyReading), null);
});

test('corrected billing email shows what was billed and what it should be', async () => {
  const { correctionEmail } = await import('../src/lib/billing.js');
  const rec = { tn: 'MH261216A', tech: 'Mike Hernandez', mode: 'vap', fee: '100.00', values: { facility: 'AccuLabs', vSn: 'VE1' }, parts: [] };
  const m = correctionEmail({ facility: 'AccuLabs', tech: 'Mike Hernandez', before: { mode: 'vap', fee: '100.00', parts: [{ no: '180104', desc: 'Seal', qty: 1, price: 5 }] } }, rec);
  assert.equal(m.subject, 'Corrected billing: AccuLabs - SN VE1 - Mike Hernandez');
  assert.ok(m.body.content.includes('Was billed'));
  assert.ok(m.body.content.includes('$105.00'));
  assert.ok(m.body.content.includes('Should be'));
  assert.ok(m.body.content.includes('$100.00'));
});
