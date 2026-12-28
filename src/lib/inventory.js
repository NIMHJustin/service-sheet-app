// RAS-4 parts inventory: counts, builds, forecast and reorder plan.
//
// The parts live in a SharePoint list (one row per part, with its count on hand and on order);
// every change is also written to a transactions list, so a count can always be explained.
// Changes made in the app are queued as actions, shown at once, and uploaded in order.

import { SHAREPOINT, INVENTORY } from '../config.js';
import { loadColumns, mapFields } from './columns.js';
import { money } from './calc.js';

const site = () => '/sites/' + SHAREPOINT.siteId;
const num = (v, d = 0) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : d;
};
export const keyOf = (no) => String(no || '').trim().toUpperCase();
const DAYS_PER_MONTH = 30.44;

// ----- what can be built -----

export const kitParts = (parts) => parts.filter((p) => p.inKit && num(p.perUnit) > 0);

export function buildable(parts) {
  const kit = kitParts(parts);
  if (!kit.length) return { units: 0, limiting: [] };
  const per = kit.map((p) => ({ p, n: Math.floor(Math.max(0, num(p.onHand)) / num(p.perUnit)) }));
  const units = Math.min(...per.map((x) => x.n));
  return { units, limiting: per.filter((x) => x.n === units).map((x) => x.p) };
}

// ----- demand forecast from packing slips -----

// months: { 'YYYY-MM': units }. Average of the last `window` full months before `today`,
// times (1 + growth). Also the largest month and the busiest quarter, for context.
export function forecast(months, { growth = INVENTORY.growth, window = 24, today = new Date() } = {}) {
  const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const keys = [];
  for (let i = window; i >= 1; i--) {
    const d = new Date(end);
    d.setUTCMonth(d.getUTCMonth() - i);
    keys.push(d.toISOString().slice(0, 7));
  }
  // The current month counts too if it already has shipments (it is never smaller than reality).
  const cur = end.toISOString().slice(0, 7);
  const vals = keys.map((k) => num(months[k]));
  const total = vals.reduce((a, b) => a + b, 0) + num(months[cur]);
  const span = window + (months[cur] ? 1 : 0);
  const base = total / span;
  const byYear = {};
  for (const [k, v] of Object.entries(months)) byYear[k.slice(0, 4)] = (byYear[k.slice(0, 4)] || 0) + num(v);
  return {
    base: round1(base),
    monthly: round1(base * (1 + growth)),
    growth,
    window: span,
    largestMonth: Math.max(0, ...Object.values(months).map(num)),
    byYear,
  };
}
const round1 = (x) => Math.round(x * 10) / 10;

// ----- reorder plan -----

// For each kit part: what 30 units need, whether to order now, and how much.
// Reorder when (on hand + on order) would not leave 30 complete units once an order placed today
// arrives; order enough for 30 units plus demand over the lead time and one review period,
// rounded up to whole packages.
export function plan(parts, fc, { goal = INVENTORY.goal, reviewDays = INVENTORY.reviewDays } = {}) {
  const monthly = num(fc?.monthly);
  return parts.map((p) => {
    const per = num(p.perUnit);
    const onHand = num(p.onHand);
    const onOrder = num(p.onOrder);
    const lead = num(p.leadDays, INVENTORY.defaultLeadDays) || INVENTORY.defaultLeadDays;
    const pack = Math.max(1, num(p.packSize, 1) || 1);
    if (!p.inKit || per <= 0) return { ...p, kit: false, status: 'not in kit' };
    const builds = Math.floor(Math.max(0, onHand) / per);
    const need = per * goal;
    const position = onHand + onOrder;
    const leadUnits = (monthly * lead) / DAYS_PER_MONTH;
    const reviewUnits = (monthly * reviewDays) / DAYS_PER_MONTH;
    const reorderAt = Math.ceil(per * (goal + leadUnits));
    const target = Math.ceil(per * (goal + leadUnits + reviewUnits));
    const moq = Math.max(0, num(p.moq));
    const auto = String(p.autoShip || '').trim();
    const raw = !auto && position < reorderAt ? Math.max(target - position, moq) : 0;
    const order = raw > 0 ? Math.ceil(raw / pack) * pack : 0;
    const cost = p.unitCost == null || p.unitCost === '' ? null : num(p.unitCost) * order;
    const usePerMonth = per * monthly;
    return {
      ...p, kit: true, builds, need, short: Math.max(0, need - onHand), position, reorderAt, target,
      order, packs: order / pack, pack, moq, atMoq: order > 0 && moq > 0 && target - position < moq, cost,
      coversMonths: usePerMonth > 0 ? round1((position + order) / usePerMonth) : null,
      status: auto ? 'auto' : order > 0 ? 'order' : onHand < need ? 'low' : 'ok',
    };
  });
}

