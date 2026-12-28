import test from 'node:test';
import assert from 'node:assert/strict';
import seed from '../src/data/ras4Seed.json' with { type: 'json' };
import sh from '../src/data/ras4Shipments.json' with { type: 'json' };
import { forecast, plan, summary, buildable, applyInv, currentParts, reorderEmail } from '../src/lib/inventory.js';

const fc = forecast(sh.months, { today: new Date('2026-12-23'), growth: 0.05 });

test('shipment history and forecast', () => {
  assert.equal(sh.shipments.reduce((t, s) => t + s.qty, 0), 402);
  assert.deepEqual(fc.byYear, { 2023: 111, 2024: 120, 2025: 75, 2026: 96 });
  assert.ok(fc.base > 6 && fc.base < 9, String(fc.base));
  assert.equal(fc.monthly, Math.round(fc.base * 1.05 * 10) / 10);
});

test('seed reflects Justin\'s corrections', () => {
  const by = (n) => seed.find((p) => p.no === n);
  assert.equal(by('701208'), undefined, 'chassis is its five frame parts');
  for (const n of ['FRONT-PANEL', 'BACK-PANEL', 'L-BRACKET', 'HALF-MOON', 'HANDLE', '801215']) assert.ok(by(n)?.inKit, n);
  assert.deepEqual([by('CROSS-HB').perUnit, by('CROSS-HB').supplier], [1, 'Keystone Components']);
  assert.equal(by('150340').inKit, false);
  assert.equal(by('150040').supplier, 'Keystone Components');
  for (const n of ['172120', '172121', '172122', '172123', '172124', '172125', '172126']) assert.equal(by(n).perUnit, 6);
  assert.ok(!seed.some((p) => /PerkinElmer/.test(p.desc)));
});

test('buildable is set by the scarcest part; today nothing can be built', () => {
  const b = buildable(seed);
  assert.equal(b.units, 0);
  assert.ok(b.limiting.some((p) => p.no === '130300'));
  const stocked = seed.map((p) => (p.inKit ? { ...p, onHand: p.perUnit * 40 } : p));
  stocked.find((p) => p.no === 'HANDLE').onHand = 12;
  assert.equal(buildable(stocked).units, 12);
});

test('reorder plan: point covers 30 units plus lead time, order rounds up to packs', () => {
  const p = { no: 'X', desc: 'x', inKit: true, perUnit: 2, onHand: 70, onOrder: 0, packSize: 25, leadDays: 30.44, unitCost: 1.5 };
  const [r] = plan([p], { monthly: 10 }, { goal: 30, reviewDays: 30.44 });
  assert.equal(r.reorderAt, 80);   // 2 x (30 + 10)
  assert.equal(r.target, 100);     // + one month
  assert.equal(r.order, 50);       // 30 needed, two packs of 25
  assert.equal(r.packs, 2);
  assert.equal(r.cost, 75);
  const [ok] = plan([{ ...p, onOrder: 20 }], { monthly: 10 }, { goal: 30, reviewDays: 30.44 });
  assert.equal(ok.order, 0, 'what is on order counts');
  assert.equal(ok.status, 'ok');
});

test('long-lead parts order further ahead', () => {
  const s = summary(seed, fc);
  const fm = s.rows.find((r) => r.no === '411080');
  const lowLead = s.rows.find((r) => r.no === '150180');
  assert.ok(fm.order > 0 && fm.coversMonths > lowLead.coversMonths);
});

test('actions: adjust, count, build, ordered then received', () => {
  const parts = [
    { no: 'A', inKit: true, perUnit: 2, onHand: 10, onOrder: 0 },
    { no: 'B', inKit: true, perUnit: 1, onHand: 5, onOrder: 0 },
    { no: 'C', inKit: false, perUnit: 0, onHand: 3, onOrder: 0 },
  ];
  let r = applyInv(parts, { kind: 'adjust', no: 'a', change: -1, reason: 'Failed part' });
  assert.equal(r.parts[0].onHand, 9);
  assert.equal(r.txns[0].reason, 'Failed part');
  r = applyInv(r.parts, { kind: 'count', no: 'B', value: 7 });
  assert.deepEqual([r.parts[1].onHand, r.txns[0].change], [7, 2]);
  r = applyInv(r.parts, { kind: 'build', units: 3 });
  assert.deepEqual(r.parts.map((p) => p.onHand), [3, 4, 3], 'not-in-kit parts are untouched');
  assert.equal(r.txns.length, 2);
  r = applyInv(r.parts, { kind: 'ordered', lines: [{ no: 'A', qty: 20 }] });
  assert.equal(r.parts[0].onOrder, 20);
  r = applyInv(r.parts, { kind: 'receive', lines: [{ no: 'A', qty: 15 }] });
  assert.deepEqual([r.parts[0].onHand, r.parts[0].onOrder], [18, 5]);
  const q = [{ kind: 'adjust', no: 'C', change: 2 }, { kind: 'edit', no: 'C', fields: { packSize: 10 } }];
  const cur = currentParts(parts, q);
  assert.deepEqual([cur[2].onHand, cur[2].packSize], [5, 10]);
});

