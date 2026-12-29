import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type PortalLine, type PortalPaymentRow, type PortalProfile, type PortalSummary, type PortalTask } from './api.ts';
import { PayoutAccountCard, TaxFormCard } from './AccountSettings.tsx';
import { Bell, EmailSettings } from './Notifications.tsx';
import { day, hm, usd, weekRange, when } from './format.ts';

type Tab = 'pay' | 'tasks' | 'history' | 'settings';
const TABS: Array<[Tab, string]> = [
  ['pay', 'My pay'],
  ['tasks', 'Tasks'],
  ['history', 'Payment history'],
  ['settings', 'Settings'],
];

const longDate = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
/** True once the given payday (a YYYY-MM-DD date) has fully passed in UTC. */
const isPast = (d: string) => Date.parse(`${d.slice(0, 10)}T23:59:59Z`) < Date.now();
const local = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The contractor portal: expected pay before payday, task outcomes, appeals, history and settings. */
export function Portal({ me, onSignOut, onProfileChanged }: { me: PortalProfile; onSignOut: () => void; onProfileChanged?: () => void }) {
  // "#settings?stripe=…" and "?paypal=return" (providers sending the contractor back) open Settings.
  const fromHash = (): Tab => {
    if (new URLSearchParams(window.location.search).get('paypal')) return 'settings';
    const h = window.location.hash.slice(1).split('?')[0];
    return TABS.some(([t]) => t === h) ? (h as Tab) : 'pay';
  };
  const [tab, setTab] = useState<Tab>(fromHash);
  const [toast, setToast] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const on = () => setTab(fromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  });
  const say = useCallback((m: string) => {
    setToast(m);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(''), 4000);
  }, []);

  return (
    <>
      <header className="top">
        <div className="wrap hrow">
          <div className="brand">
            <b>Caspally</b>
            <nav className="tabs" aria-label="Sections">
              {TABS.map(([t, label]) => (
                <a key={t} href={`#${t}`} className="tab" aria-current={t === tab ? 'page' : undefined}>
                  {label}
                </a>
              ))}
            </nav>
          </div>
          <span className="who row">
            <Bell portal />
            {me.displayName}
            <button className="btn link" onClick={onSignOut}>
              Sign out
            </button>
          </span>
        </div>
      </header>
      {tab === 'pay' && <Pay me={me} />}
      {tab === 'tasks' && <Tasks say={say} />}
      {tab === 'history' && <History />}
      {tab === 'settings' && <Settings me={me} say={say} onChanged={onProfileChanged ?? (() => {})} />}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </>
  );
}

const STATE: Record<NonNullable<PortalSummary['next']>['state'], { label: string; tone: string; text: string }> = {
  estimate: { label: 'Estimate', tone: 'info', text: 'More tasks reviewed before the cut-off will be added. The amount is final once finance approves it on Wednesday.' },
  pending_signoff: { label: 'Waiting for sign-off', tone: 'info', text: 'The review cut-off has passed. Your project lead confirms the totals and finance approves on Wednesday (Pacific time).' },
  checking: { label: 'Being checked', tone: 'warn', text: 'Finance is checking this payment before it is sent. If it cannot be sent this week, nothing is lost: it is paid in a later run.' },
  approved: { label: 'Approved', tone: 'good', text: 'Approved and queued to send.' },
};

