import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, getDevUser, setDevUser, signedInAs, type Me, type PortalProfile, type Project, type QueueItem, type ReasonCode, type TaskDetail } from './api.ts';
import { Appeals } from './Appeals.tsx';
import { Bonuses } from './Bonuses.tsx';
import { Bell } from './Notifications.tsx';
import { Portal } from './Portal.tsx';
import { claimCheck, day, hm, isWebLink, time, usd } from './format.ts';
import { PayRun } from './PayRun.tsx';
import { TaxForms } from './TaxForms.tsx';
import { Stat } from './ui.tsx';

const DEV_USERS = [
  ['rev-ana', 'Ana, reviewer (Atlas, Cedar)'],
  ['rev-kofi', 'Kofi, reviewer (Delta)'],
  ['lead-dana', 'Dana, project lead (Atlas)'],
  ['lead-ravi', 'Ravi, project lead (Cedar, Delta)'],
  ['fin-sam', 'Sam, finance'],
  ['admin-lee', 'Lee, admin'],
] as const;

const DEV_CONTRACTORS = [
  ['C-2000', 'Ava Garcia, Atlas (PayPal)'],
  ['C-2001', 'Mateo Nowak, Cedar (Stripe)'],
  ['C-2003', 'Kofi Schmidt, Atlas (no payout account)'],
] as const;

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [contractor, setContractor] = useState<PortalProfile | null>(null);
  const [signInError, setSignInError] = useState('');
  const [checking, setChecking] = useState(true);

  const signIn = useCallback(async (id: string) => {
    setDevUser(id);
    setChecking(true);
    const who = signedInAs();
    try {
      if (who.kind === 'contractor') {
        setMe(null);
        setContractor(await api.portalMe());
      } else {
        setContractor(null);
        setMe(await api.me());
      }
      setSignInError('');
    } catch (e) {
      setMe(null);
      setContractor(null);
      setSignInError(id ? (e instanceof ApiError && e.status === 401 ? `No ${who.kind === 'contractor' ? 'contractor' : 'active staff'} account "${who.id}".` : (e as Error).message) : '');
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void signIn(getDevUser());
  }, [signIn]);

  if (checking && !me && !contractor) return <div className="empty">Loading…</div>;
  if (contractor) return <Portal me={contractor} onSignOut={() => void signIn('')} onProfileChanged={() => void api.portalMe().then(setContractor, () => {})} />;
  if (!me) return <SignIn error={signInError} onSignIn={signIn} />;
  return <Shell me={me} onSignOut={() => void signIn('')} />;
}

type Tab = 'review' | 'payrun' | 'bonuses' | 'appeals' | 'taxforms';

function tabsFor(me: Me): Tab[] {
  if (me.role === 'reviewer') return ['review'];
  if (me.role === 'finance') return ['payrun', 'bonuses', 'taxforms', 'review', 'appeals'];
  if (me.role === 'lead') return ['review', 'payrun', 'bonuses', 'appeals'];
  return ['review', 'payrun', 'bonuses', 'appeals'];
}

const TAB_LABEL = (t: Tab, me: Me) => (t === 'review' ? 'Review queue' : t === 'payrun' ? (me.role === 'lead' ? 'Confirm totals' : 'Pay run') : t === 'bonuses' ? 'Bonuses' : t === 'taxforms' ? 'Tax forms' : 'Appeals');

function Shell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const tabs = tabsFor(me);
  const fromHash = () => (tabs.includes(window.location.hash.slice(1) as Tab) ? (window.location.hash.slice(1) as Tab) : (tabs[0] as Tab));
  const [tab, setTab] = useState<Tab>(fromHash);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onHash = () => setTab(fromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  });

  const say = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 4000);
  }, []);

  return (
    <>
      <header className="top">
        <div className="wrap hrow">
          <div className="brand">
            <b>Caspally</b>
            {tabs.length > 1 ? (
              <nav className="tabs" aria-label="Sections">
                {tabs.map((t) => (
                  <a key={t} href={`#${t}`} aria-current={t === tab ? 'page' : undefined} className="tab">
                    {TAB_LABEL(t, me)}
                  </a>
                ))}
              </nav>
            ) : (
              <span>Review queue</span>
            )}
          </div>
          <span className="who row">
            <Bell portal={false} />
            {me.displayName} · {me.role}
            <button className="btn link" onClick={onSignOut}>
              Sign out
            </button>
          </span>
        </div>
      </header>
      {tab === 'review' && <Review me={me} say={say} />}
      {tab === 'payrun' && <PayRun me={me} say={say} />}
      {tab === 'bonuses' && <Bonuses me={me} say={say} />}
      {tab === 'appeals' && <Appeals me={me} say={say} />}
      {tab === 'taxforms' && <TaxForms say={say} />}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </>
  );
}

