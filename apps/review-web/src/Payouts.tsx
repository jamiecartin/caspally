import { useEffect, useState } from 'react';
import { api, type GoLiveStatus, type Me, type PlatformSettings, type Rail, type RunPayouts } from './api.ts';
import { usd, when } from './format.ts';

type Act = (fn: () => Promise<unknown>, done: string) => Promise<void>;
const RAIL: Record<Rail, string> = { paypal: 'PayPal', stripe: 'Stripe' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const SHADOW_LABEL: Record<string, { text: string; tone: string }> = {
  matched: { text: 'Matches', tone: 'good' },
  explained: { text: 'Explained', tone: 'good' },
  differs: { text: 'Differences to explain', tone: 'warn' },
  not_compared: { text: 'Not compared', tone: '' },
};

/**
 * Payout mode for the whole platform: shadow runs and the go-live gate, pausing, and release times.
 * Finance acts; admins see it (and can confirm going live).
 */
export function PayoutControls({ me, status, busy, act }: { me: Me; status: { settings: PlatformSettings; goLive: GoLiveStatus }; busy: boolean; act: Act }) {
  const { settings, goLive } = status;
  const finance = me.role === 'finance';
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const [schedule, setSchedule] = useState(settings.payoutSchedule);
  useEffect(() => setSchedule(settings.payoutSchedule), [settings.payoutSchedule]);
  const live = goLive.mode === 'live';
  const canConfirm = goLive.request && goLive.request.requestedBy !== me.id && (me.role === 'finance' || me.role === 'admin');

  return (
    <section className="card stack" aria-label="Payout mode">
      <div className="row spread">
        <div className="row">
          <h2>Payouts</h2>
          <span className={`chip ${live ? 'good' : 'info'}`}>{live ? 'Live: Caspally pays contractors' : 'Shadow: paid the usual way'}</span>
          {settings.payoutsPaused && <span className="chip bad">Paused</span>}
        </div>
      </div>

      {live ? (
        <p className="note">
          Approved runs are paid through PayPal and Stripe. {goLive.wentLive && `Went live ${when(goLive.wentLive.at)} (asked by ${goLive.wentLive.by}, confirmed by ${goLive.wentLive.confirmedBy}).`}
        </p>
      ) : (
        <>
          <p className="note">
            Until go-live, approving a run records it in Caspally but sends no money, and contractors are not told Caspally is paying them. Going live needs {goLive.needed} approved runs in a row whose totals match the manual sheet, or where every difference is explained, then two people: one asks, another confirms.
          </p>
          <div className="row shadowruns" aria-label="Recent shadow runs">
            <b>
              {goLive.streak} of {goLive.needed} in a row
            </b>
            {goLive.runs.slice(0, 6).map((r) => (
              <span key={r.runId} className={`chip ${SHADOW_LABEL[r.status]?.tone ?? ''}`} title={r.differences ? `${r.explained} of ${r.differences} differences explained` : undefined}>
                {r.runId}: {SHADOW_LABEL[r.status]?.text}
              </span>
            ))}
          </div>
        </>
      )}

      {!live && goLive.request && (
        <div className="banner warnb">
          {goLive.request.requestedBy} asked to go live {when(goLive.request.requestedAt)}
          {goLive.request.note ? `: “${goLive.request.note}”` : ''}.{' '}
          {canConfirm ? 'You can confirm it.' : goLive.request.requestedBy === me.id ? 'Someone else in finance, or an admin, must confirm.' : ''}
          <div className="row">
            {canConfirm && (
              <button className="btn primary" disabled={busy} onClick={() => void act(() => api.confirmGoLive(goLive.request?.id as string), 'Caspally now pays contractors. Runs approved from now on are sent through PayPal and Stripe.')}>
                Confirm go-live
              </button>
            )}
            {(me.role === 'finance' || me.role === 'admin') && (
              <button className="btn" disabled={busy} onClick={() => void act(() => api.cancelGoLive(goLive.request?.id as string), 'Go-live request cancelled.')}>
                Cancel request
              </button>
            )}
          </div>
        </div>
      )}

      {finance && (
        <div className="stack">
          <input aria-label="Note for payout changes" placeholder="Note (needed to pause, resume or return to shadow mode)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
          <div className="row">
            {!live && !goLive.request && (
              <button className="btn primary" disabled={busy || !goLive.ready} title={goLive.ready ? undefined : `Needs ${goLive.needed} matching runs in a row`} onClick={() => void act(() => api.requestGoLive(note.trim() || undefined), 'Go-live requested. A second person must confirm.').then(() => setNote(''))}>
                Ask to go live
              </button>
            )}
            <button className="btn" disabled={busy || !note.trim()} onClick={() => void act(() => api.pausePayouts(!settings.payoutsPaused, note.trim()), settings.payoutsPaused ? 'Payouts resumed.' : 'Payouts paused. Nothing more is sent until you resume.').then(() => setNote(''))}>
              {settings.payoutsPaused ? 'Resume sending' : 'Pause sending'}
            </button>
            {live && (
              <button className="btn" disabled={busy || !note.trim()} onClick={() => void act(() => api.backToShadow(note.trim()), 'Back in shadow mode. Runs approved from now on are not paid by Caspally.').then(() => setNote(''))}>
                Return to shadow mode
              </button>
            )}
          </div>
        </div>
      )}

      <div className="stack">
        <p className="note">
          Release times (UTC, after the review cut-off):{' '}
          {(['paypal', 'stripe'] as const).map((r) => `${RAIL[r]} ${DAYS[settings.payoutSchedule[r].weekday]} ${settings.payoutSchedule[r].time}`).join(' · ')}.{' '}
          {finance && !editing && (
            <button className="linkbtn" onClick={() => setEditing(true)}>
              Change
            </button>
          )}
        </p>
        {editing && (
          <div className="row">
            {(['paypal', 'stripe'] as const).map((r) => (
              <fieldset key={r} className="row slot">
                <legend>{RAIL[r]}</legend>
                <select aria-label={`${RAIL[r]} release day`} value={schedule[r].weekday} onChange={(e) => setSchedule({ ...schedule, [r]: { ...schedule[r], weekday: Number(e.target.value) } })}>
                  {DAYS.map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
                <input aria-label={`${RAIL[r]} release time (UTC)`} type="time" value={schedule[r].time} onChange={(e) => setSchedule({ ...schedule, [r]: { ...schedule[r], time: e.target.value } })} />
              </fieldset>
            ))}
            <button className="btn primary" disabled={busy} onClick={() => void act(() => api.setSchedule(schedule), 'Release times saved. They apply to runs approved from now on.').then(() => setEditing(false))}>
              Save
            </button>
            <button className="btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

const STATUS_TEXT: Record<string, string> = {
  manual: 'Paid outside Caspally',
  queued: 'Waiting for release',
  sending: 'Being sent',
  sent: 'Sent, awaiting confirmation',
  paid: 'Paid',
  unclaimed: 'Unclaimed in PayPal',
  failed: 'Failed',
  returned: 'Returned',
  carried_over: 'Carried over',
  held: 'Held',
};

/** One approved run's payouts: what has gone out, what failed and why, and closing the run. */
export function RunPayoutsCard({ runId, me, version, busy, act }: { runId: string; me: Me; version: number; busy: boolean; act: Act }) {
  const [data, setData] = useState<RunPayouts | null>(null);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [closeNote, setCloseNote] = useState('');
  const finance = me.role === 'finance';
  useEffect(() => {
    api.runPayouts(runId).then(setData, (e) => setError((e as Error).message));
  }, [runId, version]);

  if (error) return <section className="card"><p className="banner bad">{error}</p></section>;
  if (!data) return <section className="card"><p className="note">Loading payouts…</p></section>;

  return (
    <section className="card stack" aria-label="Payouts for this run">
      <div className="row spread">
        <h3 className="first">Payouts</h3>
        {data.mode === 'shadow' && <span className="chip info">Shadow run: paid the usual way</span>}
        {data.paused && data.mode === 'live' && <span className="chip bad">Sending paused</span>}
      </div>
      {data.rails.length === 0 ? (
        <p className="note">No payouts in this run (everyone was held).</p>
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Rail</th>
                <th>Release</th>
                <th>Status</th>
                <th className="r">Approved</th>
                <th className="r">Paid</th>
                <th className="r">In progress</th>
                <th className="r">Problems</th>
              </tr>
            </thead>
            <tbody>
              {data.rails.map((r) => (
                <tr key={r.rail}>
                  <td>{RAIL[r.rail]}</td>
                  <td className="note">{data.releaseAt[r.rail] ? when(data.releaseAt[r.rail] as string) : '—'}</td>
                  <td className="note">
                    {Object.entries(r.counts)
                      .map(([k, v]) => `${v.count} ${lowerFirst(STATUS_TEXT[k] ?? k)}`)
                      .join(', ')}
                  </td>
                  <td className="r num">{usd(r.approvedCents)}</td>
                  <td className="r num">{usd(r.paidCents)}</td>
                  <td className="r num">{usd(r.inProgressCents)}</td>
                  <td className={`r num ${r.problemCents ? 'warn' : ''}`}>{usd(r.problemCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.problems.length > 0 && (
        <div className="stack">
          <h4>Needs attention</h4>
          {data.problems.map((p) => {
            const canRetry = finance && ['failed', 'returned', 'carried_over'].includes(p.status);
            const canCarry = finance && ['failed', 'returned'].includes(p.status);
            const n = notes[p.payoutId] ?? '';
            return (
              <div key={p.payoutId} className="problem stack">
                <div className="row spread">
                  <span>
                    <b>{p.name}</b> <span className="note">{p.contractorId} · {RAIL[p.rail]} · {plural(p.attempts, 'attempt')}</span>
                  </span>
                  <span className="row">
                    <span className={`chip ${p.status === 'unclaimed' || p.status === 'sending' ? 'info' : 'bad'}`}>{STATUS_TEXT[p.status] ?? p.status}</span>
                    <span className="num">{usd(p.amountCents)}</span>
                  </span>
                </div>
                {p.failureReason && (
                  <p className="note">
                    {p.failureReason}
                    {p.failureCode ? ` (${p.failureCode})` : ''}
                  </p>
                )}
                {p.status === 'sending' && <p className="note">No answer from {RAIL[p.rail]} yet. Caspally checks with {RAIL[p.rail]} before sending anything again.</p>}
                {(canRetry || canCarry) && (
                  <div className="row">
                    <input aria-label={`Note for ${p.name}`} placeholder="Note (required)" value={n} onChange={(e) => setNotes({ ...notes, [p.payoutId]: e.target.value })} maxLength={2000} />
                    {canRetry && (
                      <button className="btn primary" disabled={busy || !n.trim()} onClick={() => void act(() => api.retryPayout(p.payoutId, n.trim()), `${p.name}’s payout is queued again. It goes to their current payout account.`)}>
                        Retry
                      </button>
                    )}
                    {canCarry && (
                      <button className="btn" disabled={busy || !n.trim()} onClick={() => void act(() => api.carryOver(p.payoutId, n.trim()), `${p.name}’s payout is carried over. You can still retry it later.`)}>
                        Carry over
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {data.closed ? (
        <p className="note">
          Closed {when(data.closed.at)} by {data.closed.by}
          {data.closed.note ? `: ${data.closed.note}` : '.'}
        </p>
      ) : (
        finance && (
          <div className="stack">
            {data.closeBlockers.length > 0 && (
              <ul className="blockers">
                {data.closeBlockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            <div className="row">
              <input aria-label="Closing note (optional)" placeholder="Closing note (optional)" value={closeNote} onChange={(e) => setCloseNote(e.target.value)} maxLength={2000} />
              <button className="btn" disabled={busy || !data.canClose} onClick={() => void act(() => api.closeRun(runId, closeNote.trim() || undefined), `Run ${runId} closed.`)}>
                Close run
              </button>
            </div>
          </div>
        )
      )}
    </section>
  );
}

/** One shadow difference: its explanation, or a box for finance to write one. */
export function ExplainDifference({ comparisonId, contractorId, explanation, canExplain, busy, act }: { comparisonId: string; contractorId: string; explanation: { explanation: string; explainedBy: string } | undefined; canExplain: boolean; busy: boolean; act: Act }) {
  const [text, setText] = useState('');
  if (explanation) return <span className="note">{explanation.explanation} ({explanation.explainedBy})</span>;
  if (!canExplain) return <span className="note">Not explained</span>;
  return (
    <span className="row">
      <input aria-label={`Explain the difference for ${contractorId}`} placeholder="What caused it?" value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} />
      <button className="btn" disabled={busy || !text.trim()} onClick={() => void act(() => api.explain(comparisonId, contractorId, text.trim()), 'Difference explained.')}>
        Save
      </button>
    </span>
  );
}
