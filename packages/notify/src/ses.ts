import { createHash, createHmac } from 'node:crypto';
import type { EmailMessage, Mailer } from './index.ts';

/**
 * Amazon SES (API v2, SendEmail) with AWS Signature Version 4, using only node:crypto and fetch, so
 * there is no SDK dependency to license-check. Credentials come from the caller (in production, the
 * environment or a secrets manager); they are never logged.
 */
export interface SesOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Set when using temporary credentials (for example an IAM role). */
  sessionToken?: string;
  /** A verified SES identity, for example "Caspally Pay <pay@caspally.example>". */
  from: string;
  /** Optional SES configuration set, for bounce and complaint tracking. */
  configurationSet?: string;
  /** For tests. */
  fetch?: typeof fetch;
  now?: () => Date;
}

const sha256 = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

/** The SigV4 signing key for a date (YYYYMMDD), region and service. */
export function signingKey(secretAccessKey: string, date: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
}

/**
 * Signs a request with SigV4 and returns the headers to send. Exported so the signing can be checked
 * on its own.
 */
export function signRequest(opts: { method: string; url: URL; body: string; region: string; service: string; accessKeyId: string; secretAccessKey: string; sessionToken?: string; now: Date; extraHeaders?: Record<string, string>; contentHashHeader?: boolean }): Record<string, string> {
  const amzDate = opts.now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20261220T153000Z
  const date = amzDate.slice(0, 8);
  const payloadHash = sha256(opts.body);
  const headers: Record<string, string> = {
    host: opts.url.host,
    'x-amz-date': amzDate,
    ...(opts.contentHashHeader === false ? {} : { 'x-amz-content-sha256': payloadHash }),
    ...Object.fromEntries(Object.entries(opts.extraHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
  if (opts.sessionToken) headers['x-amz-security-token'] = opts.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((k) => `${k}:${String(headers[k]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...opts.url.searchParams.entries()]
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)])
    .sort(([a], [b]) => (a as string).localeCompare(b as string))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [opts.method, opts.url.pathname || '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(opts.secretAccessKey, date, opts.region, opts.service)).update(stringToSign, 'utf8').digest('hex');
  const { host: _host, ...rest } = headers;
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export function sesMailer(opts: SesOptions): Mailer {
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(opts.region)) throw new Error(`"${opts.region}" is not an AWS region.`);
  const doFetch = opts.fetch ?? fetch;
  const url = new URL(`https://email.${opts.region}.amazonaws.com/v2/email/outbound-emails`);
  return {
    async send(m: EmailMessage) {
      const body = JSON.stringify({
        FromEmailAddress: opts.from,
        Destination: { ToAddresses: [m.to] },
        Content: { Simple: { Subject: { Data: m.subject, Charset: 'UTF-8' }, Body: { Text: { Data: m.text, Charset: 'UTF-8' } } } },
        ...(opts.configurationSet ? { ConfigurationSetName: opts.configurationSet } : {}),
      });
      const headers = signRequest({
        method: 'POST',
        url,
        body,
        region: opts.region,
        service: 'ses',
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        ...(opts.sessionToken ? { sessionToken: opts.sessionToken } : {}),
        now: opts.now?.() ?? new Date(),
        extraHeaders: { 'content-type': 'application/json' },
      });
      const res = await doFetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        // SES explains refusals (unverified sender, sandbox, throttling) in the body; keep it short.
        const text = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`SES refused the email (${res.status}): ${text}`);
      }
    },
  };
}

/**
 * The mailer for this environment: SES when CASPALLY_SES_REGION and CASPALLY_EMAIL_FROM are set (credentials
 * from the standard AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN variables),
 * otherwise null so the caller falls back to the development outbox file.
 */
export function sesMailerFromEnv(env: NodeJS.ProcessEnv): Mailer | null {
  const region = env.CASPALLY_SES_REGION;
  const from = env.CASPALLY_EMAIL_FROM;
  if (!region || !from) return null;
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error('CASPALLY_SES_REGION is set, but AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not.');
  return sesMailer({
    region,
    from,
    accessKeyId,
    secretAccessKey,
    ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
    ...(env.CASPALLY_SES_CONFIGURATION_SET ? { configurationSet: env.CASPALLY_SES_CONFIGURATION_SET } : {}),
  });
}