export function summary(parts, fc) {
  const rows = plan(parts, fc);
  const kit = rows.filter((r) => r.kit);
  const b = buildable(parts);
  return {
    rows,
    buildable: b.units,
    limiting: b.limiting,
    shortFor30: kit.filter((r) => r.short > 0).length,
    toOrder: kit.filter((r) => r.order > 0),
    kitCount: kit.length,
  };
}

// ----- actions (queued changes) -----
// kinds: adjust {no, change, reason} · count {no, value, reason} · receive {lines:[{no, qty}], ref}
//        build {units, ref} · ordered {lines:[{no, qty}], ref} · onorder {no, value, po, reason} · edit {no, fields} · add {part}

export const ADJUST_REASONS = ['Failed part', 'Found extra', 'Recount correction', 'Used for repair or spare', 'Other'];

export function applyInv(parts, a) {
  const list = parts.map((p) => ({ ...p }));
  const find = (no) => list.find((p) => keyOf(p.no) === keyOf(no));
  const txns = [];
  const change = (p, delta, extra) => {
    p.onHand = num(p.onHand) + delta;
    txns.push({ no: p.no, kind: a.kind, change: delta, after: p.onHand, by: a.by, at: a.at, ...extra });
  };
  switch (a.kind) {
    case 'adjust': {
      const p = find(a.no);
      if (p && num(a.change)) change(p, num(a.change), { reason: a.reason || '' });
      break;
    }
    case 'count': {
      const p = find(a.no);
      if (p) {
        const d = num(a.value) - num(p.onHand);
        change(p, d, { reason: 'Counted ' + num(a.value) + (a.reason ? ': ' + a.reason : '') });
      }
      break;
    }
    case 'receive':
      for (const l of a.lines || []) {
        const p = find(l.no);
        if (!p || !num(l.qty)) continue;
        p.onOrder = Math.max(0, num(p.onOrder) - num(l.qty));
        if (!p.onOrder) p.openPo = '';
        change(p, num(l.qty), { reason: 'Received', ref: a.ref || '' });
      }
      break;
    case 'build':
      for (const p of kitParts(list)) change(p, -num(p.perUnit) * num(a.units), { reason: 'Built ' + num(a.units) + ' RAS-4', units: num(a.units), ref: a.ref || '' });
      break;
    case 'ordered':
      for (const l of a.lines || []) {
        const p = find(l.no);
        if (!p || !num(l.qty)) continue;
        p.onOrder = num(p.onOrder) + num(l.qty);
        txns.push({ no: p.no, kind: 'ordered', change: 0, after: p.onHand, onOrder: p.onOrder, reason: 'Ordered ' + num(l.qty), ref: a.ref || '', by: a.by, at: a.at });
      }
      break;
    case 'onorder': {
      // Sets what is really on order (and its PO), e.g. after purchasing cross-checks open orders.
      const p = find(a.no);
      if (p) {
        p.onOrder = Math.max(0, num(a.value));
        p.openPo = String(a.po ?? p.openPo ?? '').trim();
        txns.push({ no: p.no, kind: 'onorder', change: 0, after: p.onHand, onOrder: p.onOrder, reason: 'On order set to ' + p.onOrder + (a.reason ? ': ' + a.reason : ''), ref: p.openPo, by: a.by, at: a.at });
      }
      break;
    }
    case 'edit': {
      const p = find(a.no);
      if (p) Object.assign(p, a.fields || {});
      break;
    }
    case 'add':
      if (a.part && !find(a.part.no)) list.push({ onHand: 0, onOrder: 0, packSize: 1, inKit: true, ...a.part });
      break;
    default:
  }
  return { parts: list, txns };
}

