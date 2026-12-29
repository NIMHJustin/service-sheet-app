import { useEffect, useMemo, useState } from 'preact/hooks';
import seed from '../data/ras4Seed.json';
import history from '../data/ras4Shipments.json';
import { INVENTORY } from '../config.js';
import { money } from '../lib/calc.js';
import {
  forecast, summary, applyInv, currentParts, reorderEmail, keyOf, ADJUST_REASONS,
  resolveInventory, createInventoryLists, fetchParts, fetchHistory, uploadInvAction, seedParts,
  CATALOG_VERSION, catalogFixActions,
} from '../lib/inventory.js';
import * as store from '../lib/store.js';
import { ColumnChart, Tile } from './Charts.jsx';

const FILTERS = [['attention', 'Needs attention'], ['order', 'Reorder now'], ['all', 'All parts']];
const STATUS = { order: ['Reorder', 'bad'], low: ['Under 30', 'warn-text'], ok: ['OK', 'muted'], 'not in kit': ['Not in kit', 'muted'], auto: ['Ships automatically', 'muted'] };
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

// RAS-4 parts: counts, adjustments, builds, receipts and reorder requests.
export function Inventory({ graph, mailGraph, online, account, signIn, onSignInNeeded }) {
  const [inv, setInv] = useState({ parts: [], history: [], syncedAt: null });
  const [queue, setQueue] = useState([]);
  const [state, setState] = useState('loading'); // loading | missing | ready
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [filter, setFilter] = useState('attention');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null); // part no being adjusted
  const [panel, setPanel] = useState(null); // 'build' | 'receive' | 'reorder'
  const [growth, setGrowth] = useState(() => store.setting('invGrowth', INVENTORY.growth));
  const by = account?.name || account?.username || '';

  const fc = useMemo(() => forecast(history.months, { growth }), [growth]);
  const parts = currentParts(inv.parts, queue);
  const sum = summary(parts, fc);

  const fail = (e) => {
    if (e?.name === 'SignInNeeded') { onSignInNeeded?.(); setMsg('Your Microsoft sign-in has expired. Sign in again to sync the inventory.'); }
    else if (e?.name === 'Offline') setMsg('No connection. Changes are saved on this device and upload when you are back online.');
    else setMsg(e?.message || String(e));
  };

  // Upload waiting changes, then download fresh counts.
  const sync = async () => {
    if (!online || !account) return;
    setBusy('Syncing');
    setMsg('');
    try {
      const target = await resolveInventory(graph);
      if (target.missing) { setState('missing'); return; }
      let qq = await store.getInvQueue();
      while (qq.length) {
        const save = async (x) => { qq = [x, ...qq.slice(1)]; await store.setInvQueue(qq); };
        try {
          await uploadInvAction(graph, target, { ...qq[0], error: null }, save);
          qq = qq.slice(1);
          await store.setInvQueue(qq);
          setQueue(qq);
        } catch (e) {
          if (e?.name === 'SignInNeeded' || e?.name === 'Offline') throw e;
          qq = [{ ...qq[0], error: e?.message || String(e) }, ...qq.slice(1)];
          await store.setInvQueue(qq);
          setQueue(qq);
          setMsg('A change could not be saved to SharePoint: ' + (e?.message || e));
          break;
        }
      }
      const fresh = { parts: await fetchParts(graph, target), history: await fetchHistory(graph, target), syncedAt: new Date().toISOString() };
      await store.setInv(fresh);
      setInv(fresh);
      setState(fresh.parts.length ? 'ready' : 'missing');
      // One-time supplier-number and pack-size corrections for parts loaded before they were fixed.
      if (fresh.parts.length && store.setting('invCatalog', 0) < CATALOG_VERSION) {
        const fixes = catalogFixActions(fresh.parts);
        store.setSetting('invCatalog', CATALOG_VERSION);
        if (fixes.length) {
          const now = new Date().toISOString();
          const add = fixes.map((a) => ({ id: store.newId(), at: now, by, ...a }));
          const q2 = [...(await store.getInvQueue()), ...add];
          await store.setInvQueue(q2);
          setQueue(q2);
          setTimeout(sync, 0);
        }
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy('');
    }
  };

  useEffect(() => {
    (async () => {
      const [saved, qq] = await Promise.all([store.getInv(), store.getInvQueue()]);
      setInv(saved);
      setQueue(qq);
      setState(saved.parts.length ? 'ready' : 'loading');
      if (online) sync(); else if (!saved.parts.length) setState('missing');
    })();
  }, []);

  const act = async (a) => {
    const action = { id: store.newId(), at: new Date().toISOString(), by, ...a };
    const qq = [...(await store.getInvQueue()), action];
    await store.setInvQueue(qq);
    setQueue(qq);
    if (online) setTimeout(sync, 0);
  };

  const setup = async () => {
    setBusy('Creating the SharePoint lists');
    setMsg('');
    try {
      const target = await createInventoryLists(graph);
      if (target.missing) throw new Error('The lists could not be created. Create them by hand (see the setup steps) and try again.');
      setBusy('Loading starting counts');
      await seedParts(graph, target, seed, (n) => setBusy('Loading starting counts: ' + n + ' of ' + seed.length));
      setBusy('');
      await sync();
    } catch (e) {
      if (e?.status === 403 || /accessDenied|403/i.test(e?.message || '')) setMsg('SharePoint would not let the app create the lists (it needs Manage rights on the site). Create the two lists by hand, then tap the button again to load the parts.');
      else fail(e);
      setBusy('');
    }
  };

  const head = (
    <div class="row">
      <h1 class="grow">RAS-4 inventory</h1>
      <span class="muted" style="font-size:14px">
        {queue.length ? plural(queue.length, 'change') + ' waiting to upload · ' : ''}
        {inv.syncedAt ? 'Synced ' + new Date(inv.syncedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''}
      </span>
      <button type="button" class="btn" disabled={!!busy || !online} onClick={sync}>{busy || 'Refresh'}</button>
    </div>
  );
  const banner = msg && (
    <div class="banner warn" style="border-radius:12px">
      <span>{msg}</span>
      {/sign-in has expired/.test(msg) && signIn && <button type="button" class="btn small" onClick={signIn}>Sign in again</button>}
    </div>
  );

  if (state !== 'ready') {
    return (
      <main class="page">
        {head}
        {banner}
        {state === 'loading' && <p class="muted">Loading the parts list...</p>}
        {state === 'missing' && (
          <section class="card">
            <h2>Set up the inventory</h2>
            <p style="margin:0">This creates two lists on the Service Records SharePoint site, <b>RAS4 Parts</b> and <b>RAS4 Transactions</b>, and loads the {seed.length} parts from your Inventory Management spreadsheet with their counts as of December 23, 2026.</p>
            <div class="row"><button type="button" class="btn primary" disabled={!!busy || !online} onClick={setup}>{busy || 'Create lists and load parts'}</button></div>
          </section>
        )}
      </main>
    );
  }

  const term = q.trim().toLowerCase();
  const rows = sum.rows.filter((r) => {
    if (term) return (r.no + ' ' + r.desc + ' ' + (r.supplier || '')).toLowerCase().includes(term);
    if (filter === 'order') return r.status === 'order';
    if (filter === 'attention') return r.status === 'order' || r.status === 'low';
    return true;
  }).sort((a, b) => (a.kit === b.kit ? (a.builds ?? 1e9) - (b.builds ?? 1e9) || a.no.localeCompare(b.no, undefined, { numeric: true }) : a.kit ? -1 : 1));

  const years = Object.keys(fc.byYear).sort();
  const lim = sum.limiting.slice(0, 3).map((p) => p.no).join(', ') + (sum.limiting.length > 3 ? ' +' + (sum.limiting.length - 3) : '');

  return (
    <main class="page dash">
      {head}
      {banner}
      {queue.some((a) => a.error) && <div class="banner warn" style="border-radius:12px">A change is stuck: {queue.find((a) => a.error).error} <button type="button" class="btn small" disabled={!online} onClick={sync}>Try again</button></div>}

      <div class="tiles">
        <Tile label="Can build now" value={sum.buildable} tone={sum.buildable < INVENTORY.goal ? 'bad' : ''} note={sum.buildable < INVENTORY.goal ? 'Limited by ' + lim : 'Goal is ' + INVENTORY.goal} />
        <Tile label={'Parts short for ' + INVENTORY.goal} value={sum.shortFor30} note={'of ' + sum.kitCount + ' parts in the kit'} />
        <Tile label="Reorder now" value={sum.toOrder.length} tone={sum.toOrder.length ? 'bad' : ''} note="parts below their reorder point" />
        <Tile label="Forecast" value={fc.monthly} note={'RAS-4 a month (' + fc.base + ' from slips +' + Math.round(growth * 100) + '%)'} />
      </div>

      <div class="row" style="gap:10px">
        <button type="button" class="btn" aria-pressed={panel === 'build'} onClick={() => setPanel(panel === 'build' ? null : 'build')}>Built units</button>
        <button type="button" class="btn" aria-pressed={panel === 'receive'} onClick={() => setPanel(panel === 'receive' ? null : 'receive')}>Received parts</button>
        <button type="button" class={'btn' + (sum.toOrder.length ? ' primary' : '')} aria-pressed={panel === 'reorder'} onClick={() => setPanel(panel === 'reorder' ? null : 'reorder')}>Reorder request ({sum.toOrder.length})</button>
      </div>

      {panel === 'build' && <BuildPanel parts={parts} sum={sum} onDone={(units, ref) => { act({ kind: 'build', units, ref }); setPanel(null); }} />}
      {panel === 'receive' && <ReceivePanel rows={sum.rows} onDone={(lines, ref) => { act({ kind: 'receive', lines, ref }); setPanel(null); }} />}
      {panel === 'reorder' && <ReorderPanel lines={sum.toOrder} fc={fc} by={by} mailGraph={mailGraph} online={online} onSent={(lines, ref) => { act({ kind: 'ordered', lines, ref }); setPanel(null); }} />}

      <section class="card">
        <div class="row" style="gap:10px">
          <h2 class="grow" style="margin:0">Parts</h2>
          <input class="input sm" style="width:220px" type="search" placeholder="Search number or name" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
          <div class="seg">{FILTERS.map(([k, l]) => <button type="button" key={k} aria-pressed={filter === k && !term} onClick={() => { setFilter(k); setQ(''); }}>{l}</button>)}</div>
        </div>
        <div style="overflow-x:auto">
          <table class="imp inv">
            <thead><tr><th>Part</th><th class="num">On hand</th><th class="num">On order</th><th class="num">Per unit</th><th class="num">Builds</th><th class="num">Short for {INVENTORY.goal}</th><th class="num">Lead</th><th>Status</th><th /></tr></thead>
            <tbody>
              {rows.map((r) => [
                <tr key={r.no} class={open === r.no ? 'open' : ''}>
                  <td><b>{r.no}</b><div class="muted" style="font-size:13px">{r.desc}{r.supplier ? ' · ' + r.supplier : ''}</div></td>
                  <td class="num"><b>{r.onHand}</b></td>
                  <td class="num">{r.onOrder || ''}</td>
                  <td class="num">{r.perUnit || ''}</td>
                  <td class="num">{r.kit ? r.builds : ''}</td>
                  <td class="num">{r.kit && r.short ? r.short : ''}</td>
                  <td class="num">{r.leadDays}d</td>
                  <td class={STATUS[r.status][1]} style="white-space:nowrap">{STATUS[r.status][0]}{r.order ? ': order ' + r.order : ''}</td>
                  <td><button type="button" class="btn small" onClick={() => setOpen(open === r.no ? null : r.no)}>{open === r.no ? 'Close' : 'Adjust'}</button></td>
                </tr>,
                open === r.no && <tr key={r.no + '-edit'}><td colSpan={9}><PartEditor part={r} onAct={(a) => { act(a); if (a.kind !== 'edit') setOpen(null); }} /></td></tr>,
              ])}
              {!rows.length && <tr><td colSpan={9} class="muted">Nothing here. {filter !== 'all' ? 'Every part is above its reorder point.' : ''}</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <ColumnChart
        title="RAS-4 shipped" sub={'Units per year from ' + history.shipments.length + ' packing slips · the forecast uses the last ' + fc.window + ' months'}
        buckets={years} labels={(y) => y} series={[{ name: 'Units', values: fc.byYear }]} height={200}
      />
      <section class="card">
        <h2>Forecast</h2>
        <p style="margin:0">The packing slips average <b>{fc.base}</b> RAS-4 a month over the last {fc.window} months. On top of that the plan adds Revvity's outlook (in its Q3 2026 results, Life Sciences grew 9% organically and the company expects about 5% organic growth for the year). Reorder points keep {INVENTORY.goal} complete units on hand when an order placed today arrives; each order also covers one more month.</p>
        <div class="row">
          <label for="growth">Adjustment for Revvity's outlook</label>
          <select id="growth" class="sm" value={String(growth)} onChange={(e) => { const g = Number(e.currentTarget.value); setGrowth(g); store.setSetting('invGrowth', g); }}>
            {[-0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2].map((g) => <option key={g} value={String(g)}>{(g > 0 ? '+' : '') + Math.round(g * 100)}%</option>)}
          </select>
          <span class="muted">= {fc.monthly} a month, about {Math.round(fc.monthly * 12)} a year</span>
        </div>
      </section>

      <section class="card">
        <h2>Recent changes</h2>
        {!inv.history.length && <p class="muted" style="margin:0">No changes yet.</p>}
        {inv.history.length > 0 && (
          <table class="imp">
            <thead><tr><th>When</th><th>Part</th><th>What</th><th class="num">Change</th><th class="num">After</th><th>By</th></tr></thead>
            <tbody>
              {inv.history.slice(0, 40).map((h, i) => (
                <tr key={i}>
                  <td style="white-space:nowrap">{new Date(h.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}</td>
                  <td>{h.no}</td>
                  <td>{h.reason || h.kind}{h.ref ? ' · ' + h.ref : ''}</td>
                  <td class="num">{h.change > 0 ? '+' + h.change : h.change || ''}</td>
                  <td class="num">{h.after}</td>
                  <td class="muted">{h.by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}

function PartEditor({ part, onAct }) {
  const [mode, setMode] = useState('adjust');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState(ADJUST_REASONS[0]);
  const [note, setNote] = useState('');
  const [f, setF] = useState({ perUnit: part.perUnit, packSize: part.packSize, moq: part.moq || '', leadDays: part.leadDays, unitCost: part.unitCost ?? '', supplier: part.supplier || '', supplierNo: part.supplierNo || '', desc: part.desc, inKit: !!part.inKit, autoShip: part.autoShip || '', orderNote: part.orderNote || '' });
  const [oo, setOo] = useState({ value: String(part.onOrder || 0), po: part.openPo || '' });
  const n = Number(amount);
  const set = (k) => (e) => setF({ ...f, [k]: e.currentTarget.type === 'checkbox' ? e.currentTarget.checked : e.currentTarget.value });
  return (
    <div class="finish" style="margin:0">
      <div class="seg">
        {[['adjust', 'Add or remove'], ['count', 'Set the count'], ['onorder', 'On order'], ['edit', 'Part details']].map(([k, l]) => <button type="button" key={k} aria-pressed={mode === k} onClick={() => setMode(k)}>{l}</button>)}
      </div>
      {mode === 'adjust' && (
        <div class="row" style="gap:10px">
          <button type="button" class="btn small" onClick={() => setAmount(String((Number(amount) || 0) - 1))}>−</button>
          <input class="input sm" style="width:100px" type="number" inputMode="numeric" placeholder="e.g. -2" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} />
          <button type="button" class="btn small" onClick={() => setAmount(String((Number(amount) || 0) + 1))}>+</button>
          <select class="sm" value={reason} onChange={(e) => setReason(e.currentTarget.value)}>{ADJUST_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
          <input class="input sm grow" style="min-width:160px" placeholder="Note (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
          <button type="button" class="btn small primary" disabled={!n} onClick={() => onAct({ kind: 'adjust', no: part.no, change: n, reason: reason + (note ? ': ' + note : '') })}>
            {n ? (n > 0 ? 'Add ' + n : 'Remove ' + -n) + ' (' + part.onHand + ' → ' + (part.onHand + n) + ')' : 'Save'}
          </button>
        </div>
      )}
      {mode === 'count' && (
        <div class="row" style="gap:10px">
          <span>Counted on the shelf:</span>
          <input class="input sm" style="width:120px" type="number" inputMode="numeric" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} />
          <input class="input sm grow" style="min-width:160px" placeholder="Note (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
          <button type="button" class="btn small primary" disabled={amount === '' || n < 0} onClick={() => onAct({ kind: 'count', no: part.no, value: n, reason: note })}>
            {amount === '' ? 'Save' : 'Set to ' + n + ' (' + (n - part.onHand >= 0 ? '+' : '') + (n - part.onHand) + ')'}
          </button>
        </div>
      )}
      {mode === 'onorder' && (
        <div class="row" style="gap:10px">
          <span>On order:</span>
          <input class="input sm" style="width:110px" type="number" inputMode="numeric" aria-label="Quantity on order" value={oo.value} onInput={(e) => setOo({ ...oo, value: e.currentTarget.value })} />
          <input class="input sm" style="width:160px" placeholder="PO # (optional)" aria-label="PO number" value={oo.po} onInput={(e) => setOo({ ...oo, po: e.currentTarget.value })} />
          <input class="input sm grow" style="min-width:160px" placeholder="Note (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
          <button type="button" class="btn small primary" disabled={oo.value === '' || Number(oo.value) < 0} onClick={() => onAct({ kind: 'onorder', no: part.no, value: Number(oo.value), po: oo.po, reason: note })}>
            Save ({part.onOrder || 0} → {Number(oo.value) || 0})
          </button>
        </div>
      )}
      {mode === 'edit' && (
        <>
          <div class="grid2">
            <label>Description<input class="input sm" value={f.desc} onInput={set('desc')} /></label>
            <label>Supplier<input class="input sm" value={f.supplier} onInput={set('supplier')} /></label>
            <label>Supplier part no.<input class="input sm" value={f.supplierNo} onInput={set('supplierNo')} /></label>
            <label>Per RAS-4<input class="input sm" type="number" inputMode="decimal" value={f.perUnit} onInput={set('perUnit')} /></label>
            <label>Amount per package<input class="input sm" type="number" inputMode="decimal" value={f.packSize} onInput={set('packSize')} /></label>
            <label>Minimum order (MOQ)<input class="input sm" type="number" inputMode="decimal" value={f.moq} onInput={set('moq')} /></label>
            <label>Lead time (days)<input class="input sm" type="number" inputMode="decimal" value={f.leadDays} onInput={set('leadDays')} /></label>
            <label>Unit cost ($)<input class="input sm" type="number" inputMode="decimal" step="0.01" value={f.unitCost} onInput={set('unitCost')} /></label>
            <label>Ships automatically<input class="input sm" placeholder="e.g. 40 a month from Lorren" value={f.autoShip} onInput={set('autoShip')} /></label>
            <label>Note for purchasing<input class="input sm" placeholder="e.g. Ship to Acrylic Art for drilling" value={f.orderNote} onInput={set('orderNote')} /></label>
            <label class="row" style="gap:8px"><input type="checkbox" checked={f.inKit} onChange={set('inKit')} /> Part of the RAS-4 kit</label>
          </div>
          <div class="row" style="justify-content:flex-end">
            <button type="button" class="btn small primary" onClick={() => onAct({ kind: 'edit', no: part.no, fields: {
              desc: f.desc, supplier: f.supplier, supplierNo: f.supplierNo, perUnit: Number(f.perUnit) || 0, packSize: Math.max(1, Number(f.packSize) || 1), moq: Math.max(0, Number(f.moq) || 0),
              leadDays: Number(f.leadDays) || INVENTORY.defaultLeadDays, unitCost: f.unitCost === '' ? null : Number(f.unitCost), inKit: !!f.inKit,
              autoShip: f.autoShip.trim(), orderNote: f.orderNote.trim(),
            } })}>Save details</button>
          </div>
        </>
      )}
    </div>
  );
}

function BuildPanel({ parts, sum, onDone }) {
  const [units, setUnits] = useState('5');
  const [ref, setRef] = useState('');
  const n = Math.max(0, Math.floor(Number(units) || 0));
  const after = n ? applyInv(parts, { kind: 'build', units: n }).parts : parts;
  const negative = after.filter((p) => p.inKit && p.onHand < 0);
  return (
    <section class="card">
      <h2>Built units</h2>
      <p class="muted" style="margin:0">Takes every kit part out of stock for the units you built: {sum.kitCount} parts per unit.</p>
      <div class="row" style="gap:10px">
        <label for="bu">RAS-4 built</label>
        <input id="bu" class="input sm" style="width:100px" type="number" inputMode="numeric" value={units} onInput={(e) => setUnits(e.currentTarget.value)} />
        <input class="input sm grow" style="min-width:180px" placeholder="Reference, e.g. serial numbers or PO (optional)" value={ref} onInput={(e) => setRef(e.currentTarget.value)} />
        <button type="button" class="btn primary" disabled={!n} onClick={() => onDone(n, ref)}>Take parts for {plural(n, 'unit')}</button>
      </div>
      {negative.length > 0 && (
        <div class="banner warn" style="border-radius:10px">
          The counts say you did not have enough of {plural(negative.length, 'part')} for {plural(n, 'unit')}: {negative.slice(0, 8).map((p) => p.no + ' (' + p.onHand + ')').join(', ')}{negative.length > 8 ? '...' : ''}. If you did build them, those counts were off; recount them after saving.
        </div>
      )}
    </section>
  );
}

function ReceivePanel({ rows, onDone }) {
  const pending = rows.filter((r) => r.onOrder > 0);
  const auto = rows.filter((r) => String(r.autoShip || '').trim() && !(r.onOrder > 0));
  const [lines, setLines] = useState(() => [...pending.map((r) => ({ no: r.no, qty: String(r.onOrder) })), ...auto.map((r) => ({ no: r.no, qty: '' }))]);
  const [add, setAdd] = useState('');
  const [ref, setRef] = useState('');
  const byNo = new Map(rows.map((r) => [keyOf(r.no), r]));
  const valid = lines.filter((l) => byNo.has(keyOf(l.no)) && Number(l.qty) > 0);
  return (
    <section class="card">
      <h2>Received parts</h2>
      <p class="muted" style="margin:0">{pending.length ? 'Parts on order are listed; change the amounts to what arrived, or clear any that did not come.' : 'Nothing is on order. Add the parts that arrived.'} Enter pieces, not packages.</p>
      <table class="imp">
        <tbody>
          {lines.map((l, i) => {
            const r = byNo.get(keyOf(l.no));
            return (
              <tr key={i}>
                <td><b>{l.no}</b> <span class="muted">{r ? r.desc : 'Not on the parts list'}{r?.openPo ? ' · PO ' + r.openPo : ''}{r?.autoShip ? ' · ships automatically' : ''}</span></td>
                <td style="width:130px"><input class="input sm" type="number" inputMode="numeric" value={l.qty} onInput={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.currentTarget.value } : x)))} /></td>
                <td style="width:60px"><button type="button" class="btn link" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div class="row" style="gap:10px">
        <input class="input sm" style="width:200px" list="inv-parts" placeholder="Add a part number" value={add} onInput={(e) => setAdd(e.currentTarget.value)} />
        <datalist id="inv-parts">{rows.map((r) => <option key={r.no} value={r.no}>{r.desc}</option>)}</datalist>
        <button type="button" class="btn small" disabled={!byNo.has(keyOf(add))} onClick={() => { setLines([...lines, { no: byNo.get(keyOf(add)).no, qty: '' }]); setAdd(''); }}>Add</button>
        <input class="input sm grow" style="min-width:180px" placeholder="Packing slip or PO (optional)" value={ref} onInput={(e) => setRef(e.currentTarget.value)} />
        <button type="button" class="btn primary" disabled={!valid.length} onClick={() => onDone(valid.map((l) => ({ no: l.no, qty: Number(l.qty) })), ref)}>Add {plural(valid.length, 'part')} to stock</button>
      </div>
    </section>
  );
}

function ReorderPanel({ lines, fc, by, mailGraph, online, onSent }) {
  const [rows, setRows] = useState(() => lines.map((r) => ({ ...r, include: true, qtyText: String(r.order) })));
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const chosen = rows.filter((r) => r.include && Number(r.qtyText) > 0).map((r) => {
    const order = Math.ceil(Number(r.qtyText) / r.pack) * r.pack;
    return { ...r, order, packs: order / r.pack, cost: r.unitCost == null ? null : r.unitCost * order };
  });
  const mail = reorderEmail(chosen, fc, { by });
  const send = async () => {
    setSending(true);
    setErr('');
    try {
      await mailGraph.post('/me/sendMail', { message: mail, saveToSentItems: true });
      onSent(chosen.map((r) => ({ no: r.no, qty: r.order })), 'Reorder request ' + new Date().toLocaleDateString());
    } catch (e) {
      setErr(e?.name === 'MailNotAllowed' ? 'The app is not yet allowed to send email (Mail.Send in Entra).' : e?.message || String(e));
    } finally {
      setSending(false);
    }
  };
  if (!lines.length) return <section class="card"><h2>Reorder request</h2><p class="muted" style="margin:0">Every part is above its reorder point.</p></section>;
  return (
    <section class="card">
      <h2>Reorder request</h2>
      <p class="muted" style="margin:0">Goes to {INVENTORY.reorderTo.join(', ')}, cc {INVENTORY.reorderCc.join(', ')}. Change any amount or untick parts you do not want. Amounts round up to whole packages and to each supplier's minimum order. After it is sent, these amounts show as on order until you enter them as received.</p>
      <table class="imp">
        <thead><tr><th /><th>Part</th><th>Supplier</th><th class="num">On hand</th><th class="num">Order</th><th>Packages</th><th class="num">Est. cost</th></tr></thead>
        <tbody>
          {rows.map((r, i) => {
            const c = chosen.find((x) => x.no === r.no);
            return (
              <tr key={r.no}>
                <td><input type="checkbox" checked={r.include} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, include: e.currentTarget.checked } : x)))} /></td>
                <td><b>{r.no}</b> <span class="muted">{r.desc}</span></td>
                <td>{r.supplier || <span class="warn-text">not set</span>}</td>
                <td class="num">{r.onHand}</td>
                <td class="num" style="width:110px"><input class="input sm" type="number" inputMode="numeric" value={r.qtyText} onInput={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, qtyText: e.currentTarget.value } : x)))} /></td>
                <td class="muted">
                  {c ? (r.pack > 1 ? c.packs + ' × ' + r.pack : 'pieces') : ''}
                  {r.moq > 0 && <div class={c && c.order < r.moq ? 'warn-text' : ''} style="font-size:12px">{c && c.order < r.moq ? 'Below the ' + r.moq.toLocaleString() + ' minimum' : 'Minimum ' + r.moq.toLocaleString() + (r.atMoq ? ' (raised to minimum)' : '')}</div>}
                </td>
                <td class="num">{c && c.cost != null ? money(c.cost) : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <details>
        <summary>Preview the email</summary>
        <div class="mail-preview"><p><b>Subject:</b> {mail.subject}</p><div dangerouslySetInnerHTML={{ __html: mail.body.content }} /></div>
      </details>
      {err && <div class="banner warn" style="border-radius:10px">{err}</div>}
      <div class="row" style="justify-content:flex-end">
        <button type="button" class="btn primary" disabled={!chosen.length || sending || !online} onClick={send}>{sending ? 'Sending...' : 'Send request for ' + plural(chosen.length, 'part')}</button>
      </div>
    </section>
  );
}
