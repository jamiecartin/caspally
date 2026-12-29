import { useEffect, useState } from 'react';
import { api, type TaxFormDetail, type TaxFormSummary } from './api.ts';
import { when } from './format.ts';

type Row = TaxFormSummary & { contractorId: string; name: string; country: string };
type Filter = 'submitted' | 'rejected' | 'missing';
const LABEL: Record<Filter, string> = { submitted: 'On file', rejected: 'Rejected', missing: 'Missing' };
const TIN: Record<string, string> = { ssn: 'SSN', itin: 'ITIN', ein: 'EIN', foreign: 'Foreign tax id', none: 'No tax id' };

/**
 * Finance: tax forms on file, rejected, and contractors with none. The full tax id is shown only on
 * request, with a reason, and each reveal is recorded in the audit log.
 */
export function TaxForms({ say }: { say: (m: string) => void }) {
  const [filter, setFilter] = useState<Filter>('submitted');
  const [data, setData] = useState<{ forms: Row[]; missing: Array<{ contractorId: string; name: string; country: string }> } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    setData(null);
    api.taxForms(filter).then(setData, (e) => say((e as Error).message));
  }, [filter, version, say]);

  return (
    <main className="wrap">
      <div className="intro">
        <h1>Tax forms</h1>
        <p className="sub">Contractors fill in a W-9 or W-8BEN in the portal. Payouts need one on file. Reject a form with a reason and the contractor is asked to submit a corrected one.</p>
      </div>
      <div className="row tabs-inline" role="tablist">
        {(Object.keys(LABEL) as Filter[]).map((f) => (
          <button key={f} role="tab" aria-selected={f === filter} className={`btn ${f === filter ? 'on' : ''}`} onClick={() => setFilter(f)}>
            {LABEL[f]}
          </button>
        ))}
      </div>
      <section className="card">
        {!data ? (
          <p className="note">Loading…</p>
        ) : filter === 'missing' ? (
          data.missing.length === 0 ? (
            <p className="empty">Every active contractor has a tax form on file.</p>
          ) : (
            <ul className="plain">
              {data.missing.map((c) => (
                <li key={c.contractorId}>
                  {c.name} <span className="note">{c.contractorId} · {c.country}</span>
                </li>
              ))}
            </ul>
          )
        ) : data.forms.length === 0 ? (
          <p className="empty">No forms here.</p>
        ) : (
          data.forms.map((f) => (
            <div key={f.id} className="problem stack">
              <button className="spread histrow" aria-expanded={open === f.id} onClick={() => setOpen(open === f.id ? null : f.id)}>
                <span>
                  <b>{f.name}</b> <span className="note">{f.contractorId} · {f.country}</span>
                </span>
                <span className="row">
                  <span className="chip">{f.formType}</span>
                  <span className="note">{when(f.submittedAt)}</span>
                </span>
              </button>
              {open === f.id && <Detail id={f.id} say={say} onChanged={() => setVersion((v) => v + 1)} />}
            </div>
          ))
        )}
      </section>
    </main>
  );
}

function Detail({ id, say, onChanged }: { id: string; say: (m: string) => void; onChanged: () => void }) {
  const [f, setF] = useState<TaxFormDetail | null>(null);
  const [reason, setReason] = useState('');
  const [tin, setTin] = useState<{ tin: string | null; usTin: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.taxForm(id).then(setF, (e) => say((e as Error).message));
  }, [id, say]);
  if (!f) return <p className="note">Loading…</p>;

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      say(done);
      setReason('');
    } catch (e) {
      say((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const d = f.data as Record<string, unknown>;
  const addr = (d.address ?? d.residence) as Record<string, string> | undefined;
  return (
    <div className="stack">
      <dl className="facts">
        <dt>Legal name</dt>
        <dd>{f.legalName}</dd>
        {typeof d.businessName === 'string' && (
          <>
            <dt>Business name</dt>
            <dd>{d.businessName}</dd>
          </>
        )}
        {typeof d.classification === 'string' && (
          <>
            <dt>Classification</dt>
            <dd>{d.classification.replace('_', ' ')}</dd>
          </>
        )}
        {typeof d.citizenshipCountry === 'string' && (
          <>
            <dt>Citizenship</dt>
            <dd>{d.citizenshipCountry}</dd>
          </>
        )}
        {typeof d.dateOfBirth === 'string' && (
          <>
            <dt>Date of birth</dt>
            <dd>{d.dateOfBirth}</dd>
          </>
        )}
        {addr && (
          <>
            <dt>Address</dt>
            <dd>{[addr.line1, addr.city, addr.state, addr.zip ?? addr.postalCode, addr.country].filter(Boolean).join(', ')}</dd>
          </>
        )}
        <dt>{TIN[f.tinKind] ?? f.tinKind}</dt>
        <dd>
          {tin ? (
            <code>{tin.tin ?? '—'}{tin.usTin ? ` · US ${tin.usTin}` : ''}</code>
          ) : f.tinLast4 ? (
            `•••• ${f.tinLast4}`
          ) : (
            (d.foreignTinNotRequiredReason as string | undefined) ?? '—'
          )}
        </dd>
        <dt>Signed</dt>
        <dd>
          {f.signatureName}, {f.signedOn}
        </dd>
        {f.rejectReason && (
          <>
            <dt>Rejected</dt>
            <dd>
              {f.rejectReason} ({f.rejectedBy})
            </dd>
          </>
        )}
      </dl>
      {f.status === 'submitted' && (
        <div className="row">
          <input aria-label="Reason" placeholder="Reason (required; recorded in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
          {f.tinLast4 && !tin && (
            <button className="btn" disabled={busy || !reason.trim()} onClick={() => void act(async () => setTin(await api.revealTin(f.id, reason.trim())), 'Tax id shown. The reveal is recorded.')}>
              Show full tax id
            </button>
          )}
          <button className="btn" disabled={busy || !reason.trim()} onClick={() => void act(() => api.rejectTaxForm(f.id, reason.trim()), 'Form rejected. The contractor has been asked for a new one.').then(onChanged)}>
            Reject form
          </button>
        </div>
      )}
    </div>
  );
}
