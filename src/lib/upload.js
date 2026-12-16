// Uploads a submitted record to SharePoint in retry-safe steps.
// Each finished step is saved on the record, so an interrupted upload resumes where it stopped
// and never creates a second copy of anything.

import { SHAREPOINT, SHOP_READY_EMAIL } from '../config.js';
import { encodePath, GraphError } from './graph.js';
import { recordFields, partFields, certificateFields } from './fields.js';
import { certificateFileName, certificateFolder, safeName, readingStats, tolerancePct, usDate, itemsFailed } from './calc.js';
import { recordFleetService } from './fleet.js';
import { loadColumns, mapFields, missingColumns, missingMessage, RECORD_COLUMNS, PART_COLUMNS, CERTIFICATE_COLUMNS } from './columns.js';

const SMALL = 4 * 1024 * 1024;
const CHUNK = 320 * 1024 * 10; // upload sessions need multiples of 320 KiB

const site = () => '/sites/' + SHAREPOINT.siteId;

export async function resolveTargets(graph, cache) {
  const hit = cache?.get();
  if (hit?.recordsListId && hit?.partsListId && hit?.driveId && hit?.libraryListId) return hit;
  const lists = await graph.get(site() + '/lists?$select=id,displayName&$top=200');
  const byName = (n) => lists.value.find((l) => l.displayName.toLowerCase() === n.toLowerCase())?.id;
  const drives = await graph.get(site() + '/drives?$select=id,name');
  const drive = drives.value.find((d) => d.name.toLowerCase() === SHAREPOINT.certificatesLibrary.toLowerCase());
  const t = { recordsListId: byName(SHAREPOINT.recordsList), partsListId: byName(SHAREPOINT.partsList), driveId: drive?.id };
  const missing = [];
  if (!t.recordsListId) missing.push('the "' + SHAREPOINT.recordsList + '" list');
  if (!t.partsListId) missing.push('the "' + SHAREPOINT.partsList + '" list');
  if (!t.driveId) missing.push('the "' + SHAREPOINT.certificatesLibrary + '" library');
  if (missing.length) throw new Error('SharePoint is missing ' + missing.join(', ') + '.');
  t.libraryListId = (await graph.get('/drives/' + t.driveId + '/list?$select=id')).id;
  cache?.set(t);
  return t;
}

async function uploadBlob(graph, driveId, path, blob) {
  const p = '/drives/' + driveId + '/root:/' + encodePath(path) + ':';
  if (blob.size <= SMALL) {
    return graph.put(p + '/content?@microsoft.graph.conflictBehavior=replace', blob);
  }
  const session = await graph.post(p + '/createUploadSession', { item: { '@microsoft.graph.conflictBehavior': 'replace' } });
  let item = null;
  for (let start = 0; start < blob.size; start += CHUNK) {
    const end = Math.min(start + CHUNK, blob.size);
    const res = await graph.call('PUT', session.uploadUrl, {
      absolute: true,
      auth: false,
      body: blob.slice(start, end),
      headers: { 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + blob.size },
      raw: true,
    });
    if (res.status === 200 || res.status === 201) item = await res.json();
  }
  return item;
}

function explain(e) {
  if (e instanceof GraphError) {
    const m = e.message || '';
    const field = m.match(/Field '([^']+)' is not recognized/i) || m.match(/column '([^']+)' does not exist/i);
    if (field) return 'SharePoint has no column named "' + field[1] + '". Check the column names in the SharePoint setup doc.';
    if (e.status === 403) return 'SharePoint refused access (403). Check the app\'s site permission and that you are a member of the Service Records site.';
    if (e.status === 404) return 'SharePoint could not find the site, list or library (404).';
    return 'SharePoint error ' + e.status + ': ' + m;
  }
  return e?.message || String(e);
}

function explainMail(e) {
  if (e instanceof GraphError) return 'Outlook would not send it (' + e.status + (e.status === 403 ? ', check the Mail.Send permission in Entra' : ': ' + (e.message || '')) + ')';
  return e?.message || String(e);
}

async function findRecordItem(graph, listId, tn, vapSnName = 'VapSN') {
  const res = await graph.get(
    site() + '/lists/' + listId + '/items?$expand=fields($select=Title,' + vapSnName + ")&$filter=fields/Title eq '" + tn.replace(/'/g, "''") + "'",
    { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } },
  );
  return res.value?.[0] || null;
}

async function partIds(graph, listId, tn) {
  const res = await graph.get(
    site() + '/lists/' + listId + "/items?$select=id&$filter=fields/Title eq '" + tn.replace(/'/g, "''") + "'&$top=500",
    { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } },
  );
  return (res.value || []).map((x) => x.id);
}

