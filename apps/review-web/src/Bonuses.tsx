import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type Bonus, type BonusEstimate, type BonusRequest, type Me, type Project, type Template } from './api.ts';
import { usd, when } from './format.ts';

const TEMPLATES: Array<{ id: Template; label: string; help: string }> = [
  { id: 'hourly_uplift', label: 'Hourly uplift', help: 'Extra amount for every approved hour.' },
  { id: 'window_multiplier', label: 'Multiplier for set days or hours', help: 'Multiplies pay for approved work done at set times (UTC).' },
  { id: 'task_count', label: 'Task-count threshold', help: 'A fixed amount once a contractor reaches a number of approved tasks in a week.' },
  { id: 'quality', label: 'Quality bonus', help: 'A percentage of work pay for contractors at or above an approval rate.' },
  { id: 'one_time', label: 'One-time payment', help: 'A fixed amount to named contractors, paid once.' },
];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const dollarsToCents = (s: string) => Math.round(Number(s.replace(/[$,\s]/g, '')) * 100);
const dateOnly = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
/** End dates are shown inclusive; the stored end is midnight UTC after the last day. */
const lastDay = (endIso: string) => dateOnly(new Date(Date.parse(endIso) - 1).toISOString());

const STATUS: Record<Bonus['status'], { label: string; tone: string }> = {
  requested: { label: 'Waiting for finance', tone: 'warn' },
  approved: { label: 'Approved', tone: 'good' },
  declined: { label: 'Declined', tone: 'bad' },
  withdrawn: { label: 'Withdrawn', tone: '' },
  ended: { label: 'Ended early', tone: '' },
};

