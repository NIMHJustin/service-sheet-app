import { useEffect, useRef, useState, useCallback } from 'preact/hooks';
import { TECHNICIANS } from './data/lists.js';
import { SITE_FIELDS } from './data/forms.js';
import { DEFAULT_FEES, DASHBOARD_USERS, INVENTORY } from './config.js';
import * as store from './lib/store.js';
import * as auth from './lib/auth.js';
import { makeGraph } from './lib/graph.js';
import { uploadRecord, sendBillingJob, reopenForEdit, billingChanged } from './lib/upload.js';
import { openJobs, facilityKey } from './lib/billing.js';
import { Jobs } from './screens/Jobs.jsx';
import { certificateBlob } from './lib/pdf.js';
import { loadLogo } from './lib/logo.js';
import { nextTrackingNumber, todayIso, certificateFileName } from './lib/calc.js';
import { Home } from './screens/Home.jsx';
import { Form } from './screens/Form.jsx';
import { Outbox } from './screens/Outbox.jsx';
import { Fleet } from './screens/Fleet.jsx';
import { lazy, Suspense } from 'preact/compat';
import { existingTrackingNumbers } from './lib/upload.js';

const Dashboard = lazy(() => import('./screens/Dashboard.jsx').then((m) => ({ default: m.Dashboard })));
const Inventory = lazy(() => import('./screens/Inventory.jsx').then((m) => ({ default: m.Inventory })));
const Import = lazy(() => import('./screens/Import.jsx').then((m) => ({ default: m.Import })));
import { currentUnits, resolveFleet, uploadAction, fetchUnits, fleetAlerts } from './lib/fleet.js';

const KEEP_UPLOADED_DAYS = 30;

export async function makePdfBlob(rec) {
  if (rec.importedPdfId) {
    const original = await store.getFile(rec.importedPdfId);
    if (original) return original;
  }
  const logo = await loadLogo();
  return certificateBlob(rec, logo);
}

