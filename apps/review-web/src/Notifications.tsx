import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Inbox, type Preference } from './api.ts';
import { when } from './format.ts';

/** The bell in the header: unread count, the latest notifications, and mark-as-read. */
export function Bell({ portal }: { portal: boolean }) {
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setInbox(await api.inbox(portal));
    } catch {
      /* the bell stays quiet if notifications cannot load */
    }
  }, [portal]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !panel.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const readAll = async () => {
    await api.markRead(portal, 'all');
    await load();
  };
  const openItem = async (id: string, link: string | null) => {
    await api.markRead(portal, [id]).catch(() => undefined);
    if (link) window.location.hash = link.replace(/^#/, '');
    setOpen(false);
    void load();
  };

  const unread = inbox?.unread ?? 0;
  return (
    <div className="bellwrap" ref={panel}>
      <button className="btn plain bell" aria-expanded={open} aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} onClick={() => setOpen((o) => !o)}>
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="bellpanel card" role="dialog" aria-label="Notifications">
          <div className="spread">
            <b>Notifications</b>
            {unread > 0 && (
              <button className="btn link" onClick={() => void readAll()}>
                Mark all read
              </button>
            )}
          </div>
          {!inbox?.items.length ? (
            <p className="note">Nothing yet. Updates on reviews, payments{portal ? ' and appeals' : ', bonuses and appeals'} show up here.</p>
          ) : (
            <ul className="notes">
              {inbox.items.map((n) => (
                <li key={n.id}>
                  <button className={`noteitem${n.read ? '' : ' unread'}`} onClick={() => void openItem(n.id, n.link)}>
                    <span className="t">{n.title}</span>
                    <span className="b">{n.body}</span>
                    <span className="w">{when(n.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

const EMAIL_LABELS = { immediate: 'Email right away', digest: 'Daily digest', off: 'No email' } as const;

/** Email settings for each kind of notification. Notifications always appear in the app. */
export function EmailSettings({ portal, say }: { portal: boolean; say: (msg: string) => void }) {
  const [prefs, setPrefs] = useState<Preference[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.prefs(portal).then(setPrefs, (e: Error) => setError(e.message));
  }, [portal]);

  const change = async (kind: string, email: string) => {
    try {
      setPrefs(await api.setPrefs(portal, [{ kind, email }]));
      say('Email setting saved');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (error) return <p className="error">{error}</p>;
  if (!prefs) return <p className="note">Loading…</p>;
  return (
    <div className="stack">
      <p className="note">Everything always shows under the bell. Choose which updates are also emailed.</p>
      {prefs.map((p) => (
        <label key={p.kind} className="prefrow">
          <span>{p.label}</span>
          <select value={p.email} onChange={(e) => void change(p.kind, e.target.value)}>
            {(Object.keys(EMAIL_LABELS) as Array<keyof typeof EMAIL_LABELS>).map((k) => (
              <option key={k} value={k}>
                {EMAIL_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
      ))}
    </div>
  );
}
