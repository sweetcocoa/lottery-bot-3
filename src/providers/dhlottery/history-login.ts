import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import timers from 'node:timers/promises';
import type { APIResponse } from 'playwright';

export const HISTORY_ORIGIN = 'https://www.dhlottery.co.kr';
const LOGIN_SUBMISSION_TIMEOUT_MS = 30000;
const READ_TIMEOUTS_MS = [15000, 30000, 45000, 45000];
const READ_BACKOFF_MS = [1000, 4000, 10000];

type HistoryResponse = Pick<APIResponse, 'dispose' | 'headers' | 'json' | 'ok' | 'status' | 'text'>;
type ReadOptions = { maxRedirects?: number; headers?: Record<string, string> };
interface HistoryRequest {
  get(url: string, options: ReadOptions & { timeout: number }): Promise<HistoryResponse>;
  post(url: string, options: {
    form: Record<string, string>;
    headers: Record<string, string>;
    timeout: number;
    maxRedirects: number;
  }): Promise<HistoryResponse>;
}

function transientConnectionReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const message = error.message.split('\n', 1)[0];
  if (error.name === 'TimeoutError' || /\bTimeout \d+ms exceeded\b/i.test(message)) return 'timeout';
  // Only report known network error codes, never request details or credentials.
  return message.match(/\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EPIPE|ENETUNREACH|EHOSTUNREACH)\b/i)?.[0].toUpperCase();
}

export async function getHistoryPage(
  request: Pick<HistoryRequest, 'get'>,
  path: string,
  stage: string,
  options: ReadOptions = {},
): Promise<HistoryResponse> {
  const started = Date.now();
  for (const [index, timeout] of READ_TIMEOUTS_MS.entries()) {
    const attempt = index + 1;
    const attemptLabel = `${attempt}/${READ_TIMEOUTS_MS.length}`;
    let response: HistoryResponse | undefined;
    let reason = 'request failed';
    try {
      response = await request.get(`${HISTORY_ORIGIN}${path}`, { ...options, timeout });
    } catch (error) {
      const transient = transientConnectionReason(error);
      if (!transient) {
        throw new Error(`Dhlottery ${stage} failed (attempt ${attemptLabel}): request failed`);
      }
      reason = transient;
    }
    if (response) {
      const status = response.status();
      if (![408, 502, 503, 504].includes(status)) return response;
      await response.dispose();
      reason = `HTTP ${status}`;
    }
    const elapsed = Math.round((Date.now() - started) / 1000);
    const backoff = READ_BACKOFF_MS[index];
    if (backoff === undefined) {
      throw new Error(`Dhlottery ${stage} failed (attempt ${attemptLabel}, elapsed ${elapsed}s): ${reason}`);
    }
    console.warn(`Dhlottery ${stage}: ${reason} (attempt ${attemptLabel}, elapsed ${elapsed}s); retrying in ${backoff / 1000}s`);
    await timers.setTimeout(backoff);
  }
  throw new Error(`Dhlottery ${stage} exhausted its read attempts`);
}

interface RsaModulusResponse {
  data?: { rsaModulus?: string; publicExponent?: string };
}

function encodeRsa(value: string, modulus: string, exponent: string): string {
  if (!/^[0-9a-f]+$/i.test(modulus) || !/^[0-9a-f]+$/i.test(exponent)) {
    throw new Error('Dhlottery returned an invalid login encryption key');
  }
  const toBase64Url = (hex: string) => Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url');
  const key = createPublicKey({
    key: { kty: 'RSA', n: toBase64Url(modulus), e: toBase64Url(exponent) },
    format: 'jwk',
  });
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(value, 'utf8')).toString('hex');
}

export async function loginForHistory(request: HistoryRequest, username: string, password: string): Promise<void> {
  const loginPage = await getHistoryPage(request, '/login', 'history login page');
  if (!loginPage.ok() || !((await loginPage.text()).includes('id="loginForm"'))) {
    throw new Error(`Dhlottery login page unavailable (status=${loginPage.status()})`);
  }

  const keyResponse = await getHistoryPage(request, '/login/selectRsaModulus.do', 'history login key');
  if (!keyResponse.ok()) throw new Error(`Dhlottery login key request failed (status=${keyResponse.status()})`);
  const keyData = (await keyResponse.json() as RsaModulusResponse).data;
  if (!keyData?.rsaModulus || !keyData.publicExponent) {
    throw new Error('Dhlottery login key response is incomplete');
  }

  const form = {
    userId: encodeRsa(username, keyData.rsaModulus, keyData.publicExponent),
    userPswdEncn: encodeRsa(password, keyData.rsaModulus, keyData.publicExponent),
    inpUserId: username,
  };
  let loginResponse: HistoryResponse;
  try {
    loginResponse = await request.post(`${HISTORY_ORIGIN}/login/securityLoginCheck.do`, {
      form,
      maxRedirects: 0,
      headers: { origin: HISTORY_ORIGIN, referer: `${HISTORY_ORIGIN}/login` },
      timeout: LOGIN_SUBMISSION_TIMEOUT_MS,
    });
  } catch (error) {
    // Playwright can include request details in its errors. Keep the login form out of diagnostics.
    const reason = transientConnectionReason(error) ?? 'request failed';
    throw new Error(`Dhlottery history login submission failed: ${reason}`);
  }
  const location = loginResponse.headers().location ?? '';
  if (location.includes('/mbrsrvc/ExpryPswdNoti')) {
    throw new Error('Dhlottery password has expired. Update DHLOTTERY_PASSWORD after changing it on the site.');
  }
  if (loginResponse.status() >= 400) {
    throw new Error(`Dhlottery login request failed (status=${loginResponse.status()})`);
  }

  const ledger = await getHistoryPage(request, '/mypage/mylotteryledger', 'history session verification', {
    maxRedirects: 0,
  });
  if (ledger.status() !== 200 || !(await ledger.text()).includes('MyLotteryledgerM')) {
    const loginRedirect = location ? new URL(location, HISTORY_ORIGIN).pathname : 'none';
    const ledgerRedirect = ledger.headers().location ? new URL(ledger.headers().location, HISTORY_ORIGIN).pathname : 'none';
    const loginBody = await loginResponse.text();
    const errorCode = loginBody.match(/const errorCode = '([\w-]{0,40})'/)?.[1] || 'none';
    const rawMessage = loginBody.match(/const errorMessage = '([^']{0,200})'/)?.[1] || 'none';
    const errorMessage = rawMessage.replaceAll(username, '[redacted]').replaceAll(password, '[redacted]');
    throw new Error(`Dhlottery login did not establish an authenticated purchase-history session (loginStatus=${loginResponse.status()}, loginRedirect=${loginRedirect}, errorCode=${errorCode}, errorMessage=${errorMessage}, ledgerStatus=${ledger.status()}, ledgerRedirect=${ledgerRedirect})`);
  }
}
