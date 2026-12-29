import { HOUR } from './clock.ts';
import { App } from '@caspally/review-web/App';
import { setDevUser } from '@caspally/review-web/api';
import '@caspally/review-web/styles.css';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './demo.css';
import { connect } from './connect.ts';

const CONTRACTOR = 'contractor:C-2008';

/** The path worth showing: one week of work, from a lead's check to the contractor's payment. */
const STEPS = [
  { id: 'lead-dana', hash: '#payrun', who: 'Dana, project lead', what: 'Check Atlas and confirm its total.' },
  { id: 'lead-ravi', hash: '#payrun', who: 'Ravi, project lead', what: 'Confirm Cedar and Delta.' },
  { id: 'fin-sam', hash: '#payrun', who: 'Sam, finance', what: 'Decide each flagged payment, then approve.' },
  { id: CONTRACTOR, hash: '', who: 'Amara, contractor', what: 'See the payment, task by task.' },
];

function Demo({ skip }: { skip: (ms: number) => Promise<void> }) {
  const [user, setUser] = useState('');
  // The app reads who is signed in when it starts, so a new number starts it again.
  const [visit, setVisit] = useState(0);
  const [day, setDay] = useState('Wednesday');

  const signIn = (id: string, hash: string) => {
    setDevUser(id);
    history.replaceState(null, '', hash || location.pathname + location.search);
    setUser(id);
    setVisit((n) => n + 1);
  };
  const toPayday = async () => {
    setDay('Thursday');
    await skip(26 * HOUR);
    signIn(CONTRACTOR, '#history');
  };

  return (
    <>
      <aside className="demo" aria-label="About this demo">
        <div className="wrap">
          <p>
            <b>Caspally demo.</b> See how a week of contractor work gets checked and paid. The people and money are made up, and nothing leaves your browser.{' '}
            <a href="https://github.com/jamiecartin/caspally">Code on GitHub</a>
          </p>
          <ol>
            {STEPS.map((s) => (
              <li key={s.id} aria-current={user === s.id ? 'step' : undefined}>
                <button type="button" className="btn" onClick={() => signIn(s.id, s.hash)}>
                  {s.who}
                </button>
                <span>{s.what}</span>
              </li>
            ))}
            <li>
              <button type="button" className="btn" disabled={day === 'Thursday'} onClick={() => void toPayday()}>
                Skip to payday
              </button>
              <span>{day === 'Thursday' ? 'It’s Thursday, and approved payments have been sent.' : 'It’s Wednesday. Approved payments go out on Thursday.'}</span>
            </li>
          </ol>
        </div>
      </aside>
      <App key={visit} />
    </>
  );
}

async function show(): Promise<void> {
  const root = document.getElementById('root')!;
  try {
    const skip = await connect();
    setDevUser('');
    createRoot(root).render(<Demo skip={skip} />);
  } catch (e) {
    console.error(e);
    root.textContent = 'The demo could not start in this browser. A current version of Chrome, Edge, Firefox or Safari should work.';
  }
}
void show();