async function countParts(graph, listId, tn) {
  try {
    const res = await graph.get(
      site() + '/lists/' + listId + "/items?$select=id&$filter=fields/Title eq '" + tn.replace(/'/g, "''") + "'&$top=500",
      { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } },
    );
    return res.value?.length || 0;
  } catch {
    return null;
  }
}

// All tracking numbers already in Service Records, for spotting duplicates before an import.
export async function existingTrackingNumbers(graph, cache) {
  const t = await resolveTargets(graph, cache);
  const out = new Set();
  let next = site() + '/lists/' + t.recordsListId + '/items?$expand=fields($select=Title)&$select=id&$top=999';
  while (next) {
    const res = await graph.get(next.replace(/^https:\/\/graph\.microsoft\.com\/v1\.0/, ''));
    for (const it of res.value || []) if (it.fields?.Title) out.add(String(it.fields.Title).trim().toUpperCase());
    next = res['@odata.nextLink'] || null;
  }
  return out;
}

// Only a unit that passed everything is ready to ship: readings entered and all within
// tolerance, and no checklist item marked Fail.
export function passedAllTesting(rec) {
  const stats = readingStats(rec.readings || {}, tolerancePct(rec.values || {}));
  return stats.entered > 0 && stats.failed === 0 && itemsFailed(rec) === 0;
}

