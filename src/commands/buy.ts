import { loadConfig } from '../config/schema.ts';
import { getWeekContext } from '../core/draw-calendar.ts';
import { savePurchaseRecord, type PurchaseRecord } from '../core/purchase-record.ts';
import { resolveLottoTickets, resolvePensionTickets } from '../core/random-picks.ts';
import { BrowserDhlotteryProvider } from '../providers/dhlottery/browser.ts';
import { DhlotteryHistoryProvider, readUnsettledPurchasePresence, type UnsettledPurchasePresence } from '../providers/dhlottery/history.ts';
import { MockDhlotteryProvider } from '../providers/dhlottery/mock.ts';
import { TelegramClient } from '../providers/telegram/client.ts';

export interface BuyOptions {
  mode: 'dry-run' | 'smoke' | 'live' | 'live-check';
  product?: 'all' | 'lotto' | 'pension';
  provider?: 'mock' | 'browser';
  force?: boolean;
  seed?: string;
  targetWeek?: string;
}

export interface LiveBuyDecision {
  lottoShouldBuy: boolean;
  pensionShouldBuy: boolean;
  lottoReason: string;
  pensionReason: string;
}

export async function runBuyCommand(options: BuyOptions): Promise<PurchaseRecord | void> {
  if (options.mode === 'live-check' && options.force) {
    throw new Error('live-check cannot use force; it must not enter the purchase flow');
  }
  if (options.mode === 'dry-run' && options.provider === 'browser') {
    throw new Error('dry-run must use the mock provider; browser purchases require live mode');
  }
  if ((options.mode === 'live' || options.mode === 'live-check') && options.provider === 'mock') {
    throw new Error('Live modes cannot use the mock provider');
  }
  const config = await loadConfig();
  const week = getWeekContext(new Date(), options.targetWeek);
  const seed = options.seed ?? `${week.week}:${options.mode}`;
  const product = options.product ?? 'all';
  const lottoTickets = product === 'pension' ? [] : resolveLottoTickets(config.lotto, seed);
  const pensionTickets = product === 'lotto' ? [] : resolvePensionTickets(config.pension, seed);
  let recordLottoTickets = lottoTickets;
  let recordPensionTickets = pensionTickets;
  let lottoStatus: 'purchased' | 'simulated' | 'skipped' = lottoTickets.length > 0 ? (options.mode === 'live' ? 'purchased' : 'simulated') : 'skipped';
  let pensionStatus: 'purchased' | 'simulated' | 'skipped' = pensionTickets.length > 0 ? (options.mode === 'live' ? 'purchased' : 'simulated') : 'skipped';
  const provider = options.provider ?? (options.mode === 'dry-run' ? 'mock' : 'browser');
  const telegram = new TelegramClient();

  let receipts: { lotto?: string; pension?: string };
  if (provider === 'mock') {
    const mock = new MockDhlotteryProvider();
    const result = await mock.purchase({ mode: options.mode, week: week.week, lottoTickets, pensionTickets });
    receipts = { lotto: lottoTickets.length ? result.receiptId : undefined, pension: pensionTickets.length ? result.receiptId : undefined };
    if (options.mode === 'smoke') {
      await telegram.send(`${config.notifications.live_prefix} [SMOKE] buy readiness check completed for ${week.week}\n${result.diagnosticsPath}`);
      return;
    }
  } else {
    const username = process.env.DHLOTTERY_USERNAME;
    const password = process.env.DHLOTTERY_PASSWORD;
    if (!username || !password) {
      throw new Error('DHLOTTERY_USERNAME and DHLOTTERY_PASSWORD are required for browser provider');
    }
    const checks = { checkLotto: lottoTickets.length > 0, checkPension: pensionTickets.length > 0 };
    const decide = (unsettled: UnsettledPurchasePresence) => evaluateLiveBuyDecision({
      product, requestedLotto: checks.checkLotto, requestedPension: checks.checkPension, unsettled,
    });
    const notifyDecision = (message: string, decision: LiveBuyDecision) => telegram.send([
      `${config.notifications.live_prefix} ${message} for ${week.week}`,
      `product=${product}`,
      decision.lottoReason,
      decision.pensionReason,
    ].join('\n'));
    if (options.mode === 'live-check') {
      const unsettled = await new DhlotteryHistoryProvider().loadUnsettledPurchasePresence({ username, password, ...checks });
      await notifyDecision('[CHECK] buy decision', decide(unsettled));
      return;
    }
    const browser = new BrowserDhlotteryProvider();
    if (options.mode === 'smoke') {
      const result = await browser.smoke({ username, password, week: week.week, lottoTickets, pensionTickets });
      await telegram.send(`${config.notifications.live_prefix} [SMOKE] buy readiness check completed for ${week.week}\n${result.diagnosticsPath}`);
      return;
    }
    if (options.mode !== 'live') throw new Error('Browser purchases require live mode');
    let decision: LiveBuyDecision | undefined;
    const result = await browser.purchase({
      username,
      password,
      week: week.week,
      lottoRound: week.lottoRound,
      pensionRound: week.pensionRound,
      pensionMode: config.pension.mode,
      lottoTickets,
      pensionTickets,
    }, async (request) => {
      if (!options.force) {
        decision = decide(await readUnsettledPurchasePresence(request, checks));
        if (!decision.lottoShouldBuy) {
          recordLottoTickets = [];
          lottoStatus = 'skipped';
        }
        if (!decision.pensionShouldBuy) {
          recordPensionTickets = [];
          pensionStatus = 'skipped';
        }
      }
      return { lottoTickets: recordLottoTickets, pensionTickets: recordPensionTickets };
    });
    if (decision && !decision.lottoShouldBuy && !decision.pensionShouldBuy) {
      await notifyDecision('buy skipped', decision);
      return;
    }
    receipts = result.receipts;
    if (pensionStatus === 'purchased') {
      if (!result.pensionTicket) throw new Error('Confirmed pension ticket details are missing. Check account history before another run.');
      recordPensionTickets = [result.pensionTicket];
    }
  }

  const record = buildPurchaseRecord({
    config,
    week: week.week,
    mode: options.mode,
    receipts,
    lottoTickets: recordLottoTickets,
    pensionTickets: recordPensionTickets,
    lottoStatus,
    pensionStatus,
    lottoRound: week.lottoRound,
    pensionRound: week.pensionRound,
  });

  await savePurchaseRecord(record).catch((error) => {
    if (options.mode !== 'live') throw error;
    throw new Error('Purchase receipts were confirmed, but the local purchase record could not be saved. Check account history before another run.', { cause: error });
  });
  const prefix = options.mode === 'live' ? config.notifications.live_prefix : config.notifications.dry_run_prefix;
  await telegram.send([
    `${prefix} buy completed for ${week.week}`,
    `product=${product}`,
    `lotto=${formatLottoSummary(recordLottoTickets, lottoStatus)}`,
    `pension=${formatPensionSummary(recordPensionTickets, pensionStatus)}`,
  ].join('\n')).catch((error) => {
    if (options.mode !== 'live') throw error;
    throw new Error('Purchase receipts were confirmed and recorded, but the notification failed.', { cause: error });
  });
  return record;
}

