/**
 * The demo's server, running in a background worker so the page stays responsive. It starts the real
 * API on a fresh database with the sample data and answers the requests that the page sends it.
 */
import { skip } from './clock.ts';
import { devContractorAuth, devHeaderAuth } from '@caspally/api/auth';
import { seedDevData } from '@caspally/api/seed';
import { buildServer } from '@caspally/api';
import { fromPglite, migrate, type Db } from '@caspally/db';
import { notifyReviewDecisions } from '@caspally/notify';
import { devOnboarding, devProvider, reconcile, sendDue } from '@caspally/payouts';
import { putSetting } from '@caspally/payrun';
import { PGlite } from '@electric-sql/pglite';
import type { Answer, Request, Skip, Start } from './messages.ts';
import type fastify from './shims/fastify.ts';

/** Unpacks a file that build.ts put in the page. */
function unpack(base64: string): Response {
  const packed = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')));
}

async function start({ wasm, data, portalUrl }: Start) {
  const [wasmModule, fsBundle] = await Promise.all([unpack(wasm).arrayBuffer().then((b) => WebAssembly.compile(b)), unpack(data).blob()]);
  const db = await fromPglite(new PGlite({ wasmModule, fsBundle }));
  await migrate(db);
  await seedDevData(db, '/config/projects');
  // From here on approving a run sends payouts, through stand-ins that move no money.
  await putSetting(db, 'payout_mode', 'live', 'demo');
  const app = buildServer({
    db,
    auth: devHeaderAuth(db),
    contractorAuth: devContractorAuth(db),
    onboarding: devOnboarding(),
    // No keys, so the demo refuses tax forms: nobody should type a real tax number here.
    taxKeys: null,
    portalUrl,
  }) as unknown as ReturnType<typeof fastify>;
  return { app, afterChange: jobs(db) };
}

/** What the server does on a timer: turn decisions into notifications, and send approved payouts (no money moves). */
function jobs(db: Db): () => Promise<void> {
  const providers = { paypal: devProvider('paypal'), stripe: devProvider('stripe') };
  return async () => {
    await notifyReviewDecisions(db);
    await sendDue(db, providers);
    await reconcile(db, providers, { staleMinutes: 0, pollMinutes: 0 });
  };
}

let running: ReturnType<typeof start>;

self.onmessage = async ({ data }: MessageEvent<Start | Request | Skip>) => {
  const answer = (a: Answer) => self.postMessage(a);
  try {
    if ('wasm' in data) {
      running = start(data);
      await running;
      return answer({ id: 0, status: 200, type: '', body: '' });
    }
    const { app, afterChange } = await running;
    if ('skip' in data) {
      skip(data.skip);
      await afterChange();
      return answer({ id: data.id, status: 200, type: '', body: '' });
    }
    const response = await app.handle(new URL(data.path, 'http://demo.invalid'), data);
    if (data.method !== 'GET') await afterChange();
    answer({ id: data.id, status: response.status, type: response.headers.get('content-type') ?? '', body: await response.text() });
  } catch (e) {
    console.error(e);
    answer({ id: 'id' in data ? data.id : 0, status: 500, type: 'application/json', body: JSON.stringify({ error: 'Something went wrong in the demo. Reload the page to start again.' }) });
  }
};