function Pay({ me }: { me: PortalProfile }) {
  const [s, setS] = useState<PortalSummary | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.portalSummary().then(setS, (e: Error) => setError(e.message));
  }, []);
  if (error) return <main className="wrap"><p className="banner bad">{error}</p></main>;
  if (!s) return <main className="wrap"><p className="empty">Loading…</p></main>;
  const n = s.next;
  const actions = [...s.actions, ...(n?.actions ?? [])].filter((a, i, all) => all.indexOf(a) === i);

  return (
    <main className="wrap portal">
      <h1>Hi {me.displayName.split(' ')[0]}</h1>
      {actions.map((a) => (
        <p key={a} className="banner warnb">
          {a} <a href="#settings">Open settings</a>
        </p>
      ))}
      {s.approved.map((p) => (
        <div key={p.runId} className="card paycard approved">
          <div className="spread">
            <div>
              <span className={`chip ${payoutLabel(p.status).tone}`}>{payoutLabel(p.status).label}</span>
              <div className="note">Run {p.runId}</div>
            </div>
            <div className="right">
              <div className="amount">{usd(p.totalCents)}</div>
              <div className="note">
                {p.status !== 'queued'
                  ? payoutLabel(p.status).note
                  : isPast(p.payday)
                    ? `Was due ${longDate(p.payday)} by ${p.rail === 'stripe' ? 'Stripe' : 'PayPal'}; not sent yet`
                    : `Sending by ${p.rail === 'stripe' ? 'Stripe' : 'PayPal'} on ${longDate(p.payday)}`}
              </div>
            </div>
          </div>
        </div>
      ))}
      {n ? (
        <section className="card paycard stack" aria-label="Next payment">
          <div className="spread">
            <div>
              <h2>Next payment</h2>
              <div className="note">
                Work reviewed by {local(n.cutoff)} · week of {weekRange(n.week.start, n.week.end)}
              </div>
            </div>
            <div className="right">
              <div className="amount">{usd(n.totalCents)}</div>
              <span className={`chip ${STATE[n.state].tone}`}>{STATE[n.state].label}</span>
            </div>
          </div>
          {isPast(n.payday) ? (
            <p className="banner warnb">
              This payment was due on {longDate(n.payday)} but has not been approved yet. It is paid as soon as finance approves it; nothing is lost.
            </p>
          ) : (
            <p className="note">
              Expected payday: <b>{longDate(n.payday)}</b>, everything in the run is paid by the next day. {STATE[n.state].text}
            </p>
          )}
          <div className="split">
            <Stat label="Work" cents={n.workCents} />
            <Stat label="Bonuses" cents={n.bonusCents} />
            {n.adjustmentCents > 0 && <Stat label="Corrections" cents={n.adjustmentCents} />}
          </div>
          <Lines lines={n.lines} />
          <p className="note">Calculated {when(n.calculatedAt)}. Amounts are in US dollars; PayPal or Stripe converts to your currency.</p>
        </section>
      ) : (
        <section className="card">
          <h2>Next payment</h2>
          <p className="note">Nothing is due in the next run yet. Approved tasks appear here after each calculation.</p>
        </section>
      )}
      <div className="split">
        <div className="card">
          <h3>Waiting for review</h3>
          <p className="big">{s.waiting.tasks} task{s.waiting.tasks === 1 ? '' : 's'}</p>
          <p className="note">{s.waiting.tasks ? `Oldest waiting ${s.waiting.oldestDays} day${s.waiting.oldestDays === 1 ? '' : 's'}. Tasks are paid in the first run after they are reviewed.` : 'Everything you submitted has been reviewed.'}</p>
          {s.waiting.underAppeal > 0 && <p className="note">{s.waiting.underAppeal} task{s.waiting.underAppeal === 1 ? ' is' : 's are'} waiting for an appeal decision.</p>}
          <a href="#tasks">See tasks</a>
        </div>
        <div className="card">
          <h3>Reviewed, for a later run</h3>
          <p className="big">{usd(s.later.cents)}</p>
          <p className="note">{s.later.tasks ? `${s.later.tasks} task${s.later.tasks === 1 ? '' : 's'} reviewed after the last calculation, expected in the run after ${local(s.later.firstCutoff as string)}. Bonuses are added when that run is calculated.` : 'Nothing yet.'}</p>
        </div>
      </div>
    </main>
  );
}

function Stat({ label, cents }: { label: string; cents: number }) {
  return (
    <div className="stat">
      <div className="l">{label}</div>
      <div className="v">{usd(cents)}</div>
    </div>
  );
}

const TYPE_LABEL: Record<PortalLine['type'], string> = { work: 'Work', guaranteed: 'Guaranteed', bonus: 'Bonus', adjustment: 'Correction' };