export function currentParts(parts, queue) {
  let p = parts;
  for (const a of queue) p = applyInv(p, a).parts;
  return p;
}

// ----- reorder email -----

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const qtyText = (r) => (r.pack > 1 ? r.packs + ' pack' + (r.packs === 1 ? '' : 's') + ' of ' + r.pack + ' (' + r.order + ')' : String(r.order));

export function reorderEmail(lines, fc, { by = '', goal = INVENTORY.goal } = {}) {
  const bySupplier = new Map();
  for (const r of lines) {
    const s = r.supplier || 'Supplier not set';
    if (!bySupplier.has(s)) bySupplier.set(s, []);
    bySupplier.get(s).push(r);
  }
  const th = 'text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid #ccc;font-size:12px;color:#555';
  const td = 'padding:4px 10px 4px 0;vertical-align:top;font-size:13px';
  let total = 0;
  let priced = true;
  const sections = [...bySupplier.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([s, rs]) => {
    const rowsHtml = rs.map((r) => {
      if (r.cost == null) priced = false; else total += r.cost;
      return '<tr><td style="' + td + '"><b>' + esc(r.no) + '</b></td><td style="' + td + '">' + esc(r.desc) + '</td><td style="' + td + '">' + esc(r.supplierNo || '') + '</td>'
        + '<td style="' + td + ';white-space:nowrap"><b>' + esc(qtyText(r)) + '</b></td>'
        + '<td style="' + td + ';text-align:right">' + (r.cost == null ? '' : money(r.cost)) + '</td>'
        + '<td style="' + td + ';color:#555">' + (r.orderNote ? '<b>' + esc(r.orderNote) + '</b>; ' : '') + (r.moq ? 'Minimum order ' + r.moq.toLocaleString('en-US') + '; ' : '') + r.onHand + ' on hand' + (r.onOrder ? ', ' + r.onOrder + ' on order' + (r.openPo ? ' (PO ' + esc(r.openPo) + ')' : '') : '') + '; ' + r.perUnit + ' per unit; ' + r.leadDays + '-day lead</td></tr>';
    }).join('');
    return '<p style="margin:16px 0 4px"><b>' + esc(s) + '</b></p><table style="border-collapse:collapse"><tr><th style="' + th + '">Part</th><th style="' + th + '">Description</th><th style="' + th + '">Supplier no.</th><th style="' + th + '">Order</th><th style="' + th + '">Est. cost</th><th style="' + th + '">Why</th></tr>' + rowsHtml + '</table>';
  }).join('');
  const body = '<p>Hi Marie,</p>'
    + '<p>Please order the RAS-4 parts below. Quantities keep ' + goal + ' complete units in stock, plus the expected demand while each order is on its way'
    + (fc ? ' (forecast about ' + fc.monthly + ' RAS-4 a month, from ' + fc.window + ' months of packing slips' + (fc.growth ? ' plus ' + Math.round(fc.growth * 100) + '% for Revvity\'s outlook' : '') + ')' : '') + '.</p>'
    + sections
    + (total > 0 ? '<p style="margin-top:14px"><b>Estimated total: ' + money(total) + '</b>' + (priced ? '' : ' (some parts have no unit cost yet)') + '</p>' : '')
    + '<p style="color:#777;font-size:12px">Sent from the Service Sheet app' + (by ? ' by ' + esc(by) : '') + '. When the parts arrive, enter them under Received so the counts stay right.</p>';
  return {
    subject: 'RAS-4 parts reorder: ' + lines.length + ' part' + (lines.length === 1 ? '' : 's') + ' from ' + bySupplier.size + ' supplier' + (bySupplier.size === 1 ? '' : 's'),
    body: { contentType: 'HTML', content: body },
    toRecipients: INVENTORY.reorderTo.map((x) => ({ emailAddress: { address: x } })),
    ccRecipients: INVENTORY.reorderCc.map((x) => ({ emailAddress: { address: x } })),
  };
}

// ----- SharePoint -----