function SignIn({ error, onSignIn }: { error: string; onSignIn: (id: string) => void }) {
  const [id, setId] = useState('');
  return (
    <main className="signin">
      <h1>Caspally</h1>
      <p className="sub">Pick one of these made-up people to look around as. Real sign-in is not built yet.</p>
      <div className="card stack">
        <h3>Staff</h3>
        {DEV_USERS.map(([uid, label]) => (
          <button key={uid} className="btn" onClick={() => onSignIn(uid)}>
            {label}
          </button>
        ))}
        <h3>Contractor portal</h3>
        {DEV_CONTRACTORS.map(([cid, label]) => (
          <button key={cid} className="btn" onClick={() => onSignIn(`contractor:${cid}`)}>
            {label}
          </button>
        ))}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            onSignIn(id.trim());
          }}
        >
          <label className="f grow" htmlFor="staff-id">
            Or a staff id
            <input id="staff-id" value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" />
          </label>
          <button className="btn primary" type="submit" disabled={!id.trim()}>
            Sign in
          </button>
        </form>
        {error && <p className="error">{error}</p>}
      </div>
    </main>
  );
}

function Review({ me, say }: { me: Me; say: (msg: string) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [filter, setFilter] = useState('');
  const [queue, setQueue] = useState<QueueItem[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async () => {
    try {
      const [p, q] = await Promise.all([api.projects(), api.queue(filter || undefined)]);
      setProjects(p);
      setQueue(q);
      setLoadError('');
      setSelected((cur) => (cur && q.some((t) => t.id === cur) ? cur : (q[0]?.id ?? null)));
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  const index = queue?.findIndex((t) => t.id === selected) ?? -1;
  const move = useCallback(
    (step: number) => {
      if (!queue) return;
      const next = queue[index + step];
      if (next) setSelected(next.id);
    },
    [queue, index],
  );

  const onDecided = useCallback(
    (taskId: string, message: string) => {
      say(message);
      setQueue((q) => {
        if (!q) return q;
        const i = q.findIndex((t) => t.id === taskId);
        const rest = q.filter((t) => t.id !== taskId);
        setSelected(rest[i]?.id ?? rest[i - 1]?.id ?? null);
        return rest;
      });
      setProjects((ps) => ps.map((p) => (queue?.find((t) => t.id === taskId)?.project_id === p.id ? { ...p, waiting: Math.max(0, p.waiting - 1) } : p)));
    },
    [say, queue],
  );

  const canDecide = me.role !== 'finance';
  const rolledOver = queue?.filter((t) => t.days_waiting > 7).length ?? 0;

  return (
    <>
      <main className="wrap">
        <div className="intro">
          <h1>Review queue</h1>
          <p className="sub">
            Tasks auto-QA could not approve on its own, oldest first. Each task shows the time Hubstaff tracked next to the time the contractor claimed. <kbd>J</kbd> <kbd>K</kbd> move,{' '}
            <kbd>A</kbd> approves, <kbd>R</kbd> starts a rejection.
          </p>
        </div>
        {loadError && <div className="banner bad">Could not load the queue: {loadError}</div>}
        <div className="rv">
          <aside className="queue" aria-label="Tasks waiting for review">
            <div className="qh">
              <label className="f" htmlFor="project-filter">
                Project
                <select id="project-filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
                  <option value="">All my projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.waiting})
                    </option>
                  ))}
                </select>
              </label>
              <span className="note">
                {queue ? `${queue.length} waiting · ${rolledOver} waiting more than a week` : 'Loading…'}
              </span>
            </div>
            <div className="qlist">
              {queue?.length === 0 && <div className="empty">Queue is clear.</div>}
              {queue?.map((t) => {
                const claim = claimCheck(t.claimed_seconds, t.tracked_seconds);
                return (
                  <button
                    key={t.id}
                    className="qitem"
                    aria-current={t.id === selected}
                    aria-label={`${t.contractor_name}, ${t.id}, ${t.project_name}, ${hm(t.tracked_seconds)} tracked${t.spot_check ? ', spot check' : ''}${claim.kind === 'over' || claim.kind === 'under' ? ', time differs' : ''}`}
                    onClick={() => setSelected(t.id)}
                  >
                    <span className="a">{t.contractor_name}</span>
                    <span className="chips">
                      {t.spot_check && <span className="chip info">Spot check</span>}
                      {(claim.kind === 'over' || claim.kind === 'under') && <span className="chip warn">Time differs</span>}
                      {t.days_waiting > 7 ? <span className="chip warn">{t.days_waiting} days</span> : <span className="chip">{day(t.work_date)}</span>}
                    </span>
                    <span className="b">
                      {t.id} · {t.project_name} · {hm(t.tracked_seconds)} tracked
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
          {selected ? (
            <TaskPanel key={selected} taskId={selected} canDecide={canDecide} onDecided={onDecided} onMove={move} onError={say} />
          ) : (
            <section className="card">
              <div className="empty">Nothing to review{filter ? ' for this project' : ''}.</div>
            </section>
          )}
        </div>
      </main>
    </>
  );
}

function TaskPanel({ taskId, canDecide, onDecided, onMove, onError }: { taskId: string; canDecide: boolean; onDecided: (id: string, msg: string) => void; onMove: (step: number) => void; onError: (msg: string) => void }) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [reasons, setReasons] = useState<ReasonCode[]>([]);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reasonRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    let live = true;
    api
      .task(taskId)
      .then(async (d) => {
        if (!live) return;
        setDetail(d);
        const r = await api.reasons(d.task.project_id);
        if (live) setReasons(r);
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [taskId]);

  const decide = useCallback(
    async (decision: 'approved' | 'rejected') => {
      if (!detail || busy || !canDecide) return;
      if (decision === 'rejected' && !reason) {
        reasonRef.current?.focus();
        onError('Choose a rejection reason first. The contractor sees it.');
        return;
      }
      setBusy(true);
      try {
        await api.decide(taskId, decision === 'rejected' ? { decision, reasonCode: reason, ...(note.trim() ? { note: note.trim() } : {}) } : { decision, ...(note.trim() ? { note: note.trim() } : {}) });
        const amount = decision === 'rejected' ? detail.pay?.ifRejectedCents : detail.pay?.ifApprovedCents;
        const payNote = amount === undefined ? '' : amount > 0 ? ` ${usd(amount)} goes into the next pay run.` : ' Not paid.';
        onDecided(taskId, `${decision === 'approved' ? 'Approved' : 'Rejected'} ${taskId}.${payNote}`);
      } catch (e) {
        onError((e as Error).message);
        setBusy(false);
      }
    },
    [detail, busy, canDecide, reason, note, taskId, onDecided, onError],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'j') onMove(1);
      else if (e.key === 'k') onMove(-1);
      else if (e.key === 'a') void decide('approved');
      else if (e.key === 'r') {
        e.preventDefault();
        reasonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, onMove]);

  const blocksBySession = useMemo(() => {
    const m = new Map<string, TaskDetail['blocks']>();
    for (const b of detail?.blocks ?? []) m.set(b.session_id, [...(m.get(b.session_id) ?? []), b]);
    return m;
  }, [detail]);

  if (error) return <section className="card"><div className="empty">{error}</div></section>;
  if (!detail) return <section className="card"><div className="empty">Loading task…</div></section>;

  const t = detail.task;
  const claim = claimCheck(t.claimed_seconds, detail.trackedSeconds);
  const activity = detail.blocks.length ? Math.round(detail.blocks.reduce((s, b) => s + b.activity_percent, 0) / detail.blocks.length) : null;
  const hybrid = detail.pay?.model.type === 'hybrid';

  return (
    <section className="card detail" aria-label={`Task ${t.id}`}>
      <div className="dh">
        <h2>
          {t.id} · {t.project_name}
        </h2>
        <span className="note">{t.work_description}</span>
      </div>
      <div className="row">
        <b>{t.contractor_name}</b>
        <span className="note">
          {t.country_code} · worked {day(t.work_date)}
        </span>
        {t.spot_check && <span className="chip info">Spot check: auto-QA passed it, a person confirms</span>}
      </div>

      <div className="stats">
        <Stat label="Tracked in Hubstaff" value={hm(detail.trackedSeconds)} />
        <Stat
          label="Claimed by contractor"
          value={hm(t.claimed_seconds)}
          tone={claim.kind === 'over' || claim.kind === 'under' ? 'warn' : undefined}
          sub={claim.kind === 'over' ? `${hm(claim.diff)} more than tracked` : claim.kind === 'under' ? `${hm(-claim.diff)} less than tracked` : claim.kind === 'ok' ? 'Matches tracked time' : 'No claim'}
        />
        <Stat label="Activity" value={activity === null ? '–' : `${activity}%`} tone={activity !== null && activity < 20 ? 'warn' : undefined} sub={activity !== null && activity < 20 ? 'Under 20%: finance will see a flag' : undefined} />
        <Stat label="Auto-QA score" value={t.auto_qa_score === null ? 'Not run' : `${t.auto_qa_score} / 100`} sub={`Auto-approves at ${t.auto_approve_score}`} />
        <Stat label="Pay if approved" value={detail.pay ? usd(detail.pay.ifApprovedCents) : 'No pay terms'} />
        <Stat label="Pay if rejected" value={detail.pay ? usd(detail.pay.ifRejectedCents) : '–'} />
      </div>

      <h3>Tracked time</h3>
      {detail.sessions.length === 0 ? (
        <p className="note">No tracked time is linked to this task. Check the Hubstaff import, or whether the contractor tracked time against another task that day.</p>
      ) : (
        <div className="sessions">
          {detail.sessions.map((s) => (
            <div key={s.id} className="session">
              <span className="num">
                {time(s.started_at)} – {time(s.ended_at)}
              </span>
              <span className="note">{hm(s.tracked_seconds)}</span>
              <div className="bars" aria-label="Activity per 10 minutes">
                {(blocksBySession.get(s.id) ?? []).map((b) => (
                  <span key={b.block_start} className={`bar ${b.activity_percent < 20 ? 'low' : ''}`} style={{ height: `${Math.max(8, b.activity_percent)}%` }} title={`${time(b.block_start)}: ${b.activity_percent}% activity`} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <h3>Screenshots</h3>
      <p className="note">
        {detail.screenshots.length
          ? `${detail.screenshots.length} screenshots.`
          : 'Screenshots stay in Hubstaff. Open the contractor there to see them.'}
      </p>

      <h3>Submitted work</h3>
      <p className="note">
        {isWebLink(t.output_ref) ? (
          <a href={t.output_ref} target="_blank" rel="noopener noreferrer">
            {t.output_ref}
          </a>
        ) : (
          (t.output_ref ?? 'No link submitted')
        )}
      </p>

      {detail.decisions.length > 0 && (
        <>
          <h3>History</h3>
          <ul className="history">
            {detail.decisions.map((d, i) => (
              <li key={i}>
                {d.decision} by {d.reviewer} · {new Date(d.decided_at).toLocaleString()}
                {d.reason_code ? ` · ${d.reason_code}` : ''}
              </li>
            ))}
          </ul>
        </>
      )}

      {canDecide ? (
        <div className="decide">
          <div className="row">
            <button className="btn primary big" disabled={busy} onClick={() => void decide('approved')}>
              Approve <kbd className="inv">A</kbd>
            </button>
          </div>
          <div className="form">
            <label className="f" htmlFor="reason">
              Rejection reason (the contractor sees this)
              <select id="reason" ref={reasonRef} value={reason} onChange={(e) => setReason(e.target.value)}>
                <option value="">Choose a reason…</option>
                {reasons.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="f wide" htmlFor="note">
              Note to the contractor (optional)
              <textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} placeholder="What to fix next time" />
            </label>
          </div>
          <div className="row">
            <button className="btn danger" disabled={busy} onClick={() => void decide('rejected')}>
              Reject
            </button>
            <span className="note">{hybrid ? 'Hybrid project: a rejected task still earns its guaranteed amount.' : 'A rejected task is not paid on this project.'}</span>
          </div>
        </div>
      ) : (
        <p className="note decide">Your role can view the queue but not make review decisions.</p>
      )}
    </section>
  );
}
