// Development-only preview of the RAS-4 inventory with the starting counts (not part of the app build).
import { render } from 'preact';
import { Inventory } from '../src/screens/Inventory.jsx';
import seed from '../src/data/ras4Seed.json';
import * as store from '../src/lib/store.js';
import '../src/styles.css';

(async () => {
  await store.setInv({ parts: seed.map((p, i) => ({ ...p, id: String(i + 1) })), syncedAt: new Date().toISOString(), history: [
    { at: '2026-12-23T15:10:00Z', no: '130300', kind: 'count', change: 0, after: 0, reason: 'Counted 0', by: 'Justin Haynes' },
  ] });
  await store.setInvQueue([]);
  render(<Inventory graph={null} mailGraph={null} online={false} account={{ name: 'Justin Haynes', username: 'justin@vetequip.com' }} />, document.getElementById('app'));
})();