test('reorder email goes to Marie, cc Bob, grouped by supplier', () => {
  const lines = summary(seed, fc).toOrder.slice(0, 6);
  const m = reorderEmail(lines, fc, { by: 'Justin Haynes' });
  assert.deepEqual(m.toRecipients.map((r) => r.emailAddress.address), ['marie@vetequip.com']);
  assert.deepEqual(m.ccRecipients.map((r) => r.emailAddress.address), ['bob@vetequip.com']);
  assert.ok(m.subject.startsWith('RAS-4 parts reorder: 6 parts'));
  for (const l of lines) assert.ok(m.body.content.includes(l.no));
  assert.ok(m.body.content.includes('Hi Marie'));
});

import { createInventoryLists, seedParts, uploadInvAction, fetchParts, fetchHistory } from '../src/lib/inventory.js';
import { SHAREPOINT } from '../src/config.js';

function fakeSP() {
  const site = '/sites/' + SHAREPOINT.siteId;
  const lists = []; // {id, displayName, columns, items: []}
  let seq = 0;
  const L = (id) => lists.find((l) => l.id === id);
  const g = {
    lists,
    get: async (u) => {
      if (u.startsWith(site + '/lists?')) return { value: lists.map((l) => ({ id: l.id, displayName: l.displayName })) };
      let m = u.match(/\/lists\/(\w+)\/columns$/);
      if (m) return { value: [{ name: 'Title', text: {} }, ...L(m[1]).columns.map((c) => ({ ...c, displayName: c.name }))] };
      m = u.match(/\/lists\/(\w+)\/items\?/);
      if (m) return { value: L(m[1]).items.map((it) => ({ id: it.id, createdDateTime: it.at, fields: { ...it.fields } })) };
      throw new Error('GET ' + u);
    },
    post: async (u, body) => {
      if (u === site + '/lists') { const l = { id: 'L' + ++seq, displayName: body.displayName, columns: body.columns, items: [] }; lists.push(l); return { id: l.id }; }
      const m = u.match(/\/lists\/(\w+)\/items$/);
      if (m) { const it = { id: String(++seq), at: new Date(Date.now() + seq).toISOString(), fields: body.fields }; L(m[1]).items.push(it); return { id: it.id }; }
      throw new Error('POST ' + u);
    },
    patch: async (u, body) => {
      const m = u.match(/\/lists\/(\w+)\/items\/(\w+)\/fields$/);
      const it = L(m[1]).items.find((x) => x.id === m[2]);
      Object.assign(it.fields, body);
      return {};
    },
  };
  return g;
}

test('SharePoint: create lists, load starting counts, upload a build once', async () => {
  const g = fakeSP();
  const inv = await createInventoryLists(g);
  assert.ok(inv.partsListId && inv.txnsListId);
  assert.deepEqual(g.lists.map((l) => l.displayName), ['RAS4 Parts', 'RAS4 Transactions']);
  const n = await seedParts(g, inv, seed.slice(0, 5));
  assert.equal(n, 5);
  assert.equal(await seedParts(g, inv, seed.slice(0, 5)), 0, 'loading again adds nothing');
  const before = await fetchParts(g, inv);
  assert.equal(before.find((p) => p.no === '101010').onHand, 860);
  let saved = null;
  const a = { id: 'a1', kind: 'build', units: 2, by: 'Justin Haynes', at: '2026-12-23T15:00:00Z' };
  const done = await uploadInvAction(g, inv, a, async (x) => { saved = x; });
  assert.equal(done.progress.txns, 5);
  const after = await fetchParts(g, inv);
  assert.equal(after.find((p) => p.no === '101010').onHand, 860 - 4);
  const hist = await fetchHistory(g, inv);
  assert.equal(hist.length, 5);
  assert.equal(hist[0].by, 'Justin Haynes');
  // A retry of a finished action writes nothing more.
  await uploadInvAction(g, inv, { ...saved }, async () => {});
  assert.equal((await fetchHistory(g, inv)).length, 5);
});

