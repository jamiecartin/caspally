import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { sesMailer, sesMailerFromEnv, signingKey, signRequest } from '../src/index.ts';

// Published AWS Signature Version 4 examples (AWS documentation and the SigV4 test suite).
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

describe('AWS Signature Version 4', () => {
  test('derives the documented signing key', () => {
    assert.equal(signingKey(SECRET, '20120215', 'us-east-1', 'iam').toString('hex'), 'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
  });

  test('matches the SigV4 test suite "get-vanilla" signature', () => {
    const h = signRequest({
      method: 'GET',
      url: new URL('https://example.amazonaws.com/'),
      body: '',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: SECRET,
      now: new Date('2015-08-30T12:36:00Z'),
      contentHashHeader: false,
    });
    assert.equal(
      h.authorization,
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });
});

describe('SES mailer', () => {
  test('posts a signed SendEmail request and reports refusals', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let status = 200;
    const fakeFetch = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(status === 200 ? '{"MessageId":"m-1"}' : 'Email address is not verified.', { status });
    }) as unknown as typeof fetch;
    const mailer = sesMailer({ region: 'us-west-2', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: SECRET, sessionToken: 'tok', from: 'Caspally Pay <pay@example.com>', configurationSet: 'caspally', fetch: fakeFetch, now: () => new Date('2026-12-20T15:30:00Z') });
    await mailer.send({ to: 'ava@example.com', subject: 'Your payment is approved', text: 'Hello' });
    const call = calls[0];
    assert.equal(call?.url, 'https://email.us-west-2.amazonaws.com/v2/email/outbound-emails');
    const headers = call?.init.headers as Record<string, string>;
    assert.match(headers.authorization ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261220\/us-west-2\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    assert.equal(headers['x-amz-security-token'], 'tok');
    const body = JSON.parse(String(call?.init.body));
    assert.deepEqual(body.Destination, { ToAddresses: ['ava@example.com'] });
    assert.equal(body.Content.Simple.Subject.Data, 'Your payment is approved');
    assert.equal(body.ConfigurationSetName, 'caspally');

    status = 400;
    await assert.rejects(mailer.send({ to: 'x@example.com', subject: 's', text: 't' }), /SES refused the email \(400\): Email address is not verified/);
  });

  test('is configured from the environment, or not at all', () => {
    assert.equal(sesMailerFromEnv({}), null);
    assert.throws(() => sesMailerFromEnv({ CASPALLY_SES_REGION: 'us-east-1', CASPALLY_EMAIL_FROM: 'pay@example.com' }), /AWS_ACCESS_KEY_ID/);
    assert.ok(sesMailerFromEnv({ CASPALLY_SES_REGION: 'us-east-1', CASPALLY_EMAIL_FROM: 'pay@example.com', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }));
    assert.throws(() => sesMailer({ region: 'nowhere', accessKeyId: 'a', secretAccessKey: 'b', from: 'x' }), /not an AWS region/);
  });
});