function Lines({ lines }: { lines: PortalLine[] }) {
  const work = lines.filter((l) => l.type === 'work' || l.type === 'guaranteed');
  const other = lines.filter((l) => l.type === 'bonus' || l.type === 'adjustment');
  return (
    <div className="tablewrap">
      <table className="lines">
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Details</th>
            <th scope="col" className="r">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {[...work, ...other].map((l, i) => (
            <tr key={i} className={l.type === 'bonus' || l.type === 'adjustment' ? 'extra' : ''}>
              <td>
                {l.taskId ? `Task ${l.taskId}` : TYPE_LABEL[l.type]}
                <div className="note">
                  {l.projectName}
                  {l.taskId && l.type !== 'work' ? ` · ${TYPE_LABEL[l.type]}` : ''}
                </div>
              </td>
              <td>{l.detail}</td>
              <td className="r num">{usd(l.amountCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TASK_STATUS: Record<PortalTask['status'], { label: string; tone: string }> = {
  submitted: { label: 'Waiting for review', tone: 'warn' },
  auto_approved: { label: 'Auto-approved', tone: 'good' },
  approved: { label: 'Approved', tone: 'good' },
  rejected: { label: 'Rejected', tone: 'bad' },
};

function Tasks({ say }: { say: (m: string) => void }) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<{ total: number; rows: PortalTask[] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await api.portalTasks(filter, page * 50));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [filter, page]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="wrap portal">
      <div className="intro">
        <h1>Tasks</h1>
        <p className="sub">Every task you submitted and what happened to it. If a rejection looks wrong, you can appeal it once, within 14 days.</p>
      </div>
      <nav className="tabs" aria-label="Filter tasks">
        {[
          ['all', 'All'],
          ['waiting', 'Waiting'],
          ['approved', 'Approved'],
          ['rejected', 'Rejected'],
        ].map(([v, l]) => (
          <button key={v} className="tab btn plain" aria-current={v === filter ? 'page' : undefined} onClick={() => (setFilter(v as string), setPage(0))}>
            {l}
          </button>
        ))}
      </nav>
      {error && <p className="banner bad">{error}</p>}
      {!data ? (
        <p className="empty">Loading…</p>
      ) : data.rows.length === 0 ? (
        <p className="empty">No tasks here.</p>
      ) : (
        <ul className="tasklist">
          {data.rows.map((t) => (
            <TaskRow key={t.id} t={t} say={say} reload={load} />
          ))}
        </ul>
      )}
      {data && data.total > 50 && (
        <div className="row pager">
          <button className="btn" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            Newer
          </button>
          <span className="note">
            {page * 50 + 1}–{Math.min(data.total, page * 50 + 50)} of {data.total}
          </span>
          <button className="btn" disabled={(page + 1) * 50 >= data.total} onClick={() => setPage((p) => p + 1)}>
            Older
          </button>
        </div>
      )}
    </main>
  );
}

function TaskRow({ t, say, reload }: { t: PortalTask; say: (m: string) => void; reload: () => Promise<void> }) {
  const [appealing, setAppealing] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const st = TASK_STATUS[t.status];

  const send = async () => {
    setBusy(true);
    setError('');
    try {
      await api.appeal(t.id, msg.trim());
      say('Appeal sent. Your project lead will decide it; you will be notified.');
      setAppealing(false);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const withdraw = async () => {
    try {
      await api.withdrawAppeal(t.appeal?.id as string);
      say('Appeal withdrawn');
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <li className="card taskrow">
      <div className="spread">
        <div>
          <div className="row">
            <b>Task {t.id}</b>
            <span className={`chip ${st.tone}`}>{st.label}</span>
            {t.appeal && <span className={`chip ${t.appeal.status === 'overturned' ? 'good' : t.appeal.status === 'open' ? 'info' : ''}`}>{t.appeal.status === 'open' ? 'Appeal open' : t.appeal.status === 'overturned' ? 'Appeal accepted' : t.appeal.status === 'upheld' ? 'Appeal not accepted' : 'Appeal withdrawn'}</span>}
          </div>
          <div className="note">
            {t.projectName} · worked {day(t.workDate)} · tracked {hm(t.trackedSeconds)}
            {t.claimedSeconds !== null && ` · claimed ${hm(t.claimedSeconds)}`}
          </div>
        </div>
        <div className="right">
          {t.paidInRunId ? (
            <>
              <div className="num">{usd(t.paidCents)}</div>
              <div className="note">paid in {t.paidInRunId}</div>
            </>
          ) : t.status === 'submitted' ? (
            <div className="note">waiting {t.waitingDays} day{t.waitingDays === 1 ? '' : 's'}</div>
          ) : (
            <div className="note">{t.appeal?.status === 'open' ? 'on hold until decided' : 'in an upcoming run'}</div>
          )}
        </div>
      </div>
      {t.status === 'rejected' && (
        <p className="note">
          Reason: <b>{t.reasonLabel ?? 'not given'}</b>
          {t.note && <> · “{t.note}”</>}
        </p>
      )}
      {t.appeal?.decisionNote && <p className="note">Lead’s note on your appeal: “{t.appeal.decisionNote}”</p>}
      {error && <p className="error">{error}</p>}
      {t.appealUntil && !appealing && (
        <div className="row">
          <button className="btn" onClick={() => setAppealing(true)}>
            Appeal this rejection
          </button>
          <span className="note">until {local(t.appealUntil)}</span>
        </div>
      )}
      {appealing && (
        <div className="stack">
          <label className="f">
            Why is the rejection wrong? Be specific; a project lead reads this.
            <textarea value={msg} onChange={(e) => setMsg(e.target.value)} maxLength={4000} />
          </label>
          <div className="row">
            <button className="btn primary" disabled={busy || msg.trim().length < 10} onClick={() => void send()}>
              Send appeal
            </button>
            <button className="btn" onClick={() => setAppealing(false)}>
              Cancel
            </button>
            <span className="note">One appeal per task.</span>
          </div>
        </div>
      )}
      {t.appeal?.status === 'open' && (
        <div className="row">
          <button className="btn link" onClick={() => void withdraw()}>
            Withdraw appeal
          </button>
        </div>
      )}
    </li>
  );
}

function History() {
  const [rows, setRows] = useState<PortalPaymentRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [lines, setLines] = useState<PortalLine[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api.portalPayments().then(setRows, (e: Error) => setError(e.message));
  }, []);
  const toggle = async (runId: string) => {
    if (open === runId) return setOpen(null);
    setOpen(runId);
    setLines([]);
    try {
      setLines((await api.portalPayment(runId)).lines);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <main className="wrap portal">
      <h1>Payment history</h1>
      {error && <p className="banner bad">{error}</p>}
      {!rows ? (
        <p className="empty">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="empty">No payments yet.</p>
      ) : (
        rows.map((r) => (
          <section key={r.runId} className="card">
            <button className="spread histrow" aria-expanded={open === r.runId} onClick={() => void toggle(r.runId)}>
              <span>
                <b>Week of {weekRange(r.week.start, r.week.end)}</b>
                <span className="note"> · {r.runId}</span>
              </span>
              <span className="row">
                <span className={`chip ${payoutLabel(r.payoutStatus).tone}`}>{payoutLabel(r.payoutStatus).label}</span>
                <span className="num">{usd(r.totalCents)}</span>
              </span>
            </button>
            {open === r.runId && (lines.length ? <Lines lines={lines} /> : <p className="note">Loading…</p>)}
          </section>
        ))
      )}
    </main>
  );
}

function Settings({ me, say, onChanged }: { me: PortalProfile; say: (m: string) => void; onChanged: () => void }) {
  return (
    <main className="wrap portal">
      <h1>Settings</h1>
      <PayoutAccountCard me={me} say={say} onChanged={onChanged} />
      <TaxFormCard me={me} say={say} onChanged={onChanged} />
      <section className="card stack">
        <h2>Email notifications</h2>
        <EmailSettings portal say={say} />
      </section>
      <section className="card">
        <h2>Profile</h2>
        <p className="note">
          {me.displayName} · {me.id} · {me.country} · {me.email ?? 'no email on file'}
          {me.projects.length > 0 && ` · ${me.projects.map((p) => p.name).join(', ')}`}
        </p>
      </section>
    </main>
  );
}

/** What a contractor sees for each payout status. Provider error details stay with finance. */
function payoutLabel(status: string | null): { label: string; tone: string; note: string } {
  switch (status) {
    case 'manual':
      // Shadow runs: Caspally recorded the run but did not send the money, so it cannot say it arrived.
      return { label: 'Approved', tone: 'good', note: 'Paid the usual way this week' };
    case 'paid':
      return { label: 'Sent', tone: 'good', note: 'In your account' };
    case 'queued':
      return { label: 'Approved', tone: 'good', note: 'Sending on payday' };
    case 'sending':
    case 'sent':
      return { label: 'Sending', tone: 'info', note: 'On its way to your account' };
    case 'unclaimed':
      return { label: 'Claim in PayPal', tone: 'warn', note: 'PayPal is holding it: sign up or confirm your PayPal account within 30 days' };
    case 'failed':
    case 'returned':
    case 'carried_over':
      return { label: 'Not delivered', tone: 'bad', note: 'Check your payout account; finance resends it once it is fixed' };
    case 'held':
      return { label: 'On hold', tone: 'info', note: 'Being checked by finance' };
    default:
      return { label: 'Approved', tone: 'info', note: '' };
  }
}
