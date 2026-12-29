import { useCallback, useEffect, useState } from 'react';
import { api, type Appeal, type Me } from './api.ts';
import { day, usd, when } from './format.ts';

export function Appeals({ me, say }: { me: Me; say: (msg: string) => void }) {
  const [view, setView] = useState<'open' | 'decided'>('open');
  const [list, setList] = useState<Appeal[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setList(await api.appeals(view));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [view]);
  useEffect(() => {
    setList(null);
    void load();
  }, [load]);

  return (
    <main className="wrap">
      <div className="intro">
        <h1>Appeals</h1>
        <p className="sub">
          Contractors can appeal a rejection within 14 days. {me.role === 'lead'
            ? 'Decide each appeal with a note the contractor will see. You cannot decide an appeal against your own decision.'
            : me.role === 'finance'
              ? 'Project leads decide appeals. You decide one only when the project’s only lead made the rejection; those show a decision form.'
              : 'Project leads decide appeals; this view is read-only.'}{' '}
          An open appeal keeps the task out of pay runs until it is decided.
        </p>
      </div>
      <nav className="tabs" aria-label="Appeal status">
        {(['open', 'decided'] as const).map((v) => (
          <button key={v} className="tab btn plain" aria-current={v === view ? 'page' : undefined} onClick={() => setView(v)}>
            {v === 'open' ? 'Open' : 'Decided'}
          </button>
        ))}
      </nav>
      {error && <p className="banner bad">{error}</p>}
      {!list ? <p className="empty">Loading…</p> : list.length === 0 ? <p className="empty">{view === 'open' ? 'No open appeals.' : 'No decided appeals yet.'}</p> : list.map((a) => <AppealCard key={a.id} a={a} say={say} reload={load} />)}
    </main>
  );
}

const OUTCOME: Record<Appeal['status'], { label: string; tone: string }> = {
  open: { label: 'Open', tone: 'warn' },
  overturned: { label: 'Overturned', tone: 'good' },
  upheld: { label: 'Upheld', tone: '' },
  withdrawn: { label: 'Withdrawn', tone: '' },
};

function AppealCard({ a, say, reload }: { a: Appeal; say: (m: string) => void; reload: () => Promise<void> }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const days = Math.floor((Date.now() - Date.parse(a.filedAt)) / 86_400_000);

  const decide = async (outcome: 'overturned' | 'upheld') => {
    setBusy(true);
    setError('');
    try {
      const done = await api.decideAppeal(a.id, outcome, note.trim());
      say(outcome === 'upheld' ? 'Rejection upheld. The contractor has been told.' : done.adjustment ? `Overturned. ${usd(done.adjustment.amountCents)} will be paid as a correction in the next run.` : 'Overturned. The task is now approved for the next run.');
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card stack">
      <div className="spread">
        <div>
          <div className="row">
            <b>
              {a.projectName} task {a.taskId}
            </b>
            <span className={`chip ${OUTCOME[a.status].tone}`}>{OUTCOME[a.status].label}</span>
            {a.status === 'open' && days >= 3 && <span className="chip warn">Waiting {days} days</span>}
          </div>
          <div className="note">
            {a.contractorName} ({a.contractorId}) · worked {day(a.workDate)} · appealed {when(a.filedAt)}
          </div>
        </div>
        {a.status === 'open' && a.overturnValueCents !== null && (
          <div className="right">
            <div className="num big">{usd(a.overturnValueCents)}</div>
            <div className="note">{a.taskPaidInRunId ? 'correction if overturned' : 'more if overturned'}</div>
          </div>
        )}
      </div>
      <div className="appealgrid">
        <div>
          <h3>Rejection</h3>
          <p>
            <b>{a.rejection.reasonLabel ?? 'No reason'}</b> · {a.rejection.reviewerName} · {when(a.rejection.decidedAt)}
          </p>
          {a.rejection.note && <p className="note">“{a.rejection.note}”</p>}
          {a.taskPaidInRunId && <p className="note">Already settled as rejected in run {a.taskPaidInRunId}, so an overturn is paid as a correction.</p>}
        </div>
        <div>
          <h3>Contractor’s appeal</h3>
          <p className="quote">{a.message}</p>
        </div>
      </div>
      {a.status === 'open' ? (
        a.can.decide ? (
          <div className="stack">
            <label className="f">
              Note to the contractor (required)
              <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
            </label>
            {error && <p className="error">{error}</p>}
            <div className="row">
              <button className="btn primary" disabled={busy || !note.trim()} onClick={() => void decide('overturned')}>
                Overturn: approve the task
              </button>
              <button className="btn" disabled={busy || !note.trim()} onClick={() => void decide('upheld')}>
                Uphold the rejection
              </button>
            </div>
          </div>
        ) : (
          <p className="note">{a.can.reason ?? 'View only.'}</p>
        )
      ) : (
        <p className="note">
          {a.decidedByName ?? 'A lead'} decided {a.decidedAt ? when(a.decidedAt) : ''}: “{a.decisionNote}”
          {a.adjustment && ` · Correction ${usd(a.adjustment.amountCents)}${a.adjustment.paidInRunId ? ` paid in ${a.adjustment.paidInRunId}` : ', paid in the next run'}`}
        </p>
      )}
    </article>
  );
}
