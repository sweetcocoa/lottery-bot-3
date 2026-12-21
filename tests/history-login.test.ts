import test from 'node:test';
import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { getHistoryPage, loginForHistory } from '../src/providers/dhlottery/history-login.ts';

function response(status: number, body: unknown, location?: string) {
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    text: async () => String(body),
    json: async () => body,
    headers: (): Record<string, string> => location ? { location } : {},
    dispose: async () => undefined,
  };
}

test('history reads survive more than two transient failures with bounded backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeouts: number[] = [];
  let disposed = false;
  const busy = { ...response(503, ''), dispose: async () => { disposed = true; } };
  const request = {
    get: async (_url: string, { timeout }: { timeout: number }) => {
      timeouts.push(timeout);
      if (timeouts.length === 1) throw new Error('apiRequestContext.get: Timeout 15000ms exceeded.');
      if (timeouts.length === 2) throw new Error('apiRequestContext.get: connect ETIMEDOUT');
      if (timeouts.length === 3) return busy;
      return response(200, 'ok');
    },
  };
  const read = getHistoryPage(request, '/login', 'history login page');
  for (const backoff of [1000, 4000, 10000]) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(backoff);
  }
  assert.equal((await read).status(), 200);
  assert.deepEqual(timeouts, [15000, 30000, 45000, 45000]);
  assert.equal(disposed, true);
});

test('history reads stop after four transient failures without leaking request details', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const read = getHistoryPage({ get: async () => {
    calls += 1;
    throw new Error('apiRequestContext.get: ECONNRESET\nCookie: private');
  } }, '/login', 'history login page');
  const rejection = assert.rejects(read, (error: Error) => {
    assert.match(error.message, /attempt 4\/4.*ECONNRESET/);
    assert.doesNotMatch(error.message, /Cookie|private/);
    return true;
  });
  for (const backoff of [1000, 4000, 10000]) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(backoff);
  }
  await rejection;
  assert.equal(calls, 4);
});

test('history reads do not retry permanent or unclassified failures', async () => {
  let calls = 0;
  const denied = await getHistoryPage({ get: async () => {
    calls += 1;
    return response(403, 'denied');
  } }, '/login', 'history login page');
  assert.equal(denied.status(), 403);
  assert.equal(calls, 1);
  await assert.rejects(getHistoryPage({ get: async () => {
    calls += 1;
    throw new Error('request disposed');
  } }, '/login', 'history login page'), /attempt 1\/4.*request failed/);
  assert.equal(calls, 2);
});

test('login verifies the authenticated session even when the redirect is still under /login', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const seen: string[] = [];
  let loginPageCalls = 0;
  const request = {
    get: async (url: string) => {
      seen.push(url);
      if (url.endsWith('/login')) {
        loginPageCalls += 1;
        if (loginPageCalls === 1) throw new Error('apiRequestContext.get: Timeout 15000ms exceeded.');
        return response(200, '<form id="loginForm">');
      }
      if (url.endsWith('/login/selectRsaModulus.do')) return response(200, {
        data: {
          rsaModulus: Buffer.from(jwk.n!, 'base64url').toString('hex'),
          publicExponent: Buffer.from(jwk.e!, 'base64url').toString('hex'),
        },
      });
      return response(200, 'MyLotteryledgerM');
    },
    post: async (url: string, options: { form: Record<string, string>; headers: Record<string, string> }) => {
      seen.push(url);
      assert.equal(options.headers.referer, 'https://www.dhlottery.co.kr/login');
      assert.equal(options.form.inpUserId, 'test-user');
      const decrypt = (value: string) => privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(value, 'hex')).toString();
      assert.equal(decrypt(options.form.userId), 'test-user');
      assert.equal(decrypt(options.form.userPswdEncn), 'test-password');
      return response(302, '', '/login/loginSuccess.do?returnUrl=/main');
    },
  };

  await loginForHistory(request, 'test-user', 'test-password');
  assert.equal(loginPageCalls, 2);
  assert.equal(seen.length, 5);
  assert.match(seen.at(-1)!, /mylotteryledger$/);
});

test('history login never replays or leaks the submitted form after a timeout', async () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  let submissions = 0;
  const request = {
    get: async (url: string) => url.endsWith('/login')
      ? response(200, '<form id="loginForm">')
      : response(200, { data: {
        rsaModulus: Buffer.from(jwk.n!, 'base64url').toString('hex'),
        publicExponent: Buffer.from(jwk.e!, 'base64url').toString('hex'),
      } }),
    post: async () => {
      submissions += 1;
      throw new Error('apiRequestContext.post: Timeout 15000ms exceeded.\nform=private');
    },
  };
  await assert.rejects(loginForHistory(request, 'user', 'password'), (error: Error) => {
    assert.match(error.message, /submission failed: timeout/);
    assert.doesNotMatch(error.message, /form=private/);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(submissions, 1);
});

test('history login rejects an unauthenticated ledger response', async () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const request = {
    get: async (url: string) => url.endsWith('/login')
      ? response(200, '<form id="loginForm">')
      : url.endsWith('selectRsaModulus.do')
        ? response(200, { data: {
          rsaModulus: Buffer.from(jwk.n!, 'base64url').toString('hex'),
          publicExponent: Buffer.from(jwk.e!, 'base64url').toString('hex'),
        } })
        : response(302, '', '/login'),
    post: async () => response(302, '', '/login'),
  };
  await assert.rejects(loginForHistory(request, 'user', 'password'), /did not establish an authenticated/);
});
