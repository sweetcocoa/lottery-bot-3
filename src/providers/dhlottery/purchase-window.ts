import timers from 'node:timers/promises';
import { errors, type Dialog, type Frame, type Page, type Response } from 'playwright';
import type { PurchaseProduct } from './purchase-run.ts';

const PRODUCT_SCREEN = {
  lotto: { intro: 'lt645', buyButton: '#btnBuyLt645', ready: '#btnSelectNum' },
  pension: { intro: 'pt720', buyButton: '#btnBuyPt720', ready: '.jogroup.num1' },
};
const INTRO_TIMEOUTS_MS = [20000, 35000, 45000];
const INTRO_BACKOFF_MS = [1000, 4000];

type IntroPage = {
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<Pick<Response, 'ok' | 'status'> | null>;
};

export async function openPurchaseIntro(page: IntroPage, product: PurchaseProduct, checkDialog: () => void): Promise<void> {
  const url = `https://www.dhlottery.co.kr/${PRODUCT_SCREEN[product].intro}/intro`;
  for (const [index, timeout] of INTRO_TIMEOUTS_MS.entries()) {
    checkDialog();
    let reason = 'navigation failed';
    let response: Awaited<ReturnType<IntroPage['goto']>> | undefined;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    } catch (error) {
      checkDialog();
      const code = error instanceof Error ? error.message.split('\n', 1)[0].match(/net::ERR_(?:TIMED_OUT|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_REFUSED|NETWORK_CHANGED)/)?.[0] : undefined;
      if (!(error instanceof errors.TimeoutError) && !code) throw error;
      reason = code ?? 'navigation timeout';
    }
    checkDialog();
    if (response !== undefined) {
      if (response?.ok()) return;
      const status = response?.status();
      if (status === undefined || ![408, 502, 503, 504].includes(status)) {
        throw new Error(`Product page returned HTTP ${status ?? 'unknown'}`);
      }
      reason = `HTTP ${status}`;
    }
    const backoff = INTRO_BACKOFF_MS[index];
    const attempt = `${index + 1}/${INTRO_TIMEOUTS_MS.length}`;
    if (backoff === undefined) throw new Error(`${product} intro navigation failed (attempt ${attempt}): ${reason}`);
    console.warn(`${product} intro: ${reason} (attempt ${attempt}); retrying in ${backoff / 1000}s`);
    await timers.setTimeout(backoff);
  }
  throw new Error(`${product} intro navigation exhausted its attempts`);
}

export async function withPurchaseWindow<T>(
  parent: Page,
  product: PurchaseProduct,
  use: (frame: Frame, allowPensionConfirmation: (allow: boolean) => void, checkDialog: () => void) => Promise<T>,
): Promise<T> {
  const context = parent.context();
  const config = PRODUCT_SCREEN[product];
  const observed = new Set<Page>();
  let popup: Page | undefined;
  let unexpectedDialog: string | undefined;
  let allowPensionConfirmation = false;
  const onDialog = async (dialog: Dialog) => {
    const message = dialog.message().replace(/\s+/g, ' ').trim().slice(0, 300);
    if (allowPensionConfirmation && product === 'pension' && dialog.type() === 'confirm'
      && message.includes('모든조 구매') && message.includes('정말 구매하시겠습니까?')) {
      allowPensionConfirmation = false;
      await dialog.accept().catch(() => undefined);
      return;
    }
    unexpectedDialog ??= message || 'Site displayed an unexpected dialog';
    await dialog.dismiss().catch(() => undefined);
  };
  const observe = (page: Page) => {
    if (observed.has(page)) return;
    observed.add(page);
    page.on('dialog', onDialog);
  };
  const checkDialog = () => {
    if (unexpectedDialog) throw new Error(`Site message: ${unexpectedDialog}`);
  };
  observe(parent);
  context.on('page', observe);
  try {
    await openPurchaseIntro(parent, product, checkDialog);
    [popup] = await Promise.all([
      parent.waitForEvent('popup', { timeout: 15000 }),
      parent.locator(config.buyButton).click({ timeout: 10000 }),
    ]);
    const iframe = await popup.waitForSelector('#ifrm_tab', { state: 'attached', timeout: 15000 });
    const frame = await iframe?.contentFrame();
    if (!frame) throw new Error('Purchase window did not contain the game frame');
    await frame.locator(config.ready).waitFor({ state: 'visible', timeout: 15000 });
    checkDialog();
    return await use(frame, (allow) => { allowPensionConfirmation = allow; }, checkDialog);
  } catch (error) {
    if (unexpectedDialog && !(error instanceof Error && error.message.includes(unexpectedDialog))) {
      const reason = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
      throw new Error(`Site message: ${unexpectedDialog}; ${reason}`, { cause: error });
    }
    throw error;
  } finally {
    if (popup && !popup.isClosed()) await popup.close().catch(() => console.warn('Could not close purchase window'));
    context.off('page', observe);
    for (const page of observed) page.off('dialog', onDialog);
  }
}
