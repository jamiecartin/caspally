import { skip } from './clock.ts';
import type { Answer, Request, Skip, Start } from './messages.ts';

/** The server's code, filled in by build.ts. */
declare const SERVER: string;

/** Starts the demo's server and sends it every /api request the app makes. Returns a way to skip time ahead. */
export async function connect(): Promise<(ms: number) => Promise<void>> {
  const worker = new Worker(URL.createObjectURL(new Blob([SERVER], { type: 'text/javascript' })));
  const waiting = new Map<number, (a: Answer) => void>();
  worker.onmessage = ({ data }: MessageEvent<Answer>) => {
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  const ask = (id: number, message: Start | Request | Skip) =>
    new Promise<Answer>((resolve) => {
      waiting.set(id, resolve);
      worker.postMessage(message);
    });

  const file = (id: string) => document.getElementById(id)!.textContent!;
  const started = await ask(0, { wasm: file('pglite-wasm'), data: file('pglite-data'), portalUrl: location.href.split(/[?#]/)[0]! });
  if (started.status !== 200) throw new Error('The server did not start.');

  let lastId = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const path = input instanceof Request ? input.url : String(input);
    if (!path.startsWith('/api/')) return realFetch(input, init);
    const id = ++lastId;
    const a = await ask(id, { id, path, method: init?.method ?? 'GET', headers: init?.headers as Record<string, string>, ...(init?.body ? { body: String(init.body) } : {}) });
    return new Response(a.body, { status: a.status, headers: { 'content-type': a.type } });
  };

  return async (ms) => {
    skip(ms);
    const id = ++lastId;
    await ask(id, { id, skip: ms });
  };
}
