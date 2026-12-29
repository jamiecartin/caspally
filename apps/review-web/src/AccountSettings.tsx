import { useEffect, useRef, useState } from 'react';
import { api, type AccountChange, type PortalProfile, type TaxFormInput, type TaxFormSummary } from './api.ts';
import { when } from './format.ts';

type Say = (m: string) => void;
const RAIL = { paypal: 'PayPal', stripe: 'Stripe' } as const;
const countryName = (code: string) => {
  try {
    return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
};

/**
 * Connect or change the payout account. The contractor signs in with PayPal or finishes Stripe's own
 * onboarding; Caspally never asks for bank details. Handles the return from either provider.
 */
export function PayoutAccountCard({ me, say, onChanged }: { me: PortalProfile; say: Say; onChanged: () => void }) {
  const [history, setHistory] = useState<AccountChange[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const handled = useRef(new Set<string>());

  const load = () => api.payoutAccount().then((r) => setHistory(r.history), () => setHistory([]));
  useEffect(() => void load(), []);

  // Back from PayPal (?paypal=return&code=…&state=…) or Stripe (#settings?stripe=<state>).
  useEffect(() => {
    const check = () => {
    const q = new URLSearchParams(window.location.search);
    const h = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
    // Each return is handled once, whether it arrives with a page load or only a hash change.
    const key = `${q.get('state') ?? ''}|${h.get('stripe') ?? ''}|${h.get('stripe-again') ?? ''}|${q.get('paypal') ?? ''}`;
    if (key === '|||' || handled.current.has(key)) return;
    handled.current.add(key);
    const finish = async (p: Promise<{ message: string }>) => {
      setBusy(true);
      try {
        const r = await p;
        setMessage(r.message);
        say(r.message);
        onChanged();
        void load();
      } catch (e) {
        setMessage((e as Error).message);
      } finally {
        setBusy(false);
        window.history.replaceState(null, '', `${window.location.pathname}#settings`);
      }
    };
    if (q.get('paypal') === 'return') {
      const state = q.get('state');
      const code = q.get('code');
      if (state && code) void finish(api.finishPaypal(state, code));
      else {
        setMessage(q.get('error_description') ?? 'PayPal sign-in was cancelled.');
        window.history.replaceState(null, '', `${window.location.pathname}#settings`);
      }
    } else if (h.get('stripe')) {
      void finish(api.finishStripe(h.get('stripe') as string));
    } else if (h.get('stripe-again')) {
      setMessage('The Stripe link expired. Choose Connect Stripe to carry on where you left off.');
      window.history.replaceState(null, '', `${window.location.pathname}#settings`);
    }
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, [say, onChanged]);

  const go = async (start: () => Promise<{ url: string }>) => {
    setBusy(true);
    try {
      const { url } = await start();
      window.location.assign(url);
      // A return that only changes the hash does not reload the page.
      window.setTimeout(() => setBusy(false), 1500);
    } catch (e) {
      setMessage((e as Error).message);
      setBusy(false);
    }
  };

  const current = history?.[0];
  return (
    <section className="card stack" aria-label="Payout account">
      <h2>Payout account</h2>
      {me.payout.rail ? (
        <p>
          {RAIL[me.payout.rail]}
          {current && current.rail === me.payout.rail ? ` · ${current.account}` : ''} ·{' '}
          <span className={`chip ${me.payout.verified ? 'good' : 'warn'}`}>{me.payout.verified ? 'Verified' : 'Not verified yet'}</span>
        </p>
      ) : (
        <p>
          <span className="chip warn">Not connected</span>
        </p>
      )}
      {message && <p className="banner info">{message}</p>}
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => void go(api.connectPaypal)}>
          {me.payout.rail === 'paypal' ? 'Reconnect PayPal' : me.payout.rail ? 'Switch to PayPal' : 'Connect PayPal'}
        </button>
        <button className="btn" disabled={busy} onClick={() => void go(api.connectStripe)}>
          {me.payout.rail === 'stripe' ? 'Update Stripe details' : me.payout.rail ? 'Switch to Stripe' : 'Connect Stripe'}
        </button>
      </div>
      <p className="note">
        You sign in to PayPal, or finish Stripe’s own sign-up, and they confirm the account is yours. Caspally never asks for bank details. Any change is emailed to you.
      </p>
      {history && history.length > 1 && (
        <details>
          <summary className="note">Earlier accounts</summary>
          <ul className="plain">
            {history.slice(1).map((h) => (
              <li key={h.changedAt} className="note">
                {RAIL[h.rail]} {h.account} · until {when(history[history.indexOf(h) - 1]?.changedAt ?? h.changedAt)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** The tax form: shows what is on file, or the W-9 / W-8BEN form. */
export function TaxFormCard({ me, say, onChanged }: { me: PortalProfile; say: Say; onChanged: () => void }) {
  const [form, setForm] = useState<TaxFormSummary | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    api.myTaxForm().then((r) => setForm(r.form), () => setForm(null));
  }, []);

  return (
    <section className="card stack" aria-label="Tax form">
      <h2>Tax form</h2>
      {form === undefined ? (
        <p className="note">Loading…</p>
      ) : form && form.status === 'submitted' ? (
        <p>
          {form.formType} · <span className="chip good">On file</span>{' '}
          <span className="note">
            submitted {when(form.submittedAt)}
            {form.tinLast4 ? ` · tax id ending ${form.tinLast4}` : ''}
          </span>
        </p>
      ) : !form && me.taxForm.received ? (
        // Collected before the portal had its own form, so there is nothing more to show.
        <p>
          {me.taxForm.type ? `${me.taxForm.type} · ` : ''}
          <span className="chip good">On file</span>
        </p>
      ) : (
        <>
          <p>
            <span className="chip warn">{form?.status === 'rejected' ? 'Needs correcting' : 'Missing'}</span>
          </p>
          {form?.status === 'rejected' && <p className="banner warnb">Finance could not accept your {form.formType}: {form.rejectReason}</p>}
        </>
      )}
      {!open ? (
        <div className="row">
          <button className="btn primary" onClick={() => setOpen(true)}>
            {form?.status === 'submitted' || (!form && me.taxForm.received) ? 'Submit a new form' : 'Fill in your tax form'}
          </button>
        </div>
      ) : (
        <TaxForm
          me={me}
          onCancel={() => setOpen(false)}
          onDone={(f) => {
            setForm(f);
            setOpen(false);
            say(`Your ${f.formType} is on file.`);
            onChanged();
          }}
        />
      )}
      <p className="note">Payouts need a tax form on file: W-9 for US citizens and residents, W-8BEN for everyone else. Your tax id is encrypted and only finance can see it.</p>
    </section>
  );
}

function TaxForm({ me, onCancel, onDone }: { me: PortalProfile; onCancel: () => void; onDone: (f: TaxFormSummary) => void }) {
  const [usPerson, setUsPerson] = useState<boolean | null>(me.country === 'US' ? true : null);
  const [v, setV] = useState({
    legalName: me.displayName,
    businessName: '',
    classification: 'individual' as const as 'individual' | 'c_corporation' | 's_corporation' | 'partnership' | 'llc' | 'trust',
    line1: '',
    city: '',
    state: '',
    zip: '',
    postalCode: '',
    tinKind: 'ssn' as 'ssn' | 'itin' | 'ein',
    tin: '',
    citizenshipCountry: me.country,
    residenceCountry: me.country,
    dateOfBirth: '',
    foreignTin: '',
    noForeignTin: false,
    noForeignTinReason: '',
    certify: false,
    signatureName: '',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value });

  const submit = async () => {
    setBusy(true);
    setError('');
    const body: TaxFormInput = usPerson
      ? {
          formType: 'W-9',
          legalName: v.legalName,
          ...(v.businessName.trim() ? { businessName: v.businessName } : {}),
          classification: v.classification,
          address: { line1: v.line1, city: v.city, state: v.state.toUpperCase(), zip: v.zip },
          tinKind: v.tinKind,
          tin: v.tin,
          certify: v.certify,
          signatureName: v.signatureName,
        }
      : {
          formType: 'W-8BEN',
          legalName: v.legalName,
          citizenshipCountry: v.citizenshipCountry.toUpperCase(),
          residence: { line1: v.line1, city: v.city, ...(v.postalCode ? { postalCode: v.postalCode } : {}), country: v.residenceCountry.toUpperCase() },
          dateOfBirth: v.dateOfBirth,
          ...(v.noForeignTin ? { foreignTinNotRequiredReason: v.noForeignTinReason } : { foreignTin: v.foreignTin }),
          certify: v.certify,
          signatureName: v.signatureName,
        };
    try {
      onDone(await api.submitTaxForm(body));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (usPerson === null) {
    return (
      <div className="stack">
        <p>
          <b>Are you a US citizen, or a US resident for tax purposes?</b>
        </p>
        <div className="row">
          <button className="btn" onClick={() => setUsPerson(true)}>
            Yes: W-9
          </button>
          <button className="btn" onClick={() => setUsPerson(false)}>
            No: W-8BEN
          </button>
          <button className="btn link" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="stack taxform"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3 className="first">{usPerson ? 'Form W-9: Request for Taxpayer Identification Number' : 'Form W-8BEN: Certificate of Foreign Status (individuals)'}</h3>
      <label className="f">
        Legal name (as on your tax return)
        <input value={v.legalName} onChange={set('legalName')} required maxLength={200} autoComplete="name" />
      </label>
      {usPerson ? (
        <>
          <label className="f">
            Business name, if different (optional)
            <input value={v.businessName} onChange={set('businessName')} maxLength={200} />
          </label>
          <label className="f">
            Tax classification
            <select value={v.classification} onChange={(e) => setV({ ...v, classification: e.target.value as typeof v.classification, tinKind: e.target.value === 'individual' ? v.tinKind : 'ein' })}>
              <option value="individual">Individual, sole proprietor or single-member LLC</option>
              <option value="c_corporation">C corporation</option>
              <option value="s_corporation">S corporation</option>
              <option value="partnership">Partnership</option>
              <option value="llc">LLC (taxed as a corporation or partnership)</option>
              <option value="trust">Trust or estate</option>
            </select>
          </label>
        </>
      ) : (
        <div className="grid2">
          <label className="f">
            Country of citizenship (2-letter code)
            <input value={v.citizenshipCountry} onChange={set('citizenshipCountry')} maxLength={2} pattern="[A-Za-z]{2}" required />
            <span className="note">{countryName(v.citizenshipCountry.toUpperCase())}</span>
          </label>
          <label className="f">
            Date of birth
            <input type="date" value={v.dateOfBirth} onChange={set('dateOfBirth')} required />
          </label>
        </div>
      )}
      <label className="f">
        {usPerson ? 'Street address' : 'Permanent residence address (not a P.O. box)'}
        <input value={v.line1} onChange={set('line1')} required maxLength={200} autoComplete="street-address" />
      </label>
      <div className="grid2">
        <label className="f">
          City
          <input value={v.city} onChange={set('city')} required maxLength={100} autoComplete="address-level2" />
        </label>
        {usPerson ? (
          <div className="grid2">
            <label className="f">
              State
              <input value={v.state} onChange={set('state')} required maxLength={2} pattern="[A-Za-z]{2}" placeholder="CA" />
            </label>
            <label className="f">
              ZIP
              <input value={v.zip} onChange={set('zip')} required maxLength={10} inputMode="numeric" autoComplete="postal-code" />
            </label>
          </div>
        ) : (
          <div className="grid2">
            <label className="f">
              Postal code
              <input value={v.postalCode} onChange={set('postalCode')} maxLength={20} autoComplete="postal-code" />
            </label>
            <label className="f">
              Country (2-letter)
              <input value={v.residenceCountry} onChange={set('residenceCountry')} required maxLength={2} pattern="[A-Za-z]{2}" />
              <span className="note">{countryName(v.residenceCountry.toUpperCase())}</span>
            </label>
          </div>
        )}
      </div>
      {usPerson ? (
        <div className="grid2">
          <label className="f">
            Tax id type
            <select value={v.tinKind} onChange={set('tinKind')} disabled={v.classification !== 'individual'}>
              <option value="ssn">SSN</option>
              <option value="itin">ITIN</option>
              <option value="ein">EIN</option>
            </select>
          </label>
          <label className="f">
            {v.tinKind.toUpperCase()}
            <input value={v.tin} onChange={set('tin')} required maxLength={11} inputMode="numeric" autoComplete="off" placeholder={v.tinKind === 'ein' ? '12-3456789' : '123-45-6789'} />
          </label>
        </div>
      ) : (
        <>
          <label className="f">
            Tax id from your country of residence
            <input value={v.foreignTin} onChange={set('foreignTin')} disabled={v.noForeignTin} maxLength={30} autoComplete="off" />
          </label>
          <label className="check">
            <input type="checkbox" checked={v.noForeignTin} onChange={(e) => setV({ ...v, noForeignTin: e.target.checked })} /> I do not have one
          </label>
          {v.noForeignTin && (
            <label className="f">
              Why not (for example: my country does not issue tax ids to individuals)
              <input value={v.noForeignTinReason} onChange={set('noForeignTinReason')} maxLength={300} required />
            </label>
          )}
        </>
      )}
      <label className="check">
        <input type="checkbox" checked={v.certify} onChange={(e) => setV({ ...v, certify: e.target.checked })} />{' '}
        {usPerson
          ? 'Under penalties of perjury, I certify that the number shown is my correct taxpayer identification number, that I am not subject to backup withholding, and that I am a US citizen or other US person.'
          : 'Under penalties of perjury, I certify that I am the beneficial owner of the income, that I am not a US person, and that the information on this form is true, correct and complete.'}
      </label>
      <label className="f">
        Signature: type your legal name
        <input value={v.signatureName} onChange={set('signatureName')} required maxLength={200} />
      </label>
      {error && <p className="banner bad">{error}</p>}
      <div className="row">
        <button className="btn primary" type="submit" disabled={busy}>
          Sign and submit
        </button>
        <button className="btn" type="button" onClick={() => setUsPerson(me.country === 'US' ? true : null)}>
          {usPerson ? 'Not a US person?' : 'Back'}
        </button>
        <button className="btn link" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