const PART_COLUMNS = [
  ['Description', 'text'], ['Supplier', 'text'], ['SupplierPartNo', 'text'], ['OnHand', 'number'], ['OnOrder', 'number'],
  ['PerUnit', 'number'], ['PackSize', 'number'], ['LeadDays', 'number'], ['UnitCost', 'currency'], ['InKit', 'boolean'], ['MOQ', 'number'],
  ['OpenPO', 'text'], ['AutoShip', 'text'], ['OrderNote', 'text'],
];
const TXN_COLUMNS = [
  ['Kind', 'text'], ['Change', 'number'], ['OnHandAfter', 'number'], ['Units', 'number'], ['Reason', 'text'], ['Reference', 'text'], ['ChangedBy', 'text'],
];
const colDef = ([name, type]) => ({ name, [type]: type === 'currency' ? { locale: 'en-us' } : {} });

export async function resolveInventory(graph) {
  const lists = await graph.get(site() + '/lists?$select=id,displayName&$top=200');
  const byName = (n) => lists.value.find((l) => l.displayName.toLowerCase() === n.toLowerCase())?.id;
  const partsListId = byName(SHAREPOINT.invPartsList);
  const txnsListId = byName(SHAREPOINT.invTxnList);
  if (!partsListId || !txnsListId) return { missing: true, partsListId, txnsListId };
  return {
    partsListId, txnsListId,
    partCols: await loadColumns(graph, site() + '/lists/' + partsListId),
    txnCols: await loadColumns(graph, site() + '/lists/' + txnsListId),
  };
}

// Creates whichever of the two lists is missing. Needs write access to the site.
export async function createInventoryLists(graph) {
  const existing = await resolveInventory(graph);
  if (!existing.partsListId) {
    await graph.post(site() + '/lists', { displayName: SHAREPOINT.invPartsList, columns: PART_COLUMNS.map(colDef), list: { template: 'genericList' } });
  }
  if (!existing.txnsListId) {
    await graph.post(site() + '/lists', { displayName: SHAREPOINT.invTxnList, columns: TXN_COLUMNS.map(colDef), list: { template: 'genericList' } });
  }
  return resolveInventory(graph);
}

const read = (f, cols, name) => {
  if (f[name] !== undefined) return f[name];
  const k = Object.keys(mapFields({ [name]: 'x' }, cols).fields)[0];
  return k ? f[k] : undefined;
};

export function partFromItem(item, cols = []) {
  const f = item.fields || {};
  const r = (n) => read(f, cols, n);
  const cost = r('UnitCost');
  return {
    id: item.id,
    no: String(f.Title || '').trim(),
    desc: r('Description') || '',
    supplier: r('Supplier') || '',
    supplierNo: r('SupplierPartNo') || '',
    onHand: num(r('OnHand')),
    onOrder: num(r('OnOrder')),
    perUnit: num(r('PerUnit')),
    packSize: num(r('PackSize'), 1) || 1,
    moq: num(r('MOQ')),
    leadDays: num(r('LeadDays'), INVENTORY.defaultLeadDays),
    unitCost: cost === undefined || cost === null || cost === '' ? null : num(cost),
    inKit: r('InKit') === true || r('InKit') === 'true' || r('InKit') === 'Yes',
    openPo: r('OpenPO') || '',
    autoShip: r('AutoShip') || '',
    orderNote: r('OrderNote') || '',
  };
}

const partFields = (p) => ({
  Title: p.no, Description: p.desc, Supplier: p.supplier || '', SupplierPartNo: p.supplierNo || '',
  OnHand: num(p.onHand), OnOrder: num(p.onOrder), PerUnit: num(p.perUnit), PackSize: num(p.packSize, 1) || 1,
  LeadDays: num(p.leadDays, INVENTORY.defaultLeadDays), UnitCost: p.unitCost == null ? undefined : num(p.unitCost), InKit: !!p.inKit, MOQ: num(p.moq),
  OpenPO: p.openPo || '', AutoShip: p.autoShip || '', OrderNote: p.orderNote || '',
});

export async function fetchParts(graph, inv) {
  const out = [];
  let next = site() + '/lists/' + inv.partsListId + '/items?$expand=fields&$top=500';
  while (next) {
    const res = await graph.get(next.replace(/^https:\/\/graph\.microsoft\.com\/v1\.0/, ''));
    for (const it of res.value || []) out.push(partFromItem(it, inv.partCols));
    next = res['@odata.nextLink'] || null;
  }
  return out.filter((p) => p.no).sort((a, b) => a.no.localeCompare(b.no, undefined, { numeric: true }));
}