function buildPurchaseRecord(input: {
  config: Awaited<ReturnType<typeof loadConfig>>;
  week: string;
  mode: BuyOptions['mode'];
  receipts: { lotto?: string; pension?: string };
  lottoTickets: PurchaseRecord['lotto']['tickets'];
  pensionTickets: PurchaseRecord['pension']['tickets'];
  lottoStatus: PurchaseRecord['lotto']['status'];
  pensionStatus: PurchaseRecord['pension']['status'];
  lottoRound: number;
  pensionRound: number;
}): PurchaseRecord {
  if ((input.lottoStatus === 'purchased' && !input.receipts.lotto) || (input.pensionStatus === 'purchased' && !input.receipts.pension)) {
    throw new Error('A purchase receipt was not verified. Check account history before another run.');
  }
  return {
    week: input.week,
    mode: input.mode === 'smoke' ? 'dry-run' : input.mode,
    executedAt: new Date().toISOString(),
    lotto: {
      mode: input.config.lotto.mode,
      tickets: input.lottoTickets,
      count: input.lottoTickets.length,
      drawRound: input.lottoRound,
      status: input.lottoStatus,
      receiptId: input.receipts.lotto ?? '',
    },
    pension: {
      mode: input.config.pension.mode,
      tickets: input.pensionTickets,
      count: input.pensionTickets.length,
      drawRound: input.pensionRound,
      status: input.pensionStatus,
      receiptId: input.receipts.pension ?? '',
    },
    runContext: {
      workflow: 'buy.yml',
      runner: process.env.GITHUB_ACTIONS ? 'github' : 'local',
    },
  };
}

export function evaluateLiveBuyDecision(input: {
  product: 'all' | 'lotto' | 'pension';
  requestedLotto: boolean;
  requestedPension: boolean;
  unsettled: {
    lottoUnsettled: boolean;
    pensionUnsettled: boolean;
    lottoRound: number | null;
    pensionRound: number | null;
  };
}): LiveBuyDecision {
  const lottoShouldBuy = input.requestedLotto && !input.unsettled.lottoUnsettled;
  const pensionShouldBuy = input.requestedPension && !input.unsettled.pensionUnsettled;

  return {
    lottoShouldBuy,
    pensionShouldBuy,
    lottoReason: describeDecision('lotto', input.requestedLotto, lottoShouldBuy, input.unsettled.lottoRound),
    pensionReason: describeDecision('pension', input.requestedPension, pensionShouldBuy, input.unsettled.pensionRound),
  };
}

function describeDecision(
  label: 'lotto' | 'pension',
  requested: boolean,
  shouldBuy: boolean,
  unsettledRound: number | null,
): string {
  if (!requested) {
    return `${label}=not-requested`;
  }
  if (!shouldBuy) {
    return `${label}=skipped(unsettled round ${unsettledRound ?? 'unknown'})`;
  }
  return `${label}=would-buy`;
}

function formatLottoSummary(
  tickets: PurchaseRecord['lotto']['tickets'],
  status: PurchaseRecord['lotto']['status'],
): string {
  if (status === 'skipped') {
    return 'skipped';
  }
  return tickets.map((ticket) => ticket.join('-')).join(' | ') || 'skipped';
}

function formatPensionSummary(
  tickets: PurchaseRecord['pension']['tickets'],
  status: PurchaseRecord['pension']['status'],
): string {
  if (status === 'skipped') {
    return 'skipped';
  }
  return tickets.map((ticket) => `${ticket.group}조 ${ticket.number}`).join(' | ') || 'skipped';
}
