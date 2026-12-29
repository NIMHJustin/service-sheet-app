// Development-only preview of the service form (not part of the app build).
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { Form } from '../src/screens/Form.jsx';
import '../src/styles.css';

const sec = Number(new URLSearchParams(location.search).get('sec') || 1);
function App() {
  const [rec, setRec] = useState({
    id: 'p', mode: 'full', status: 'draft', tech: 'Justin Haynes', date: '2026-12-29', values: { facility: 'Test facility', mMfr: 'EZ Anesthesia', o2Flush: 'See notes', sWorks: 'See notes' },
    readings: {}, toggles: { conc: true, co2: true }, comments: '', parts: [], fee: '225', files: [], noteDraft: {}, noteSent: {}, sec, serviceType: 'Preventative annual maintenance', location: 'Field', tn: 'JH-0001',
  });
  return <Form rec={rec} change={(fn) => setRec((r) => fn(r))} lock={null} setLock={() => {}} records={[]} close={() => {}} submit={() => {}} preview={() => {}} />;
}
render(<App />, document.getElementById('app'));