export async function openPdf(rec) {
  const blob = await makePdfBlob(rec);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = certificateFileName(rec);
  a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function useOnline() {
  const [on, setOn] = useState(navigator.onLine);
  useEffect(() => {
    const up = () => setOn(true);
    const down = () => setOn(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);
  return on;
}

export function App() {
  const [screen, setScreen] = useState('home');
  const [records, setRecords] = useState([]);
  const [draft, setDraft] = useState(null);
  const [tech, setTechState] = useState(store.setting('tech', TECHNICIANS[1]));
  const [lock, setLockState] = useState(store.setting('siteLock', null));
  const [lastSite, setLastSite] = useState(store.setting('lastSite', null));
  const [account, setAccount] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [signInNeeded, setSignInNeeded] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadNote, setUploadNote] = useState('');
  const [update, setUpdate] = useState(null);
  const [fleet, setFleetState] = useState({ units: [], syncedAt: null, missing: false });
  const [fleetQueue, setFleetQueueState] = useState([]);
  const [jobs, setJobsState] = useState([]);
  const online = useOnline();
  const saveTimer = useRef(null);
  const busy = useRef(false);

  const refresh = useCallback(async () => setRecords(await store.allRecords()), []);

  useEffect(() => {
    (async () => {
      await store.requestPersistence();
      const all = await store.allRecords();
      // Billing started with this version: records already on the tablet were billed the old way.
      if (!store.setting('billingStart', null)) {
        for (const r of all) if (r.status !== 'draft' && !r.billing) { r.billing = { legacy: true }; await store.saveRecord(r); }
        store.setSetting('billingStart', new Date().toISOString());
      }
      // Back from "Turn on email": send what failed for lack of permission.
      if (store.setting('mailRetry', false)) {
        store.setSetting('mailRetry', false);
        const jl = await store.getJobs();
        await store.setJobs(jl.map((j) => (j.status === 'failed' ? { ...j, status: 'queued', error: null } : j)));
        for (const r of all) {
          if (r.progress?.email === 'failed') {
            const { email, ...progress } = r.progress;
            r.progress = progress;
            r.notes = (r.notes || []).filter((n) => !n.includes('ready to ship'));
            r.status = 'pending';
            await store.saveRecord(r);
          }
        }
      }
      const jobList = await store.getJobs();
      setJobsState(jobList);
      // Tidy up: uploaded records are kept on the tablet for 30 days, then removed,
      // but never while they still belong to a job that has not been billed.
      const unsentJobs = new Set(jobList.filter((j) => j.status !== 'sent').map((j) => j.id));
      const cutoff = Date.now() - KEEP_UPLOADED_DAYS * 864e5;
      for (const r of all) {
        const billed = r.billing && (r.billing.legacy || !unsentJobs.has(r.billing.jobId));
        if (r.status === 'uploaded' && billed && r.uploadedAt && Date.parse(r.uploadedAt) < cutoff) await store.deleteRecord(r.id);
      }
      // Sent jobs are kept 60 days so "additional billing" can be recognized.
      const keepJobs = jobList.filter((j) => j.status !== 'sent' || Date.now() - Date.parse(j.sentAt) < 60 * 864e5);
      if (keepJobs.length !== jobList.length) { await store.setJobs(keepJobs); setJobsState(keepJobs); }
      await refresh();
      setFleetState(await store.getFleet());
      setFleetQueueState(await store.getFleetQueue());
      loadLogo();
      try {
        await auth.init();
        setAccount(auth.account());
      } finally {
        setAuthReady(true);
      }
    })();
    import('virtual:pwa-register').then(({ registerSW }) => {
      const updateSW = registerSW({
        onNeedRefresh: () => setUpdate(() => () => updateSW(true)),
        // The app often stays open on the tablet for days, so look for a new version
        // every 30 minutes and whenever it comes back to the screen.
        onRegisteredSW: (_url, reg) => {
          if (!reg) return;
          const check = () => { if (navigator.onLine) reg.update().catch(() => {}); };
          setInterval(check, 30 * 60 * 1000);
          document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
        },
      });
    }).catch(() => {});
  }, []);

  const setTech = (t) => { setTechState(t); store.setSetting('tech', t); };
  const setLock = (l) => { setLockState(l); store.setSetting('siteLock', l); };

  // ----- drafts -----
  const persistDraft = (rec) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { store.saveRecord(rec).then(refresh); }, 300);
  };
  const changeDraft = (fn) => {
    setDraft((cur) => {
      const next = typeof fn === 'function' ? fn(cur) : fn;
      persistDraft(next);
      return next;
    });
  };

  const start = (mode, keepSite, siteValues) => {
    const values = {};
    const src = siteValues || lock?.values || (keepSite ? lastSite : null);
    if (src) for (const k of SITE_FIELDS) if (src[k]) values[k] = src[k];
    const rec = {
      id: store.newId(), mode, status: 'draft', tech, date: todayIso(), createdAt: new Date().toISOString(),
      values, readings: {}, toggles: {}, comments: '', parts: [], fee: DEFAULT_FEES[mode], files: [],
      noteDraft: {}, noteSent: {}, sec: lock || keepSite || siteValues ? 1 : 0, serviceType: 'Efficacy test', location: 'Field',
    };
    setDraft(rec);
    store.saveRecord(rec).then(refresh);
    setScreen('form');
  };

  const resume = (rec) => { setDraft(rec); setScreen('form'); };

  // Reopen a submitted record. Uploaded ones are corrected in SharePoint on the next upload.
  const editRecord = async (rec) => {
    const r = reopenForEdit(rec);
    await store.saveRecord(r);
    await refresh();
    resume(r);
  };

  const discard = async (rec) => {
    // Discarding an edit puts the record back exactly as it was submitted.
    if (rec.edit?.original) {
      if (!confirm('Cancel this edit? The record goes back to how it was submitted.')) return;
      await store.saveRecord(rec.edit.original);
      if (draft?.id === rec.id) setDraft(null);
      refresh();
      return;
    }
    if (!confirm('Discard this draft? It cannot be recovered.')) return;
    await store.deleteRecord(rec.id);
    if (draft?.id === rec.id) setDraft(null);
    refresh();
  };

  const submit = async () => {
    clearTimeout(saveTimer.current);
    const all = await store.allRecords();
    const used = all.map((r) => r.tn).filter(Boolean);
    const rec = { ...draft, tech: draft.tech || tech, status: 'pending', submittedAt: new Date().toISOString() };
    // An edited record keeps its tracking number, so SharePoint's copy is corrected in place.
    if (!(rec.edit && rec.tn)) rec.tn = nextTrackingNumber(rec.tech, rec.date, used);
    delete rec.sec;
    await store.saveRecord(rec);
    const site = {};
    for (const k of SITE_FIELDS) if (rec.values[k]) site[k] = rec.values[k];
    setLastSite({ ...site, mode: rec.mode });
    store.setSetting('lastSite', { ...site, mode: rec.mode });
    setDraft(null);
    await refresh();
    setScreen('outbox');
  };

  const mailBlocked = jobs.some((j) => j.status === 'failed' && /allowed to send email|Mail\.Send/.test(j.error || ''))
    || records.some((r) => r.progress?.email === 'failed');
  const turnOnEmail = async () => {
    store.setSetting('mailRetry', true);
    try { await auth.allowMail(); } catch (e) { store.setSetting('mailRetry', false); setUploadNote(e?.message || String(e)); }
  };

  // ----- billing -----
  const saveJobs = async (list) => { await store.setJobs(list); setJobsState(list); };

  // Continue an open job: lock its site and start the next unit there.
  const continueJob = (j) => {
    const site = {};
    for (const k of SITE_FIELDS) if (j.lastRecord.values?.[k]) site[k] = j.lastRecord.values[k];
    setLock({ values: site });
    start(j.lastRecord.mode || 'vap', false, site);
  };

  const finishJob = async (j) => {
    const list = await store.getJobs();
    const recent = list.some((x) => x.key === j.key && Date.now() - Date.parse(x.finishedAt) < 30 * 864e5);
    const job = {
      id: store.newId(), key: j.key, facility: j.facility, tech: j.lastRecord.tech || tech,
      recordIds: j.records.map((r) => r.id), finishedAt: new Date().toISOString(), status: 'queued', additional: recent,
    };
    for (const r of j.records) await store.saveRecord({ ...r, billing: { jobId: job.id } });
    await saveJobs([...list, job]);
    if (lock && facilityKey(lock.values?.facility) === j.key) setLock(null);
    await refresh();
    if (online && account && !signInNeeded) uploadAll();
  };

  const retryJob = async (j) => {
    await saveJobs((await store.getJobs()).map((x) => (x.id === j.id ? { ...x, status: 'queued', error: null } : x)));
    uploadAll();
  };

  // ----- fleet -----
  const queueFleet = async (a) => {
    const q = [...(await store.getFleetQueue()), { ...a, id: store.newId(), tech, queuedAt: new Date().toISOString() }];
    await store.setFleetQueue(q);
    setFleetQueueState(q);
  };
  const dropFleetAction = async (a) => {
    if (!confirm('Cancel this change? It has not been uploaded.')) return;
    const q = (await store.getFleetQueue()).filter((x) => x.id !== a.id);
    await store.setFleetQueue(q);
    setFleetQueueState(q);
  };

  // Uploads queued fleet changes in order, then downloads the current fleet list.
  const syncFleet = async (graph) => {
    const fl = await resolveFleet(graph);
    if (!fl) {
      const f = { ...(await store.getFleet()), missing: true };
      await store.setFleet(f);
      setFleetState(f);
      return;
    }
    let q = await store.getFleetQueue();
    while (q.length) {
      const a = q[0];
      setUploadNote('Fleet: ' + a.kind + ' ' + (a.sn || a.data?.sn || ''));
      try {
        const saveProgress = async (x) => {
          q = [x, ...q.slice(1)];
          await store.setFleetQueue(q);
        };
        await uploadAction(graph, fl, { ...a, error: null }, saveProgress);
        q = q.slice(1);
        await store.setFleetQueue(q);
        setFleetQueueState(q);
      } catch (e) {
        if (e?.name === 'SignInNeeded' || e?.name === 'Offline') throw e;
        q = [{ ...q[0], error: e?.message || String(e) }, ...q.slice(1)];
        await store.setFleetQueue(q);
        setFleetQueueState(q);
        break;
      }
    }
    const f = { units: await fetchUnits(graph, fl), syncedAt: new Date().toISOString(), missing: false };
    await store.setFleet(f);
    setFleetState(f);
  };

  // ----- upload -----
  const uploadAll = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setUploading(true);
    setUploadNote('');
    const graph = makeGraph(auth.token);
    const cache = { get: () => store.setting('targets', null), set: (v) => store.setSetting('targets', v) };
    try {
      const pending = (await store.allRecords()).filter((r) => r.status === 'pending' || r.status === 'uploading')
        .sort((a, b) => (a.submittedAt || '').localeCompare(b.submittedAt || ''));
      for (const r of pending) {
        const out = await uploadRecord({ ...r, status: 'uploading' }, {
          graph, cache, mailGraph: makeGraph(auth.mailToken),
          getFile: store.getFile,
          save: store.saveRecord,
          makePdf: makePdfBlob,
          onStep: (rec, text) => { setUploadNote(rec.tn + ': ' + text); refresh(); },
        });
        // A correction after billing went out: tell billing what changed.
        if (out?.status === 'uploaded' && out.edit) {
          const change = billingChanged(out);
          const jl = await store.getJobs();
          const job = jl.find((j) => j.id === out.billing?.jobId);
          if (change && job?.status === 'sent') {
            await saveJobs([...jl, {
              id: store.newId(), key: job.key, facility: job.facility, tech: out.tech, recordIds: [out.id], kind: 'correction',
              before: change.before, finishedAt: new Date().toISOString(), status: 'queued',
            }]);
          }
          await store.saveRecord({ ...out, edit: null });
        }
      }
      // Billing emails for finished jobs whose records have all uploaded.
      let list = await store.getJobs();
      const byId = new Map((await store.allRecords()).map((r) => [r.id, r]));
      for (const j of list.filter((x) => x.status === 'queued')) {
        const recs = j.recordIds.map((id) => byId.get(id)).filter(Boolean);
        if (!recs.length || recs.some((r) => r.status !== 'uploaded')) continue;
        setUploadNote('Emailing billing for ' + j.facility);
        const done = await sendBillingJob(j, recs, { graph, cache, mailGraph: makeGraph(auth.mailToken) });
        list = list.map((x) => (x.id === j.id ? done : x));
        await saveJobs(list);
      }
      await syncFleet(graph);
      setUploadNote('');
      setSignInNeeded(false);
    } catch (e) {
      if (e?.name === 'SignInNeeded') setSignInNeeded(true);
      else if (e?.name === 'Offline') setUploadNote('Lost connection. Records are safe on this tablet; upload will continue when you are back online.');
      else setUploadNote(e?.message || String(e));
    } finally {
      busy.current = false;
      setUploading(false);
      refresh();
    }
  }, [refresh]);

  const pendingCount = records.filter((r) => r.status === 'pending' || r.status === 'uploading').length;

  const fleetWaiting = fleetQueue.filter((a) => !a.error).length;
  const jobsReady = jobs.filter((j) => j.status === 'queued' && j.recordIds.every((id) => records.find((r) => r.id === id)?.status === 'uploaded')).length;
  const open = openJobs(records);

  // Upload automatically when online, signed in and something is waiting.
  useEffect(() => {
    if (online && account && (pendingCount || fleetWaiting || jobsReady) && !busy.current && !signInNeeded) uploadAll();
  }, [online, account, pendingCount, fleetWaiting, jobsReady, signInNeeded, uploadAll]);

  // Refresh the fleet list once per app start when online.
  const fleetFetched = useRef(false);
  useEffect(() => {
    if (online && account && !fleetFetched.current && !signInNeeded) {
      fleetFetched.current = true;
      uploadAll();
    }
  }, [online, account, signInNeeded, uploadAll]);

  const canDash = !!account && DASHBOARD_USERS.includes(String(account.username || '').toLowerCase());
  const canInv = !!account && INVENTORY.users.includes(String(account.username || '').toLowerCase());
  const units = currentUnits(fleet.units, fleetQueue);
  const alerts = fleetAlerts(units);
  const facilities = [...new Set(records.map((r) => r.values?.facility).filter(Boolean))].sort();
  const retryFleet = async () => {
    const q = (await store.getFleetQueue()).map((a) => ({ ...a, error: null }));
    await store.setFleetQueue(q);
    setFleetQueueState(q);
    uploadAll();
  };

  const retry = async (rec) => {
    await store.saveRecord({ ...rec, status: 'pending', error: null });
    setSignInNeeded(false);
    await refresh();
    uploadAll();
  };

  const remove = async (rec) => {
    const msg = rec.status === 'uploaded'
      ? 'Remove this uploaded record from the tablet? It stays in SharePoint.'
      : 'Delete this record? It has NOT been uploaded and cannot be recovered.';
    if (!confirm(msg)) return;
    await store.deleteRecord(rec.id);
    refresh();
  };

  const signIn = () => (signInNeeded && account ? auth.renewSignIn() : auth.signIn());

  return (
    <div class="app">
      <header class="top">
        <button type="button" class="brand" onClick={() => setScreen('home')}><img src="/brand.png" alt="VetEquip" width="155" height="40" /><span>Service Sheet</span></button>
        <div class="grow" />
        <div class="tech">
          <label for="tech">Technician</label>
          <select id="tech" value={tech} onChange={(e) => setTech(e.currentTarget.value)}>
            {TECHNICIANS.map((t) => <option value={t} key={t}>{t}</option>)}
          </select>
        </div>
        <span class={'chip ' + (online ? 'on' : 'off')}>{online ? 'Online' : 'Offline'}</span>
        {canDash && <button type="button" class="btn" onClick={() => setScreen('dashboard')}>Dashboard</button>}
        {canInv && <button type="button" class="btn" onClick={() => setScreen('inventory')}>Inventory</button>}
        <button type="button" class="btn" onClick={() => setScreen('fleet')}>Fleet{alerts.overdueLoans.length + alerts.testsDue.length ? ' · ' + (alerts.overdueLoans.length + alerts.testsDue.length) + ' due' : ''}</button>
        <button type="button" class="btn" onClick={() => setScreen('outbox')}>Outbox · {pendingCount + fleetWaiting} waiting</button>
      </header>
      {authReady && !account && (
        <div class="banner warn" role="status">
          <span class="grow">You're not signed in. Records save on this tablet but won't upload until you sign in with your VetEquip Microsoft account.</span>
          <button type="button" class="btn small primary" disabled={!online} onClick={signIn}>{online ? 'Sign in with Microsoft' : 'Sign in when online'}</button>
        </div>
      )}
      {authReady && account && signInNeeded && (
        <div class="banner warn" role="status">
          <span class="grow">Your Microsoft sign-in has expired. Your records are safe on this tablet.</span>
          <button type="button" class="btn small primary" disabled={!online} onClick={signIn}>Sign in again</button>
        </div>
      )}
      {update && (
        <div class="banner info" role="status">
          <span class="grow">A new version of the app is ready. Your work is saved.</span>
          <button type="button" class="btn small" onClick={update}>Update now</button>
        </div>
      )}
      {screen === 'home' && (
        <Home
          start={start} resume={resume} discard={discard} drafts={records.filter((r) => r.status === 'draft')}
          lock={lock} setLock={setLock} lastSite={lastSite} records={records} goOutbox={() => setScreen('outbox')}
          fleetAlerts={units.length ? alerts : null} goFleet={() => setScreen('fleet')} goImport={() => setScreen('import')}
          jobs={<Jobs open={open} sentJobs={jobs} onContinue={continueJob} onFinish={finishJob} onRetry={retryJob} online={online} mailBlocked={mailBlocked} turnOnEmail={turnOnEmail} />}
        />
      )}
      {screen === 'form' && draft && (
        <Form
          rec={draft} change={changeDraft} tech={tech} lock={lock} setLock={setLock}
          records={records} close={() => { setScreen('home'); }} submit={submit} preview={(tn) => openPdf({ ...draft, tn })}
          fleetUnits={units}
        />
      )}
      {screen === 'outbox' && (
        <Outbox
          records={records.filter((r) => r.status !== 'draft')} online={online} account={account} authReady={authReady}
          signInNeeded={signInNeeded} uploading={uploading} note={uploadNote} upload={uploadAll} signIn={signIn}
          signOut={auth.signOut} retry={retry} remove={remove} view={openPdf} edit={editRecord} newRecord={() => setScreen('home')}
          fleetWaiting={fleetWaiting}
          jobs={<Jobs open={open} sentJobs={jobs} onFinish={finishJob} onRetry={retryJob} online={online} mailBlocked={mailBlocked} turnOnEmail={turnOnEmail} />}
        />
      )}
      {screen === 'dashboard' && canDash && (
        <Suspense fallback={<main class="page"><p class="muted">Loading...</p></main>}>
          <Dashboard
            units={units} online={online} goFleet={() => setScreen('fleet')} signIn={signIn} onSignInNeeded={() => setSignInNeeded(true)}
            load={async () => (await import('./lib/dashboard.js')).loadDashboardData(makeGraph(auth.token), { get: () => store.setting('targets', null), set: (v) => store.setSetting('targets', v) })}
          />
        </Suspense>
      )}
      {screen === 'inventory' && canInv && (
        <Suspense fallback={<main class="page"><p class="muted">Loading...</p></main>}>
          <Inventory
            graph={makeGraph(auth.token)} mailGraph={makeGraph(auth.mailToken)} online={online} account={account}
            signIn={signIn} onSignInNeeded={() => setSignInNeeded(true)}
          />
        </Suspense>
      )}
      {screen === 'import' && (
        <Suspense fallback={<main class="page"><p class="muted">Loading...</p></main>}>
          <Import
            records={records} online={online} account={account} signIn={signIn} onSignInNeeded={() => setSignInNeeded(true)}
            checkSharePoint={() => existingTrackingNumbers(makeGraph(auth.token), { get: () => store.setting('targets', null), set: (v) => store.setSetting('targets', v) })}
            findBackfill={async () => (await import('./lib/backfill.js')).findBackfill(makeGraph(auth.token), { get: () => store.setting('targets', null), set: (v) => store.setSetting('targets', v) })}
            applyBackfill={async (c, done, onRow) => (await import('./lib/backfill.js')).applyBackfill(makeGraph(auth.token), { get: () => store.setting('targets', null), set: (v) => store.setSetting('targets', v) }, c, done, onRow)}
            done={async (n) => { await refresh(); setUploadNote(n + ' imported report' + (n === 1 ? '' : 's') + ' added.'); setScreen('outbox'); }}
          />
        </Suspense>
      )}
      {screen === 'fleet' && (
        <Fleet
          units={units} queue={fleetQueue} syncedAt={fleet.syncedAt} missing={fleet.missing} online={online} account={account}
          syncing={uploading} sync={uploadAll} queueAction={queueFleet} retryQueue={retryFleet} dropAction={dropFleetAction}
          facilities={facilities}
        />
      )}
    </div>
  );
}
