import { mkdir, writeFile } from 'node:fs/promises';
import type { APIRequestContext, Page } from 'playwright';
import type { LottoTicket, PensionTicket } from '../../core/random-picks.ts';
import { loginForHistory } from './history-login.ts';
import { runPurchaseBatch, type PurchaseProduct } from './purchase-run.ts';
import { buyLottoOnScreen, buyPensionOnScreen, selectPensionTicket, type PensionSelection } from './purchase-screen.ts';
import { withPurchaseWindow } from './purchase-window.ts';
import { createBrowserSession, createHistorySession } from './session.ts';

interface BrowserInput {
  username: string;
  password: string;
  week: string;
  lottoTickets: LottoTicket[];
  pensionTickets: PensionTicket[];
}

export interface BrowserArtifacts {
  diagnosticsPath: string;
}

export class BrowserDhlotteryProvider {
  async smoke(input: BrowserInput, beforeScreens?: (request: APIRequestContext) => Promise<void>): Promise<BrowserArtifacts> {
    return runBrowserFlow('smoke', input, async ({ request, openPage }) => {
      if (beforeScreens) await beforeScreens(request);
      const details = [`mode=smoke`, `week=${input.week}`];
      const products = requestedProducts(input);
      if (products.length === 0) return { details };
      const page = await openPage();
      for (const product of products) {
        await withPurchaseWindow(page, product, async () => undefined).catch((error) => {
          throw new Error(`Could not open ${product} purchase screen: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        });
        details.push(`${product}Ready=true`);
        console.log(`Read-only ${product} purchase screen opened`);
      }
      return { details };
    });
  }

  async diagnosePensionSelection(input: BrowserInput & { pensionRound: number; pensionMode: PensionSelection['mode'] }): Promise<BrowserArtifacts> {
    return runBrowserFlow('smoke', input, async ({ openPage }) => {
      const page = await openPage();
      const selection = pensionSelection(input.pensionMode, input.pensionTickets[0]);
      await withPurchaseWindow(page, 'pension', (frame, _, checkDialog) =>
        selectPensionTicket(frame, selection, input.pensionRound, checkDialog));
      console.log(`Read-only pension ${selection.mode} selection confirmed: one ticket, KRW 1000, no submission`);
      return { details: [`mode=smoke`, `week=${input.week}`, 'pensionSelection=confirmed'] };
    });
  }

  async purchase(
    input: BrowserInput & { lottoRound: number; pensionRound: number; pensionMode: PensionSelection['mode'] },
    prepare: (request: APIRequestContext) => Promise<Pick<BrowserInput, 'lottoTickets' | 'pensionTickets'>>,
  ): Promise<BrowserArtifacts & {
    receipts: Partial<Record<PurchaseProduct, string>>;
    pensionTicket?: PensionTicket;
  }> {
    if (input.lottoTickets.length > 5 || input.pensionTickets.length > 1) {
      throw new Error('Requested purchase count exceeds the configured product limits');
    }
    return runBrowserFlow('purchase', input, async ({ request, openPage }) => {
      const selection = { ...input, ...await prepare(request) };
      const products = requestedProducts(selection);
      if (products.length === 0) return { receipts: {}, details: [`mode=live`, `week=${input.week}`, 'purchase=skipped'] };
      const page = await openPage();
      let pensionTicket: PensionTicket | undefined;
      const receipts = await runPurchaseBatch(products, (product, setStage) =>
        withPurchaseWindow(page, product, async (frame, allowConfirmation, checkDialog) => {
          if (product === 'lotto') return buyLottoOnScreen(frame, selection.lottoTickets, input.lottoRound, setStage, checkDialog);
          const confirmed = await buyPensionOnScreen(frame, pensionSelection(input.pensionMode, selection.pensionTickets[0]),
            input.pensionRound, setStage, allowConfirmation, checkDialog);
          pensionTicket = confirmed.ticket;
          return confirmed.receiptId;
        }));
      return {
        receipts,
        pensionTicket,
        details: [`mode=live`, `week=${input.week}`, ...Object.keys(receipts).map((product) => `${product}=confirmed`)],
      };
    });
  }
}

function pensionSelection(mode: PensionSelection['mode'], ticket: PensionTicket): PensionSelection {
  return mode === 'random' ? { mode, group: ticket.group } : { mode, ticket };
}

function requestedProducts(input: BrowserInput): PurchaseProduct[] {
  const products: PurchaseProduct[] = [];
  if (input.lottoTickets.length) products.push('lotto');
  if (input.pensionTickets.length) products.push('pension');
  return products;
}

async function runBrowserFlow<T extends { details: string[] }>(
  mode: 'smoke' | 'purchase',
  input: BrowserInput,
  action: (session: { request: APIRequestContext; openPage: () => Promise<Page> }) => Promise<T>,
): Promise<BrowserArtifacts & Omit<T, 'details'>> {
  await mkdir('artifacts/diagnostics', { recursive: true });
  const request = await createHistorySession({ forPurchase: true });
  let browserSession: Awaited<ReturnType<typeof createBrowserSession>> | undefined;
  const diagnosticsPath = `artifacts/diagnostics/browser-${mode}-${input.week}.txt`;

  let stage = 'authentication';
  try {
    await loginForHistory(request, input.username, input.password);
    stage = 'preflight';
    const { details, ...result } = await action({ request, openPage: async () => {
      if (browserSession) throw new Error('Purchase browser already opened');
      stage = 'browser launch';
      // Transfer the verified session after preflight, without logging in a second time.
      browserSession = await createBrowserSession(await request.storageState());
      stage = 'purchase screens';
      return browserSession.page;
    } });
    await writeDiagnostics(diagnosticsPath, details).catch(() => console.warn('Could not save purchase diagnostics'));
    return { ...result, diagnosticsPath };
  } catch (error) {
    await writeDiagnostics(diagnosticsPath, [
      `mode=${mode}`,
      `week=${input.week}`,
      `stage=${stage}`,
      `browserOpened=${Boolean(browserSession)}`,
      `error=${error instanceof Error ? error.message : String(error)}`,
    ]).catch(() => console.warn('Could not save purchase failure diagnostics'));
    throw error;
  } finally {
    if (browserSession) await browserSession.browser.close().catch(() => console.warn('Could not close purchase browser'));
    await request.dispose().catch(() => console.warn('Could not close purchase history session'));
  }
}

async function writeDiagnostics(path: string, lines: string[]): Promise<void> {
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
}