export async function fetchHistory(graph, inv, top = 60) {
  const items = [];
  let next = site() + '/lists/' + inv.txnsListId + '/items?$expand=fields&$top=500';
  while (next) {
    const res = await graph.get(next.replace(/^https:\/\/graph\.microsoft\.com\/v1\.0/, ''));
    items.push(...(res.value || []));
    next = res['@odata.nextLink'] || null;
  }
  items.sort((a, b) => String(b.createdDateTime).localeCompare(String(a.createdDateTime)) || Number(b.id) - Number(a.id));
  return items.slice(0, top).map((it) => {
    const f = it.fields || {};
    const r = (n) => read(f, inv.txnCols, n);
    return { at: it.createdDateTime, no: f.Title, kind: r('Kind'), change: num(r('Change')), after: num(r('OnHandAfter')), reason: r('Reason') || '', ref: r('Reference') || '', by: r('ChangedBy') || '' };
  });
}

async function savePart(graph, inv, p) {
  const fields = mapFields(partFields(p), inv.partCols).fields;
  for (const [k, v] of Object.entries(fields)) if (v === undefined) delete fields[k];
  if (p.id) {
    await graph.patch(site() + '/lists/' + inv.partsListId + '/items/' + p.id + '/fields', fields);
    return p.id;
  }
  const item = await graph.post(site() + '/lists/' + inv.partsListId + '/items', { fields });
  return item.id;
}

async function saveTxn(graph, inv, t) {
  const fields = mapFields({
    Title: t.no, Kind: t.kind, Change: t.change, OnHandAfter: t.after, Units: t.units || undefined,
    Reason: t.reason || undefined, Reference: t.ref || undefined, ChangedBy: t.by || undefined,
  }, inv.txnCols).fields;
  for (const [k, v] of Object.entries(fields)) if (v === undefined) delete fields[k];
  await graph.post(site() + '/lists/' + inv.txnsListId + '/items', { fields });
}

// Uploads one queued action against fresh SharePoint counts (so two devices never overwrite each
// other's changes). Progress is kept on the action, so a retry never writes twice.
export async function uploadInvAction(graph, inv, action, save) {
  const a = structuredClone(action);
  a.progress = a.progress || {};
  const fresh = await fetchParts(graph, inv);
  const { parts: after, txns } = applyInv(fresh, a);
  if (!a.progress.parts) {
    for (const p of after) {
      const before = fresh.find((x) => keyOf(x.no) === keyOf(p.no));
      if (!before || JSON.stringify(before) !== JSON.stringify(p)) await savePart(graph, inv, p);
    }
    a.progress.parts = true;
    await save(a);
  }
  a.progress.txns = a.progress.txns || 0;
  for (let i = a.progress.txns; i < txns.length; i++) {
    await saveTxn(graph, inv, txns[i]);
    a.progress.txns = i + 1;
    await save(a);
  }
  return a;
}

// First run: load the starting counts from the spreadsheet into the empty parts list.
export async function seedParts(graph, inv, seed, onRow) {
  const have = new Set((await fetchParts(graph, inv)).map((p) => keyOf(p.no)));
  let n = 0;
  for (const p of seed) {
    if (have.has(keyOf(p.no))) continue;
    await savePart(graph, inv, { ...p, id: undefined });
    n++;
    onRow?.(n);
  }
  return n;
}