export function needsShopEmail(rec) {
  return rec.mode !== 'full' && rec.location === 'Shop' && !rec.imported && passedAllTesting(rec);
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function shopReadyEmail(rec, pdfUrl) {
  const v = rec.values || {};
  const sn = v.vSn || 'no serial';
  const facility = v.facility || 'Unknown facility';
  const result = 'Passed: all output readings within tolerance, no checklist failures';
  const rows = [
    ['Facility', facility],
    ['Vaporizer', [v.vMfr, v.vModel].filter(Boolean).join(' ') + ' · SN ' + sn],
    ['Service', (rec.serviceType || 'Efficacy test') + ' · ' + usDate(rec.date) + ' · ' + (rec.tech || '')],
    ['Tracking number', rec.tn],
    ['Result', result],
  ];
  const body = '<p>The vaporizer below has been serviced in the shop and is ready to be sent back to the customer.</p>'
    + '<table cellpadding="4" style="border-collapse:collapse">' + rows.map(([k, x]) => '<tr><td style="color:#555">' + esc(k) + '</td><td><b>' + esc(x) + '</b></td></tr>').join('') + '</table>'
    + (pdfUrl ? '<p><a href="' + esc(pdfUrl) + '">Open the service certificate (PDF) in SharePoint</a></p>' : '')
    + '<p style="color:#777;font-size:12px">Sent automatically by the Service Sheet app.</p>';
  return {
    subject: 'Ready to ship: ' + facility + ' - vaporizer SN ' + sn,
    body: { contentType: 'HTML', content: body },
    toRecipients: SHOP_READY_EMAIL.to.map((a) => ({ emailAddress: { address: a } })),
    ccRecipients: SHOP_READY_EMAIL.cc.map((a) => ({ emailAddress: { address: a } })),
  };
}

// deps: { graph, cache, getFile(id) -> Blob, save(rec), makePdf(rec) -> Blob, onStep(rec, text) }
export async function uploadRecord(input, deps) {
  const rec = structuredClone(input);
  rec.progress = rec.progress || {};
  let stage = 'Connecting to SharePoint';
  const notes = new Set();
  const map = (fields, columns) => {
    const m = mapFields(fields, columns);
    for (const n of m.notes) notes.add(n);
    return m.fields;
  };
  const step = async (text) => {
    if (/^(Uploading|Saving|Labelling)/.test(text)) stage = text;
    await deps.save(rec);
    deps.onStep?.(rec, text);
  };
  try {
    const t = await resolveTargets(deps.graph, deps.cache);
    const cols = {
      records: await loadColumns(deps.graph, site() + '/lists/' + t.recordsListId),
      parts: await loadColumns(deps.graph, site() + '/lists/' + t.partsListId),
      library: await loadColumns(deps.graph, site() + '/lists/' + t.libraryListId),
    };
    const problems = [];
    const mr = missingColumns(RECORD_COLUMNS, cols.records);
    const mp = missingColumns(PART_COLUMNS, cols.parts);
    const ml = missingColumns(CERTIFICATE_COLUMNS, cols.library);
    if (mr.length) problems.push(missingMessage('list "' + SHAREPOINT.recordsList + '"', mr));
    if (mp.length) problems.push(missingMessage('list "' + SHAREPOINT.partsList + '"', mp));
    if (ml.length) problems.push(missingMessage('library "' + SHAREPOINT.certificatesLibrary + '"', ml));
    if (problems.length) throw new Error(problems.join(' '));
    const vapSnCol = mapFields({ VapSN: 'x' }, cols.records).fields;
    const vapSnName = Object.keys(vapSnCol)[0] || 'VapSN';
    const folder = certificateFolder(rec);

    // 1. Certificate PDF
    if (!rec.progress.pdf) {
      await step('Uploading certificate');
      const blob = await deps.makePdf(rec);
      const item = await uploadBlob(deps.graph, t.driveId, folder + '/' + certificateFileName(rec), blob);
      const old = rec.progress.oldPdf;
      rec.progress.pdf = { id: item.id, webUrl: item.webUrl };
      if (old?.id && old.id !== item.id) {
        // An edit moved the certificate (new facility or date): remove the out-of-date copy.
        try { await deps.graph.del('/drives/' + t.driveId + '/items/' + old.id); } catch (e) { if (!(e instanceof GraphError && e.status === 404)) throw e; }
      }
      delete rec.progress.oldPdf;
      await step('Certificate uploaded');
    }
    if (!rec.progress.pdfFields) {
      await step('Labelling the certificate');
      await deps.graph.patch('/drives/' + t.driveId + '/items/' + rec.progress.pdf.id + '/listItem/fields', map(certificateFields(rec), cols.library));
      rec.progress.pdfFields = true;
      await step('Certificate labelled');
    }

    // 2. Attachments
    rec.progress.files = rec.progress.files || {};
    for (const f of rec.files || []) {
      if (rec.progress.files[f.id]) continue;
      await step('Uploading ' + f.name);
      const blob = await deps.getFile(f.id);
      if (!blob) throw new Error('The attachment "' + f.name + '" is missing from this tablet.');
      const item = await uploadBlob(deps.graph, t.driveId, folder + '/' + rec.tn + ' attachments/' + safeName(f.name.replace(/\.[^.]+$/, '')) + (f.name.match(/\.[^.]+$/)?.[0] || ''), blob);
      rec.progress.files[f.id] = item?.webUrl || true;
      await step(f.name + ' uploaded');
    }

    // 3. Service Records row
    if (!rec.progress.recordId) {
      await step('Saving the record');
      try {
        const item = await deps.graph.post(site() + '/lists/' + t.recordsListId + '/items', { fields: map(recordFields(rec, rec.progress.pdf.webUrl), cols.records) });
        rec.progress.recordId = item.id;
      } catch (e) {
        const dup = e instanceof GraphError && (e.status === 409 || /duplicate|unique/i.test(e.message));
        if (!dup) throw e;
        const existing = await findRecordItem(deps.graph, t.recordsListId, rec.tn, vapSnName);
        const same = existing && String(existing.fields?.[vapSnName] || '').trim() === String(rec.values?.vSn || '').trim();
        if (!same) throw new Error('Tracking number ' + rec.tn + ' is already used by a different record in SharePoint.');
        rec.progress.recordId = existing.id;
      }
      await step('Record saved');
    }

    if (rec.progress.recordId && rec.progress.updateRecord) {
      await step('Saving the corrected record');
      await deps.graph.patch(site() + '/lists/' + t.recordsListId + '/items/' + rec.progress.recordId + '/fields', map(recordFields(rec, rec.progress.pdf.webUrl), cols.records));
      delete rec.progress.updateRecord;
      await step('Record saved');
    }

    // 4. Parts Used rows (an edit first clears the rows it uploaded before)
    if (rec.progress.clearParts) {
      await step('Saving the corrected parts');
      for (const id of await partIds(deps.graph, t.partsListId, rec.tn)) {
        try { await deps.graph.del(site() + '/lists/' + t.partsListId + '/items/' + id); } catch (e) { if (!(e instanceof GraphError && e.status === 404)) throw e; }
      }
      delete rec.progress.clearParts;
      rec.progress.partsDone = 0;
      rec.progress.partsStarted = false;
      await step('Old parts cleared');
    }
    const parts = rec.parts || [];
    if ((rec.progress.partsDone || 0) < parts.length) {
      if (rec.progress.partsStarted) {
        const n = await countParts(deps.graph, t.partsListId, rec.tn);
        if (n !== null && n > (rec.progress.partsDone || 0)) rec.progress.partsDone = Math.min(n, parts.length);
      }
      rec.progress.partsStarted = true;
      for (let i = rec.progress.partsDone || 0; i < parts.length; i++) {
        await step('Saving part ' + (i + 1) + ' of ' + parts.length);
        await deps.graph.post(site() + '/lists/' + t.partsListId + '/items', { fields: map(partFields(rec, parts[i]), cols.parts) });
        rec.progress.partsDone = i + 1;
        await step('Part ' + (i + 1) + ' saved');
      }
    }

    // 5. Fleet unit: if this vaporizer is a loaner or exchange unit, record its efficacy test.
    if (!rec.progress.fleet) {
      await step('Saving the fleet unit\'s test date');
      const updated = await (deps.fleetService || recordFleetService)(deps.graph, rec);
      rec.progress.fleet = updated ? updated.sn : 'not a fleet unit';
      await step('Fleet checked');
    }

    // 6. Shop vaporizer done: tell the office it is ready to ship back. Never blocks the upload.
    if (!rec.progress.email && needsShopEmail(rec)) {
      await step('Emailing ' + SHOP_READY_EMAIL.to.join(', '));
      try {
        await (deps.mailGraph || deps.graph).post('/me/sendMail', { message: shopReadyEmail(rec, rec.progress.pdf.webUrl), saveToSentItems: true });
        rec.progress.email = new Date().toISOString();
      } catch (e) {
        if (e?.name === 'Offline') throw e;
        rec.progress.email = 'failed';
        notes.add('The "ready to ship" email to ' + SHOP_READY_EMAIL.to.join(', ') + ' was not sent (' + explainMail(e) + '). Please let them know.');
      }
      await step('Email step done');
    }

    rec.status = 'uploaded';
    rec.uploadedAt = new Date().toISOString();
    rec.error = null;
    rec.notes = [...notes];
    await step('Uploaded');
    return rec;
  } catch (e) {
    if (e?.name === 'SignInNeeded' || e?.name === 'Offline') {
      rec.status = 'pending';
      rec.error = null;
      await deps.save(rec);
      throw e;
    }
    rec.status = 'error';
    rec.error = stage + ': ' + explain(e);
    await deps.save(rec);
    deps.onStep?.(rec, rec.error);
    return rec;
  }
}

// Billing email for a finished job, once all its records have uploaded.
// Returns the job with status 'sent', or 'failed' and a message. Offline and sign-in errors are thrown.
export async function sendBillingJob(job, recs, deps) {
  const { billingEmail, correctionEmail } = await import('./billing.js');
  const links = [];
  try {
    const t = await resolveTargets(deps.graph, deps.cache);
    const folders = [...new Set(recs.map((r) => certificateFolder(r)))];
    for (const f of folders) {
      const item = await deps.graph.get('/drives/' + t.driveId + '/root:/' + encodePath(f) + '?$select=webUrl');
      if (item?.webUrl) links.push({ label: job.facility + ' reports' + (folders.length > 1 ? ' (' + f.slice(0, 4) + ')' : ''), url: item.webUrl });
    }
  } catch (e) {
    if (e?.name === 'SignInNeeded' || e?.name === 'Offline') throw e;
  }
  if (!links.length || job.kind === 'correction') {
    links.length = 0;
    for (const r of recs) if (r.progress?.pdf?.webUrl) links.push({ label: r.tn, url: r.progress.pdf.webUrl });
  }
  try {
    const message = job.kind === 'correction' ? correctionEmail(job, recs[0], links) : billingEmail(job, recs, links);
    await (deps.mailGraph || deps.graph).post('/me/sendMail', { message, saveToSentItems: true });
    return { ...job, status: 'sent', sentAt: new Date().toISOString(), error: null };
  } catch (e) {
    if (e?.name === 'Offline') throw e;
    return { ...job, status: 'failed', error: explainMail(e) };
  }
}

// Reopen a submitted record for editing. Its tracking number stays; whatever already reached
// SharePoint is replaced on the next upload (certificate, record row, parts rows).
export function reopenForEdit(rec) {
  const r = structuredClone(rec);
  const original = structuredClone(rec);
  const p = r.progress || {};
  const wasUploaded = !!(p.pdf || p.recordId);
  r.edit = {
    at: new Date().toISOString(),
    wasUploaded,
    original,
    before: { mode: r.mode, serviceType: r.serviceType, fee: r.fee, parts: r.parts || [], billTo: r.values?.billTo || '', po: r.values?.po || '', values: { vSn: r.values?.vSn, facility: r.values?.facility } },
  };
  if (p.pdf) { p.oldPdf = p.pdf; delete p.pdf; }
  delete p.pdfFields;
  if (p.recordId) p.updateRecord = true;
  if (p.partsStarted || p.partsDone) p.clearParts = true;
  if (p.email === 'failed') delete p.email;
  r.progress = p;
  r.status = 'draft';
  delete r.error;
  r.notes = [];
  return r;
}

// What billing would see differently after an edit, or null when nothing billable changed.
export function billingChanged(rec) {
  const b = rec.edit?.before;
  if (!b) return null;
  const key = (x) => JSON.stringify([x.mode, x.serviceType, String(x.fee ?? ''), (x.parts || []).map((p) => [p.no, p.desc, p.qty, p.price]), (x.billTo || '').trim(), (x.po || '').trim()]);
  const now = { mode: rec.mode, serviceType: rec.serviceType, fee: rec.fee, parts: rec.parts || [], billTo: rec.values?.billTo, po: rec.values?.po };
  return key(b) === key(now) ? null : { before: b, now };
}