test('catalog fixes only touch fields still at their old values', async () => {
  const { catalogFixActions } = await import('../src/lib/inventory.js');
  const parts = [
    { no: '150090', supplierNo: 'X44-404' },
    { no: 'CINCH-NUT', supplierNo: 'MY-OWN', packSize: 1 },
    { no: '172106', packSize: 250 },
    { no: '91292A816', packSize: 10 },
  ];
  const a = catalogFixActions(parts);
  assert.deepEqual(a.map((x) => [x.no, x.fields]), [
    ['150090', { supplierNo: 'SPO-4004' }],
    ['CINCH-NUT', { packSize: 100 }],
    ['CINCH-NUT', { no: '96278A007' }],
  ]);
});

test('reorder respects minimum order quantity and pack size', () => {
  const part = { no: 'X', inKit: true, perUnit: 1, onHand: 0, onOrder: 0, packSize: 1, leadDays: 28, moq: 1000 };
  const [r] = plan([part], { monthly: 8 });
  assert.equal(r.order, 1000);
  assert.equal(r.atMoq, true);
  const [r2] = plan([{ ...part, moq: 0, packSize: 100 }], { monthly: 8 });
  assert.equal(r2.order % 100, 0);
  assert.equal(r2.atMoq, false);
  const [r3] = plan([{ ...part, onHand: 500 }], { monthly: 8 });
  assert.equal(r3.order, 0); // above reorder point: MOQ never forces an order on its own
});

test('catalog fixes fill in MOQs that are not set yet', async () => {
  const { catalogFixActions } = await import('../src/lib/inventory.js');
  const a = catalogFixActions([{ no: '150080' }, { no: '150110', moq: 250 }]);
  assert.deepEqual(a.map((x) => [x.no, x.fields]), [['150080', { moq: 1000 }]]);
});

test('cinch nut is renamed to its McMaster number and recounted', async () => {
  const { catalogFixActions, applyInv } = await import('../src/lib/inventory.js');
  let parts = [{ no: 'CINCH-NUT', desc: 'Cinching nut', supplierNo: '96278A007', packSize: 100, onHand: 200, perUnit: 7, inKit: true }];
  for (const a of catalogFixActions(parts)) parts = applyInv(parts, a).parts;
  assert.equal(parts[0].no, '96278A007');
  assert.equal(parts[0].onHand, 300);
  assert.match(parts[0].desc, /Locknut with External Tooth/);
});

test('on order can be set with a PO, and receiving clears the PO when done', () => {
  let parts = [{ no: '911109', inKit: true, perUnit: 1, onHand: 11, onOrder: 41, packSize: 1, leadDays: 56 }];
  let r = applyInv(parts, { kind: 'onorder', no: '911109', value: 30, po: '18827' });
  assert.equal(r.parts[0].onOrder, 30);
  assert.equal(r.parts[0].openPo, '18827');
  assert.equal(r.txns[0].ref, '18827');
  r = applyInv(r.parts, { kind: 'receive', lines: [{ no: '911109', qty: 30 }] });
  assert.equal(r.parts[0].onOrder, 0);
  assert.equal(r.parts[0].openPo, '');
});

test('parts that ship automatically are never put on a reorder request', () => {
  const part = { no: '931402', inKit: true, perUnit: 2, onHand: 0, onOrder: 0, packSize: 40, leadDays: 7, autoShip: '40 a month' };
  const [r] = plan([part], { monthly: 8 });
  assert.equal(r.order, 0);
  assert.equal(r.status, 'auto');
  assert.equal(r.kit, true);
});

test('purchasing fixes from Dec 28 apply to loaded parts', async () => {
  const { catalogFixActions } = await import('../src/lib/inventory.js');
  const a = catalogFixActions([{ no: '801215', orderNote: '', moq: 40 }, { no: '931402', packSize: 40 }, { no: '172114', inKit: true, packSize: 500 }]);
  assert.deepEqual(a.map((x) => [x.no, x.fields]), [
    ['801215', { orderNote: 'Ship to Acrylic Art for drilling' }],
    ['931402', { autoShip: '40 a month from Lorren' }],
    ['172114', { inKit: false }],
  ]);
});