export function Bonuses({ me, say }: { me: Me; say: (msg: string) => void }) {
  const [list, setList] = useState<Bonus[] | null>(null);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);

  const load = useCallback(async () => {
    try {
      setList(await api.bonuses());
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const groups = useMemo(() => {
    const l = list ?? [];
    return {
      waiting: l.filter((b) => b.status === 'requested'),
      live: l.filter((b) => b.status === 'approved' && b.phase !== 'finished'),
      past: l.filter((b) => b.status !== 'requested' && !(b.status === 'approved' && b.phase !== 'finished')),
    };
  }, [list]);

  return (
    <main className="wrap">
      <div className="intro row spread">
        <div>
          <h1>Bonuses</h1>
          <p className="sub">
            {me.role === 'lead'
              ? 'Request a bonus for your project from a template. Finance approves it, then it applies automatically to approved work inside its dates.'
              : me.role === 'finance'
                ? 'Approve or decline bonus requests from project leads. Approved bonuses apply automatically to unpaid, approved work inside their dates.'
                : 'Every bonus request and its decision. Leads request, finance approves.'}
          </p>
        </div>
        {me.role === 'lead' && !showForm && (
          <button className="btn primary" onClick={() => setShowForm(true)}>
            Request a bonus
          </button>
        )}
      </div>
      {error && <p className="banner bad">{error}</p>}
      {showForm && (
        <RequestForm
          me={me}
          onCancel={() => setShowForm(false)}
          onDone={(b) => {
            setShowForm(false);
            say(`Bonus requested. Finance has been notified (estimated ${usd(b.estimate?.expectedCents ?? 0)}).`);
            void load();
          }}
        />
      )}
      {!list ? (
        <p className="empty">Loading…</p>
      ) : list.length === 0 && !showForm ? (
        <p className="empty">No bonuses yet.</p>
      ) : (
        <>
          <Section title={me.role === 'finance' ? `Waiting for your decision (${groups.waiting.length})` : `Waiting for finance (${groups.waiting.length})`} items={groups.waiting} me={me} say={say} reload={load} empty="Nothing waiting." />
          <Section title={`Running or scheduled (${groups.live.length})`} items={groups.live} me={me} say={say} reload={load} empty="No bonus is running." />
          {groups.past.length > 0 && <Section title="History" items={groups.past} me={me} say={say} reload={load} empty="" />}
        </>
      )}
    </main>
  );
}

function Section({ title, items, me, say, reload, empty }: { title: string; items: Bonus[]; me: Me; say: (m: string) => void; reload: () => Promise<void>; empty: string }) {
  return (
    <section className="stack">
      <h3>{title}</h3>
      {items.length === 0 ? <p className="note">{empty}</p> : items.map((b) => <BonusCard key={b.id} b={b} me={me} say={say} reload={reload} />)}
    </section>
  );
}

function BonusCard({ b, me, say, reload }: { b: Bonus; me: Me; say: (m: string) => void; reload: () => Promise<void> }) {
  const [mode, setMode] = useState<'' | 'decline' | 'end'>('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const st = STATUS[b.status];

  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      say(msg);
      setMode('');
      setNote('');
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="card bonus">
      <div className="spread">
        <div>
          <div className="row">
            <b>{b.summary}</b>
            <span className={`chip ${st.tone}`}>{st.label}</span>
            {b.phase && <span className="chip info">{b.phase === 'running' ? 'Running' : b.phase === 'scheduled' ? 'Starts later' : 'Finished'}</span>}
          </div>
          <div className="note">
            {b.projectName} · {dateOnly(b.startsAt)} to {lastDay(b.endsAt)}
            {b.originalEndsAt && ` (was to ${lastDay(b.originalEndsAt)})`} · {b.id}
          </div>
        </div>
        <div className="right">
          <div className="num big">{b.status === 'approved' || b.status === 'ended' ? usd(b.paidCents) : usd(b.estimate?.expectedCents ?? 0)}</div>
          <div className="note">{b.status === 'approved' || b.status === 'ended' ? `paid so far${b.capCents ? ` of ${usd(b.capCents)} cap` : ''}` : 'estimated cost'}</div>
        </div>
      </div>
      <p className="reason">“{b.reason}”</p>
      <div className="note">
        Requested by {b.requestedByName ?? b.requestedBy} {when(b.requestedAt)}
        {b.decidedByName && ` · ${b.status === 'declined' ? 'Declined' : 'Approved'} by ${b.decidedByName} ${when(b.decidedAt as string)}`}
        {b.endedAt && ` · Ended early ${when(b.endedAt)}`}
      </div>
      {b.decisionNote && <p className="note">Finance’s note: {b.decisionNote}</p>}
      {b.estimate && b.status === 'requested' && <EstimateText e={b.estimate} />}
      {error && <p className="error">{error}</p>}

      {mode ? (
        <div className="stack">
          <label className="f">
            {mode === 'decline' ? 'Why is it declined? The lead sees this.' : 'Why is it ending early?'}
            <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
          </label>
          <div className="row">
            <button
              className="btn danger"
              disabled={busy || !note.trim()}
              onClick={() => void act(() => (mode === 'decline' ? api.decideBonus(b.id, 'decline', note.trim()) : api.endBonus(b.id, note.trim())), mode === 'decline' ? 'Bonus declined' : 'Bonus ended. Unpaid work before today still qualifies.')}
            >
              {mode === 'decline' ? 'Decline bonus' : 'End bonus now'}
            </button>
            <button className="btn" onClick={() => setMode('')}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        (b.can.decide || b.can.withdraw || b.can.end) && (
          <div className="row">
            {b.can.decide && (
              <>
                <button className="btn primary" disabled={busy} onClick={() => void act(() => api.decideBonus(b.id, 'approve'), 'Bonus approved. It applies from the next calculation.')}>
                  Approve
                </button>
                <button className="btn" onClick={() => setMode('decline')}>
                  Decline…
                </button>
              </>
            )}
            {b.can.withdraw && (
              <button className="btn" disabled={busy} onClick={() => void act(() => api.withdrawBonus(b.id), 'Request withdrawn')}>
                Withdraw request
              </button>
            )}
            {b.can.end && (
              <button className="btn" onClick={() => setMode('end')}>
                End early…
              </button>
            )}
          </div>
        )
      )}
      {me.role === 'finance' && b.status === 'requested' && !b.can.decide && <p className="note">You requested this, so someone else in finance must decide it.</p>}
    </article>
  );
}

function EstimateText({ e }: { e: BonusEstimate }) {
  return (
    <div className="estimate">
      <b>Estimate: {usd(e.expectedCents)}</b>
      {e.expectedCents !== e.totalCents && <span className="note"> (uncapped {usd(e.totalCents)})</span>}
      <div className="note">
        {e.weeksWithWork > 1
          ? `Over the last ${e.weeksWithWork} weeks it would have averaged ${usd(e.weeklyCents)} a week (lowest ${usd(e.lowestWeekCents)}, highest ${usd(e.highestWeekCents)}), with about ${e.contractorsEligible} of ${e.contractorsWorked} contractors qualifying each week. `
          : e.weeksWithWork === 1
            ? `In the one recent week with work it would have paid ${usd(e.weeklyCents)} to ${e.contractorsEligible} of ${e.contractorsWorked} contractor${e.contractorsWorked === 1 ? '' : 's'}. `
            : ''}
        {e.note}
      </div>
    </div>
  );
}

function RequestForm({ me, onCancel, onDone }: { me: Me; onCancel: () => void; onDone: (b: Bonus) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [template, setTemplate] = useState<Template>('hourly_uplift');
  const today = new Date().toISOString().slice(0, 10);
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10));
  const [f, setF] = useState<Record<string, string>>({ amount: '4.00', multiplier: '1.25', threshold: '12', approval: '95', minTasks: '20', percent: '10', from: '', to: '', contractors: '' });
  const [days, setDays] = useState<number[]>([0, 6]);
  const [cap, setCap] = useState('');
  const [reason, setReason] = useState('');
  const [estimate, setEstimate] = useState<BonusEstimate | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.projects().then((p) => {
      setProjects(p);
      setProjectId((cur) => cur || p[0]?.id || '');
    }, (e: Error) => setError(e.message));
  }, []);

  const set = (k: string) => (e: { target: { value: string } }) => {
    setF((x) => ({ ...x, [k]: e.target.value }));
    setEstimate(null);
  };

  const body = (): BonusRequest => {
    let params: Record<string, unknown>;
    switch (template) {
      case 'hourly_uplift':
        params = { centsPerHour: dollarsToCents(f.amount ?? '') };
        break;
      case 'window_multiplier':
        params = { multiplierBps: Math.round(Number(f.multiplier) * 10000), ...(days.length ? { daysUtc: days } : {}), ...(f.from !== '' && f.to !== '' ? { hoursUtc: { from: Number(f.from), to: Number(f.to) } } : {}) };
        break;
      case 'task_count':
        params = { threshold: Number(f.threshold), cents: dollarsToCents(f.amount ?? '') };
        break;
      case 'quality':
        params = { minApprovalBps: Math.round(Number(f.approval) * 100), minReviewedTasks: Number(f.minTasks), percentBps: Math.round(Number(f.percent) * 100) };
        break;
      case 'one_time':
        params = { contractorIds: (f.contractors ?? '').split(/[\s,]+/).filter(Boolean), cents: dollarsToCents(f.amount ?? '') };
        break;
    }
    const endsAt = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString();
    return { projectId, template, params, startsAt: `${start}T00:00:00.000Z`, endsAt, reason: reason.trim(), ...(cap.trim() ? { capCents: dollarsToCents(cap) } : {}) };
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const t = TEMPLATES.find((x) => x.id === template);
  return (
    <section className="card stack" aria-label="Request a bonus">
      <h2>Request a bonus</h2>
      <div className="form">
        <label className="f">
          Project
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="f">
          Template
          <select
            value={template}
            onChange={(e) => {
              setTemplate(e.target.value as Template);
              setEstimate(null);
            }}
          >
            {TEMPLATES.map((x) => (
              <option key={x.id} value={x.id}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        <label className="f">
          First day (UTC)
          <input type="date" value={start} onChange={(e) => (setStart(e.target.value), setEstimate(null))} />
        </label>
        <label className="f">
          Last day (UTC, included)
          <input type="date" value={end} onChange={(e) => (setEnd(e.target.value), setEstimate(null))} />
        </label>
        <p className="note wide">{t?.help}</p>

        {(template === 'hourly_uplift' || template === 'task_count' || template === 'one_time') && (
          <label className="f">
            {template === 'hourly_uplift' ? 'Extra per approved hour ($)' : template === 'task_count' ? 'Amount ($)' : 'Amount per contractor ($)'}
            <input inputMode="decimal" value={f.amount} onChange={set('amount')} />
          </label>
        )}
        {template === 'task_count' && (
          <label className="f">
            Approved tasks needed in a week
            <input inputMode="numeric" value={f.threshold} onChange={set('threshold')} />
          </label>
        )}
        {template === 'window_multiplier' && (
          <>
            <label className="f">
              Multiplier (for example 1.25)
              <input inputMode="decimal" value={f.multiplier} onChange={set('multiplier')} />
            </label>
            <fieldset className="f days">
              <legend>Days (UTC)</legend>
              <div className="row">
                {DAYS.map((d, i) => (
                  <label key={d} className="check">
                    <input
                      type="checkbox"
                      checked={days.includes(i)}
                      onChange={(e) => {
                        setDays((x) => (e.target.checked ? [...x, i].sort() : x.filter((y) => y !== i)));
                        setEstimate(null);
                      }}
                    />
                    {d}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="f">
              From hour (UTC, optional)
              <input inputMode="numeric" placeholder="18" value={f.from} onChange={set('from')} />
            </label>
            <label className="f">
              To hour (UTC, optional)
              <input inputMode="numeric" placeholder="24" value={f.to} onChange={set('to')} />
            </label>
          </>
        )}
        {template === 'quality' && (
          <>
            <label className="f">
              Approval rate at least (%)
              <input inputMode="decimal" value={f.approval} onChange={set('approval')} />
            </label>
            <label className="f">
              Reviewed tasks at least
              <input inputMode="numeric" value={f.minTasks} onChange={set('minTasks')} />
            </label>
            <label className="f">
              Bonus (% of work pay)
              <input inputMode="decimal" value={f.percent} onChange={set('percent')} />
            </label>
          </>
        )}
        {template === 'one_time' && (
          <label className="f wide">
            Contractor ids (comma or space separated)
            <input value={f.contractors} onChange={set('contractors')} placeholder="C-2001, C-2004" />
          </label>
        )}
        <label className="f">
          Budget cap ($, optional)
          <input inputMode="decimal" value={cap} onChange={(e) => (setCap(e.target.value), setEstimate(null))} placeholder="No cap" />
        </label>
        <label className="f wide">
          Reason (finance and contractors see this)
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Holiday coverage push" />
        </label>
      </div>
      {estimate && <EstimateText e={estimate} />}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="btn" disabled={busy || !projectId} onClick={() => void run(async () => setEstimate(await api.estimateBonus({ ...body(), reason: body().reason || 'estimate' })))}>
          Estimate cost
        </button>
        <button className="btn primary" disabled={busy || !projectId || !reason.trim()} onClick={() => void run(async () => onDone(await api.requestBonus(body())))}>
          Send to finance
        </button>
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        {me.role !== 'lead' && <span className="note">Only project leads can send requests.</span>}
      </div>
    </section>
  );
}
