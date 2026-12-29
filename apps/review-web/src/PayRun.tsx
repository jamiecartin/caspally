import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type AuditEvent, type GoLiveStatus, type Me, type PlatformSettings, type PaymentDetail, type PaymentRow, type RunException, type RunSummary, type RunView, type ShadowReport } from './api.ts';
import { FLAG_LABELS, hm, STATUS_LABELS, usd, utcAndPacific, weekRange, when } from './format.ts';
import { ExplainDifference, PayoutControls, RunPayoutsCard } from './Payouts.tsx';
import { Stat } from './ui.tsx';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Say = (msg: string) => void;

/**
 * The weekly pay run. Finance sees the whole run and approves it; a project lead sees their
 * projects and confirms their totals; admins can look but not act.
 */
export function PayRun({ me, say }: { me: Me; say: Say }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [runId, setRunId] = useState('');
  const [view, setView] = useState<RunView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const finance = me.role === 'finance';
  const lead = me.role === 'lead';
  const payoutStaff = finance || me.role === 'admin';
  const [payoutStatus, setPayoutStatus] = useState<{ settings: PlatformSettings; goLive: GoLiveStatus } | null>(null);

  useEffect(() => {
    if (payoutStaff) api.payoutStatus().then(setPayoutStatus, () => setPayoutStatus(null));
  }, [payoutStaff, version]);

  useEffect(() => {
    api
      .runs()
      .then((r) => {
        setRuns(r);
        setRunId((cur) => cur || (r.find((x) => x.status === 'open' || x.status === 'calculated') ?? r[0])?.id || '');
      })
      .catch((e) => setError((e as Error).message));
  }, [version]);

  const load = useCallback(async () => {
    if (!runId) return;
    try {
      setView(await api.run(runId));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  /** Runs an action, reports the result, and reloads the run. */
  const act = useCallback(
    async (fn: () => Promise<unknown>, done: string) => {
      setBusy(true);
      try {
        await fn();
        say(done);
      } catch (e) {
        say((e as Error).message);
      } finally {
        setBusy(false);
        refresh();
      }
    },
    [say, refresh],
  );

  if (error && !view) return <main className="wrap"><div className="banner bad">Could not load pay runs: {error}</div></main>;
  if (!runs) return <main className="wrap"><div className="empty">Loading…</div></main>;
  if (!runs.length)
    return (
      <main className="wrap">
        <div className="card empty">No pay runs yet. The weekly job creates one after each work week ends (Sunday 23:59 UTC).</div>
      </main>
    );

  const r = view?.run;
  const calc = view?.calculation;
  const open = r?.status === 'open' || r?.status === 'calculated';
  const official = calc?.kind === 'official' && r?.status === 'calculated';

  return (
    <main className="wrap">
      <div className="intro row spread">
        <div>
          <h1>{lead ? 'Confirm your project totals' : 'Weekly pay run'}</h1>
          <p className="sub">
            {lead
              ? 'Check each project’s hours and total for the week, then confirm. Finance approves once every lead has confirmed. You can hold one contractor’s payment without holding anyone else.'
              : 'Leads confirm their projects, finance decides each flagged payment, then one approval pays everyone who is not held. Held work moves to next week’s run.'}
          </p>
        </div>
        <div className="row">
          <label className="f" htmlFor="run-pick">
            Run
            <select id="run-pick" value={runId} onChange={(e) => setRunId(e.target.value)}>
              {runs.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.id} · {weekRange(x.period_start, new Date(Date.parse(x.period_start) + 7 * 86400000).toISOString())} · {STATUS_LABELS[x.status]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {error && <div className="banner bad">{error}</div>}
      {payoutStatus && <PayoutControls me={me} status={payoutStatus} busy={busy} act={act} />}
      {!view || !r ? (
        <div className="card empty">Loading run…</div>
      ) : (
        <>
          <section className="card stack" aria-label="Run status">
            <div className="row spread">
              <div className="row">
                <h2>
                  {r.id} · work week {weekRange(r.periodStart, r.periodEnd)}
                </h2>
                <span className={`chip ${r.status === 'approved' || r.status === 'paid' ? 'good' : r.status === 'calculated' ? 'info' : ''}`}>{STATUS_LABELS[r.status]}</span>
                {calc?.kind === 'preview' && <span className="chip warn">Preview</span>}
              </div>
              <div className="row">
                {finance && open && (
                  <button className="btn" disabled={busy} onClick={() => void act(() => api.recalculate(r.id), 'Recalculated from current data.')}>
                    Recalculate
                  </button>
                )}
                {(finance || me.role === 'admin') && calc && (
                  <button className="btn" onClick={() => void api.exportCsv(r.id).catch((e) => say((e as Error).message))}>
                    Export CSV
                  </button>
                )}
              </div>
            </div>
            <p className="note">
              Review cut-off {utcAndPacific(r.cutoff)}.{' '}
              {calc ? `Calculated ${when(calc.calculatedAt)} by ${calc.calculatedBy === 'pay-run-job' ? 'the weekly job' : calc.calculatedBy}.` : 'Not calculated yet.'}
              {calc?.kind === 'preview' && ' This is a preview: reviews can still change it until the cut-off.'}
              {r.approvedAt && ` Approved ${when(r.approvedAt)} by ${r.approvedBy}.`}
            </p>
            <Steps view={view} />
          </section>

          {view.totals && <Summary view={view} />}

          {view.projects.length > 0 && <Projects view={view} busy={busy} act={act} />}

          {view.exceptions.length > 0 && <Exceptions view={view} canAct={finance && official} busy={busy} act={act} />}

          {view.totals && <Payments key={`payments-${r.id}`} me={me} view={view} version={version} busy={busy} act={act} />}

          {finance && <Approve view={view} mode={payoutStatus?.settings.payoutMode ?? 'shadow'} busy={busy} act={act} />}

          {payoutStaff && r.approvedAt && <RunPayoutsCard key={`p-${r.id}`} runId={r.id} me={me} version={version} busy={busy} act={act} />}

          {finance && calc && <Shadow view={view} onDone={refresh} say={say} busy={busy} act={act} />}

          {(finance || me.role === 'admin') && <Audit key={`audit-${r.id}`} runId={r.id} version={version} />}
        </>
      )}
    </main>
  );
}

function Steps({ view }: { view: RunView }) {
  const r = view.readiness;
  const approved = view.run.status !== 'open' && view.run.status !== 'calculated';
  const official = view.calculation?.kind === 'official';
  const steps = [
    { label: 'Calculated after cut-off', done: official, detail: official ? 'Official' : view.calculation ? 'Preview only' : 'Not yet' },
    { label: 'Leads confirmed', done: approved || (r.projectsTotal > 0 && r.projectsConfirmed === r.projectsTotal), detail: approved ? 'Done' : `${r.projectsConfirmed} of ${r.projectsTotal}` },
    { label: 'Flags decided', done: approved || (official && r.exceptionsOpen === 0), detail: approved ? 'Done' : r.exceptionsOpen ? `${r.exceptionsOpen} open` : official ? 'All decided' : '–' },
    { label: 'Finance approval', done: approved, detail: approved ? 'Approved' : r.ready ? 'Ready' : 'Waiting' },
  ];
  return (
    <ol className="steps">
      {steps.map((s, i) => (
        <li key={s.label} className={s.done ? 'done' : ''}>
          <span className="n">{s.done ? '✓' : i + 1}</span>
          <span>
            <b>{s.label}</b>
            <span className="note">{s.detail}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function Summary({ view }: { view: RunView }) {
  const t = view.totals as NonNullable<RunView['totals']>;
  const approved = view.run.paidCents !== null;
  const change = view.previous ? t.totalCents - view.previous.totalCents : null;
  return (
    <section className="card" aria-label="Summary">
      <div className="stats">
        <Stat label={approved ? 'Paid' : 'To pay now'} value={usd(approved ? (view.run.paidCents as number) : t.toPayCents)} sub={plural(t.toPayContractors, 'contractor')} />
        <Stat label="Held" value={usd(approved ? (view.run.heldCents as number) : t.heldCents)} sub={`${plural(t.heldContractors, 'contractor')} · moves to next run`} tone={t.heldContractors ? 'warn' : undefined} />
        <Stat label="Flagged" value={String(t.flaggedContractors)} sub={approved ? `${usd(t.flaggedCents)} was flagged` : `${usd(t.flaggedCents)} needs a look`} tone={t.flaggedContractors && !approved ? 'warn' : undefined} />
        <Stat
          label={view.scope === 'all' ? 'Run total' : 'Your projects’ total'}
          value={usd(t.totalCents)}
          sub={change === null ? undefined : `${change >= 0 ? '+' : '−'}${usd(Math.abs(change))} vs ${view.previous?.runId}`}
        />
        {view.rolledOver && (
          <Stat
            label="Rolled over"
            value={String(view.rolledOver.count)}
            sub={`${view.rolledOver.awaitingReview} waiting for review · oldest ${view.rolledOver.oldestDays} days`}
            tone={view.rolledOver.oldestDays > 14 ? 'warn' : undefined}
          />
        )}
      </div>
      {t.byRail && (
        <p className="note rails">
          By payout rail: PayPal {usd(t.byRail.paypal.cents)} ({t.byRail.paypal.count}) · Stripe {usd(t.byRail.stripe.cents)} ({t.byRail.stripe.count})
          {t.byRail.none.count > 0 && ` · no account ${usd(t.byRail.none.cents)} (${t.byRail.none.count})`}
        </p>
      )}
      {view.notices.length > 0 && (
        <ul className="notices">
          {view.notices.map((n, i) => (
            <li key={i}>{n.message}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Projects({ view, busy, act }: { view: RunView; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const calcId = view.calculation?.id as string;
  return (
    <section className="card" aria-label="Projects">
      <h3 className="first">Projects</h3>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th className="r">Contractors</th>
              <th className="r">Approved tasks</th>
              <th className="r">Rejected</th>
              <th className="r">Approved hours</th>
              <th className="r">Total</th>
              <th>Lead confirmation</th>
            </tr>
          </thead>
          <tbody>
            {view.projects.map((p) => (
              <tr key={p.id}>
                <td>
                  <b>{p.name}</b>
                </td>
                <td className="r num">{p.stats.contractors}</td>
                <td className="r num">{p.stats.approvedTasks}</td>
                <td className="r num">{p.stats.rejectedTasks}</td>
                <td className="r num">{hm(p.stats.approvedSeconds)}</td>
                <td className="r num">{usd(p.stats.cents)}</td>
                <td>
                  {p.confirmation?.current ? (
                    <span className="chip good" title={p.confirmation.note ?? undefined}>
                      Confirmed by {p.confirmation.byName}, {when(p.confirmation.at)}
                    </span>
                  ) : p.canConfirm ? (
                    <div className="row">
                      <input aria-label={`Note for ${p.name} (optional)`} placeholder="Note (optional)" value={notes[p.id] ?? ''} onChange={(e) => setNotes({ ...notes, [p.id]: e.target.value })} maxLength={2000} />
                      <button className="btn primary" disabled={busy} onClick={() => void act(() => api.confirm(view.run.id, p.id, calcId, notes[p.id]?.trim()), `Confirmed ${p.name}: ${usd(p.stats.cents)}.`)}>
                        Confirm {usd(p.stats.cents)}
                      </button>
                    </div>
                  ) : p.confirmation ? (
                    <span className="chip warn">Confirmed {usd(p.confirmation.cents)} before a recalculation; needs confirming again</span>
                  ) : view.run.status === 'calculated' ? (
                    <span className="chip">Waiting for the lead</span>
                  ) : view.run.status === 'open' ? (
                    <span className="note">After the cut-off</span>
                  ) : (
                    <span className="note">–</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Exceptions({ view, canAct, busy, act }: { view: RunView; canAct: boolean; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const groups = useMemo(() => {
    const m = new Map<string, RunException[]>();
    for (const e of view.exceptions) m.set(e.contractorId, [...(m.get(e.contractorId) ?? []), e]);
    return [...m.values()].sort((a, b) => Number(a.every((e) => e.resolution)) - Number(b.every((e) => e.resolution)));
  }, [view.exceptions]);
  const open = view.exceptions.filter((e) => !e.resolution).length;
  return (
    <section className="card" aria-label="Flagged payments">
      <div className="row spread">
        <h3 className="first">Flagged payments</h3>
        <span className="note">{open ? `${open} waiting for a decision` : 'All decided'}</span>
      </div>
      <p className="note">Include pays the contractor in this run. Hold keeps their whole payment back; their reviewed work moves to next week’s run. Every decision needs a note.</p>
      <div className="exlist">
        {groups.map((g) => {
          const first = g[0] as RunException;
          return (
            <div key={first.contractorId} className="exgroup">
              <div className="row spread">
                <span>
                  <b>{first.contractorName}</b> <span className="note">{first.contractorId} · {first.country}</span>
                </span>
                <span className="num">{usd(first.paymentCents)}</span>
              </div>
              {g.map((e) => (
                <ExceptionRow key={e.id} e={e} runId={view.run.id} canAct={canAct} busy={busy} act={act} />
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ExceptionRow({ e, runId, canAct, busy, act }: { e: RunException; runId: string; canAct: boolean; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const manual = e.flag === 'manual_hold';
  const decide = (resolution: 'include' | 'hold') =>
    void act(() => api.resolve(runId, e.id, resolution, note.trim()), `${resolution === 'include' ? 'Included' : 'Held'} ${e.contractorName}.`).then(() => {
      setNote('');
      setEditing(false);
    });
  return (
    <div className="exrow">
      <div>
        <span className={`chip ${e.holdOnly ? 'bad' : 'warn'}`}>{FLAG_LABELS[e.flag] ?? e.flag}</span> <span className="note">{e.message}</span>
      </div>
      {e.resolution && !editing ? (
        <div className="row">
          <span className={`chip ${e.resolution === 'hold' ? 'warn' : 'good'}`}>{e.resolution === 'hold' ? 'Held' : 'Included'}</span>
          <span className="note">
            {e.note} · {e.resolvedBy}
            {e.resolvedAt ? `, ${when(e.resolvedAt)}` : ''}
          </span>
          {canAct && !manual && (
            <button className="btn link" onClick={() => setEditing(true)}>
              Change
            </button>
          )}
        </div>
      ) : canAct ? (
        <div className="row">
          <input className="grow" aria-label={`Note for ${e.contractorName}: ${FLAG_LABELS[e.flag] ?? e.flag}`} placeholder="Note (required)" value={note} onChange={(ev) => setNote(ev.target.value)} maxLength={2000} />
          {!e.holdOnly && (
            <button className="btn" aria-label={`Include ${e.contractorName}`} disabled={busy || !note.trim()} onClick={() => decide('include')}>
              Include
            </button>
          )}
          <button className="btn danger" aria-label={`Hold ${e.contractorName}`} disabled={busy || !note.trim()} onClick={() => decide('hold')}>
            Hold
          </button>
          {e.holdOnly && <span className="note">Can only be held until fixed.</span>}
          {editing && (
            <button className="btn link" onClick={() => setEditing(false)}>
              Cancel
            </button>
          )}
        </div>
      ) : (
        <span className="note">Waiting for finance</span>
      )}
    </div>
  );
}

function Payments({ me, view, version, busy, act }: { me: Me; view: RunView; version: number; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<{ total: number; rows: PaymentRow[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const limit = 50;

  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      api
        .payments(view.run.id, { filter, q, limit, offset })
        .then((d) => live && setData(d))
        .catch(() => live && setData({ total: 0, rows: [] }));
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [view.run.id, filter, q, offset, version]);

  const canHold = (me.role === 'finance' || me.role === 'lead') && (view.run.status === 'open' || view.run.status === 'calculated');
  return (
    <section className="card" aria-label="Payments">
      <div className="row spread">
        <h3 className="first">Payments</h3>
        <div className="row">
          <label className="f" htmlFor="pay-filter">
            Show
            <select
              id="pay-filter"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setOffset(0);
              }}
            >
              <option value="all">All</option>
              <option value="flagged">Flagged</option>
              <option value="held">Held</option>
              <option value="cleared">Cleared</option>
            </select>
          </label>
          <label className="f" htmlFor="pay-search">
            Search
            <input
              id="pay-search"
              type="search"
              placeholder="Name or id"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setOffset(0);
              }}
            />
          </label>
        </div>
      </div>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Contractor</th>
              <th>Projects</th>
              <th>Rail</th>
              <th>Status</th>
              <th className="r">Amount</th>
            </tr>
          </thead>
          <tbody>
            {data?.rows.map((p) => (
              <PaymentRowView key={p.contractorId} p={p} runId={view.run.id} open={open === p.contractorId} onToggle={() => setOpen(open === p.contractorId ? null : p.contractorId)} canHold={canHold} isFinance={me.role === 'finance'} busy={busy} act={act} />
            ))}
            {data && data.rows.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  No payments match.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data && data.total > limit && (
        <div className="row spread pager">
          <span className="note">
            {offset + 1}–{Math.min(offset + limit, data.total)} of {data.total}
          </span>
          <div className="row">
            <button className="btn" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>
              Previous
            </button>
            <button className="btn" disabled={offset + limit >= data.total} onClick={() => setOffset(offset + limit)}>
              Next
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function PaymentRowView({
  p,
  runId,
  open,
  onToggle,
  canHold,
  isFinance,
  busy,
  act,
}: {
  p: PaymentRow;
  runId: string;
  open: boolean;
  onToggle: () => void;
  canHold: boolean;
  isFinance: boolean;
  busy: boolean;
  act: (fn: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  const [detail, setDetail] = useState<PaymentDetail | null>(null);
  const [note, setNote] = useState('');
  useEffect(() => {
    if (open && !detail) api.payment(runId, p.contractorId).then(setDetail).catch(() => setDetail(null));
  }, [open, detail, runId, p.contractorId]);
  const manualHeld = p.flags.length === 0 && p.held;
  return (
    <>
      <tr className="click" onClick={onToggle}>
        <td>
          <button className="btn link plain" aria-expanded={open} onClick={(e) => (e.stopPropagation(), onToggle())}>
            {p.name}
          </button>{' '}
          <span className="note">
            {p.contractorId} · {p.country}
          </span>
        </td>
        <td className="note">{p.projects.join(', ')}</td>
        <td className="note">{p.rail ?? 'none'}</td>
        <td>
          {p.held ? <span className="chip warn">Held</span> : p.flags.length ? <span className="chip info">Flagged</span> : <span className="chip good">Cleared</span>}
          {p.flags.map((f) => (
            <span key={f} className="chip">
              {FLAG_LABELS[f] ?? f}
            </span>
          ))}
        </td>
        <td className="r num">{usd(p.totalCents)}</td>
      </tr>
      {open && (
        <tr className="expanded">
          <td colSpan={5}>
            {!detail ? (
              <span className="note">Loading…</span>
            ) : (
              <div className="stack">
                <table className="lines">
                  <tbody>
                    {detail.lines.map((l, i) => (
                      <tr key={i}>
                        <td className="note">{l.projectId}</td>
                        <td>{l.type}</td>
                        <td className="note">{l.taskId ?? l.bonusId ?? ''}</td>
                        <td>{l.detail}</td>
                        <td className="r num">{usd(l.amountCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <span className="note">{hm(detail.trackedSecondsInPeriod)} tracked in the work week.</span>
                {canHold && (
                  <div className="row">
                    <input className="grow" aria-label={`Note for holding or releasing ${p.name}`} placeholder="Note (required)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
                    {!p.held && (
                      <button className="btn danger" disabled={busy || !note.trim()} onClick={() => void act(() => api.hold(runId, p.contractorId, note.trim()), `Held ${p.name}. Their work moves to next week’s run.`)}>
                        Hold this payment
                      </button>
                    )}
                    {p.held && isFinance && (
                      <button className="btn" disabled={busy || !note.trim()} onClick={() => void act(() => api.release(runId, p.contractorId, note.trim()), `Released the hold on ${p.name}.`)}>
                        Release manual hold
                      </button>
                    )}
                    {p.held && !manualHeld && <span className="note">Holds from flags are changed in Flagged payments.</span>}
                  </div>
                )}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function Approve({ view, mode, busy, act }: { view: RunView; mode: 'shadow' | 'live'; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  const t = view.totals;
  if (view.run.status !== 'open' && view.run.status !== 'calculated') {
    return (
      <section className="card approve done" aria-label="Approval">
        <h3 className="first">Approval</h3>
        <p>
          Approved by {view.run.approvedBy} {view.run.approvedAt ? `on ${when(view.run.approvedAt)}` : ''}: {usd(view.run.paidCents ?? 0)} to pay
          {view.run.heldCents ? `, ${usd(view.run.heldCents)} held for next week` : ''}. See the payouts below.
        </p>
      </section>
    );
  }
  return (
    <section className="card approve" aria-label="Approval">
      <h3 className="first">Finance approval</h3>
      {!view.readiness.ready ? (
        <ul className="blockers">
          {view.readiness.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ) : !confirming ? (
        <div className="row">
          <button className="btn primary big" disabled={busy} onClick={() => setConfirming(true)}>
            Approve batch: pay {plural(t?.toPayContractors ?? 0, 'contractor')} {usd(t?.toPayCents ?? 0)}
          </button>
          {t && t.heldContractors > 0 && <span className="note">{t.heldContractors} held ({usd(t.heldCents)}) {t.heldContractors === 1 ? 'moves' : 'move'} to next week’s run.</span>}
        </div>
      ) : (
        <div className="stack">
          <p>
            <b>
              Pay {usd(t?.toPayCents ?? 0)} to {plural(t?.toPayContractors ?? 0, 'contractor')}?
            </b>{' '}
            {mode === 'live'
              ? 'This writes the pay lines and queues the payouts, which PayPal and Stripe send at the release time. It cannot be undone; corrections are made as adjustments in a later run.'
              : 'Shadow mode: this writes the pay lines and marks the work paid, but sends no money; pay this week the usual way. It cannot be undone.'}
          </p>
          <input aria-label="Approval note (optional)" placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
          <div className="row">
            <button
              className="btn primary big"
              disabled={busy}
              onClick={() => void act(() => api.approve(view.run.id, view.calculation?.id as string, note.trim() || undefined), mode === 'live' ? `Approved ${view.run.id}. Payouts are queued.` : `Approved ${view.run.id} (shadow run).`).then(() => setConfirming(false))}
            >
              {mode === 'live' ? 'Approve and queue payouts' : 'Approve shadow run'}
            </button>
            <button className="btn" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function Shadow({ view, onDone, say, busy: acting, act }: { view: RunView; onDone: () => void; say: Say; busy: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void> }) {
  const [csv, setCsv] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ShadowReport | null>(view.shadow?.report ?? null);
  useEffect(() => setReport(view.shadow?.report ?? null), [view.shadow]);

  const run = async () => {
    setBusy(true);
    try {
      const r = await api.shadow(view.run.id, csv, name || undefined);
      setReport(r);
      say(r.matches && !r.problems.length ? 'Shadow run matches to the cent.' : `${plural(r.diffs.length, 'difference')} found.`);
      onDone();
    } catch (e) {
      say((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="Shadow comparison">
      <h3 className="first">Shadow run: compare with the manual totals</h3>
      <p className="note">Until go-live, finance still works out each week by hand. Upload that sheet as CSV with a contractor column (Caspally id or email) and an amount in USD. Caspally compares it with this run, contractor by contractor.</p>
      <div className="row">
        <input
          type="file"
          accept=".csv,text/csv"
          aria-label="Manual totals CSV file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setName(f.name);
            void f.text().then(setCsv);
          }}
        />
        <button className="btn primary" disabled={busy || !csv.trim()} onClick={() => void run()}>
          Compare
        </button>
      </div>
      <details>
        <summary className="note">Or paste the CSV</summary>
        <textarea aria-label="Manual totals CSV" value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={'contractor_id,amount\nC-2000,412.50'} />
      </details>
      {report && (
        <div className="stack shadow">
          <div className={`banner ${report.matches && !report.problems.length ? 'good' : 'warnb'}`}>
            {report.matches && !report.problems.length
              ? `Matches to the cent: ${report.contractorsCompared} contractors, ${usd(report.engineTotalCents)}.`
              : `Caspally ${usd(report.engineTotalCents)} vs manual ${usd(report.expectedTotalCents)}: ${report.diffs.length === 1 ? '1 contractor differs' : `${report.diffs.length} contractors differ`}.`}
            {view.shadow && ` Last compared ${when(view.shadow.uploadedAt)} by ${view.shadow.uploadedBy}${view.shadow.sourceName ? ` (${view.shadow.sourceName})` : ''}.`}
          </div>
          {report.problems.length > 0 && (
            <ul className="notices">
              {report.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {report.diffs.length > 0 && (
            <div className="tablewrap">
              <table>
                <thead>
                  <tr>
                    <th>Contractor</th>
                    <th className="r">Caspally</th>
                    <th className="r">Manual</th>
                    <th className="r">Difference</th>
                    {view.shadow && <th>Explanation</th>}
                  </tr>
                </thead>
                <tbody>
                  {report.diffs.map((d) => (
                    <tr key={d.contractorId}>
                      <td>
                        {d.name ?? d.contractorId} <span className="note">{d.contractorId}</span>
                      </td>
                      <td className="r num">{usd(d.engineCents)}</td>
                      <td className="r num">{usd(d.expectedCents)}</td>
                      <td className={`r num ${d.diffCents ? 'warn' : ''}`}>
                        {d.diffCents > 0 ? '+' : '−'}
                        {usd(Math.abs(d.diffCents))}
                      </td>
                      {view.shadow && (
                        <td>
                          <ExplainDifference
                            comparisonId={view.shadow.comparisonId}
                            contractorId={d.contractorId}
                            explanation={view.shadow.explanations.find((x) => x.contractorId === d.contractorId)}
                            canExplain={view.shadow.report === report}
                            busy={acting}
                            act={act}
                          />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const ACTIONS: Record<string, string> = {
  run_created: 'Created the run',
  run_calculated: 'Calculated',
  project_confirmed: 'Confirmed a project',
  exception_resolved: 'Decided a flag',
  hold_added: 'Held a payment',
  hold_released: 'Released a hold',
  run_approved: 'Approved the run',
  shadow_compared: 'Compared with manual totals',
};

function describe(e: AuditEvent): string {
  const a = e.after ?? {};
  switch (e.action) {
    case 'run_calculated':
      return `${a.kind} · ${usd(Number(a.totalCents))} · ${a.contractors} contractors · ${a.flagged} flagged`;
    case 'project_confirmed':
      return `${a.projectId} · ${usd(Number(a.confirmedCents))}${a.note ? ` · “${a.note}”` : ''}`;
    case 'exception_resolved':
      return `${a.contractorId} · ${FLAG_LABELS[String(a.flag)] ?? a.flag} → ${a.resolution} · “${a.note}”`;
    case 'hold_added':
    case 'hold_released':
      return `${a.contractorId} · “${a.note}”`;
    case 'run_approved':
      return `paid ${usd(Number(a.paidCents))} to ${a.paidContractors} · held ${usd(Number(a.heldCents))} (${a.heldContractors})`;
    case 'shadow_compared':
      return `${a.matches ? 'matches' : `${a.diffs} differences`}${a.sourceName ? ` · ${a.sourceName}` : ''}`;
    default:
      return '';
  }
}

function Audit({ runId, version }: { runId: string; version: number }) {
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (show) api.audit(runId).then(setEvents).catch(() => setEvents([]));
  }, [show, runId, version]);
  return (
    <section className="card" aria-label="Audit log">
      <div className="row spread">
        <h3 className="first">Audit log</h3>
        <button className="btn" aria-expanded={show} onClick={() => setShow(!show)}>
          {show ? 'Hide' : 'Show'}
        </button>
      </div>
      {show && (
        <>
          <p className="note">Every action on this run, newest first. Entries cannot be edited or deleted.</p>
          {!events ? (
            <span className="note">Loading…</span>
          ) : (
            <ul className="audit">
              {events.map((e) => (
                <li key={e.id}>
                  <span className="num note">{when(e.at)}</span> <b>{e.actor_name ?? (e.actor_id === 'pay-run-job' ? 'Weekly job' : e.actor_id)}</b> {ACTIONS[e.action] ?? e.action}{' '}
                  <span className="note">{describe(e)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