// Corrections to the starting parts list, confirmed from supplier packing slips (Dec 2026).
// Applied once to parts already in SharePoint, and only where a field still holds its old value,
// so anything changed by hand in the app is left alone.
export const CATALOG_VERSION = 6;
export const CATALOG_FIXES = [
  { no: '150090', from: { supplierNo: 'X44-404' }, to: { supplierNo: 'SPO-4004' } },
  { no: 'CROSS-HB', from: { supplier: 'Clippard', supplierNo: '' }, to: { supplier: 'Keystone Components', supplierNo: 'X44-404' } },
  { no: 'CINCH-NUT', from: { supplierNo: '', packSize: 1 }, to: { supplierNo: '96278A007', packSize: 100 } },
  { no: '942105', from: { supplierNo: '' }, to: { supplierNo: '805019' } },
  { no: '590172', from: { supplier: '', supplierNo: '' }, to: { supplier: 'SASH Foam Works', supplierNo: '590170' } },
  { no: '590174', from: { supplier: '', supplierNo: '' }, to: { supplier: 'SASH Foam Works', supplierNo: '590171' } },
  { no: '172105', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172106', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '91771A192', from: { packSize: 1 }, to: { packSize: 100 } },
  { no: '94639A567', from: { packSize: 1 }, to: { packSize: 100 } },
  { no: '98019A355', from: { supplierNo: '98019a355', packSize: 1 }, to: { supplierNo: '98019A355', packSize: 50 } },
  { no: '91292A816', from: { packSize: 1 }, to: { packSize: 10 } },
  // Minimum order quantities from supplier emails (Jun 2024 to Aug 2026).
  { no: "101010", from: {moq: 0}, to: {moq: 1000} },
  { no: "130200", from: {moq: 0}, to: {moq: 600} },
  { no: "150080", from: {moq: 0}, to: {moq: 1000} },
  { no: "150110", from: {moq: 0}, to: {moq: 1000} },
  { no: "150160", from: {moq: 0}, to: {moq: 500} },
  { no: "150170", from: {moq: 0}, to: {moq: 1000} },
  { no: "401013", from: {moq: 0}, to: {moq: 100} },
  { no: "401040", from: {moq: 0}, to: {moq: 500} },
  { no: "411080", from: {moq: 0}, to: {moq: 300} },
  { no: "701735", from: {moq: 0}, to: {moq: 200} },
  { no: "732016", from: {moq: 0}, to: {moq: 100} },
  { no: "732018", from: {moq: 0}, to: {moq: 100} },
  { no: "801215", from: {moq: 0}, to: {moq: 40} },
  { no: "971002", from: {moq: 0}, to: {moq: 100} },
  // Pack sizes confirmed Dec 2026: tubing in 500 ft packs, VaporGuard filters in packs of 40.
  { no: '931402', from: { packSize: 1 }, to: { packSize: 40 } },
  { no: '172102', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172114', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172120', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172121', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172122', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172123', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172124', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172125', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '172126', from: { packSize: 1 }, to: { packSize: 500 } },
  { no: '931503', from: { packSize: 1 }, to: { packSize: 250 } },
  // From purchasing, Dec 28 2026: Fibox ships to Acrylic Art for drilling; XL-R canisters ship
  // automatically every month; the black silicone tubing is field-repair stock, not part of the kit.
  { no: '801215', from: { orderNote: '' }, to: { orderNote: 'Ship to Acrylic Art for drilling' } },
  { no: '931402', from: { autoShip: '' }, to: { autoShip: '40 a month from Lorren' } },
  { no: '172114', from: { inKit: true }, to: { inKit: false } },
  // The cinching nut goes by its McMaster number, like the other McMaster parts. Count confirmed 300.
  { no: 'CINCH-NUT', from: { desc: 'Cinching nut' }, to: { desc: '18-8 Stainless Steel Locknut with External Tooth Lock Washer, 6-32 Thread Size' }, count: { from: 200, to: 300 }, rename: '96278A007' },
];

const FIELD_DEFAULT = { packSize: 1, moq: 0 };
const same = (k, a, b) => (typeof b === 'number' ? num(a, FIELD_DEFAULT[k] ?? 0) === b : String(a ?? '').trim() === String(b ?? ''));

// Edit actions for the fixes that still apply to these parts.
export function catalogFixActions(parts, fixes = CATALOG_FIXES) {
  const out = [];
  for (const f of fixes) {
    const p = parts.find((x) => keyOf(x.no) === keyOf(f.no));
    if (!p) continue;
    const fields = {};
    for (const [k, v] of Object.entries(f.to)) if (same(k, p[k], f.from[k]) && !same(k, p[k], v)) fields[k] = v;
    if (f.count && num(p.onHand) === f.count.from) out.push({ kind: 'count', no: p.no, value: f.count.to, reason: 'Count confirmed by Justin' });
    if (f.rename && !parts.some((x) => keyOf(x.no) === keyOf(f.rename))) fields.no = f.rename;
    if (Object.keys(fields).length) out.push({ kind: 'edit', no: p.no, fields, reason: 'Supplier details from packing slips' });
  }
  return out;
}
