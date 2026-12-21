import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { evaluateLiveBuyDecision, runBuyCommand } from '../src/commands/buy.ts';
import { BrowserDhlotteryProvider } from '../src/providers/dhlottery/browser.ts';
import { TelegramClient } from '../src/providers/telegram/client.ts';

test('buy dry-run writes a simulated purchase record', async () => {
  await rm('artifacts/purchase-record.json', { force: true });
  await runBuyCommand({
    mode: 'dry-run',
    provider: 'mock',
    targetWeek: '2026-W10',
    seed: 'buy-test-dry-run',
  });

  const raw = await readFile('artifacts/purchase-record.json', 'utf8');
  const record = JSON.parse(raw);
  assert.equal(record.mode, 'dry-run');
  assert.equal(record.lotto.status, 'simulated');
  assert.equal(record.pension.status, 'simulated');
});

test('buy smoke does not persist a purchase record', async () => {
  await rm('artifacts/purchase-record.json', { force: true });
  await rm('artifacts/diagnostics/mock-purchase-2026-W11.txt', { force: true });

  await runBuyCommand({
    mode: 'smoke',
    provider: 'mock',
    targetWeek: '2026-W11',
    seed: 'buy-test-smoke',
  });

  await assert.rejects(access('artifacts/purchase-record.json', constants.F_OK));
  const diagnostics = await readFile('artifacts/diagnostics/mock-purchase-2026-W11.txt', 'utf8');
  assert.match(diagnostics, /mode=smoke/);
});

test('buy dry-run can target only lotto', async () => {
  await rm('artifacts/purchase-record.json', { force: true });
  await runBuyCommand({
    mode: 'dry-run',
    product: 'lotto',
    provider: 'mock',
    targetWeek: '2026-W12',
    seed: 'buy-test-lotto-only',
  });

  const raw = await readFile('artifacts/purchase-record.json', 'utf8');
  const record = JSON.parse(raw);
  assert.equal(record.lotto.status, 'simulated');
  assert.ok(record.lotto.count >= 1);
  assert.equal(record.pension.status, 'skipped');
  assert.equal(record.pension.count, 0);
});

test('live-check decision skips only unsettled requested products', () => {
  const decision = evaluateLiveBuyDecision({
    product: 'all',
    requestedLotto: true,
    requestedPension: true,
    unsettled: {
      lottoUnsettled: true,
      pensionUnsettled: false,
      lottoRound: 1214,
      pensionRound: 306,
    },
  });

  assert.equal(decision.lottoShouldBuy, false);
  assert.equal(decision.pensionShouldBuy, true);
  assert.match(decision.lottoReason, /skipped\(unsettled round 1214\)/);
  assert.equal(decision.pensionReason, 'pension=would-buy');
});

test('live-check decision respects product targeting', () => {
  const decision = evaluateLiveBuyDecision({
    product: 'pension',
    requestedLotto: false,
    requestedPension: true,
    unsettled: {
      lottoUnsettled: true,
      pensionUnsettled: true,
      lottoRound: 1214,
      pensionRound: 306,
    },
  });

  assert.equal(decision.lottoShouldBuy, false);
  assert.equal(decision.pensionShouldBuy, false);
  assert.equal(decision.lottoReason, 'lotto=not-requested');
  assert.match(decision.pensionReason, /skipped\(unsettled round 306\)/);
});
test('read-only buy modes cannot enter the browser purchase flow', async () => {
  await assert.rejects(runBuyCommand({ mode: 'live-check', force: true }), /live-check cannot use force/);
  await assert.rejects(runBuyCommand({ mode: 'dry-run', provider: 'browser' }), /dry-run must use the mock provider/);
  await assert.rejects(runBuyCommand({ mode: 'live', provider: 'mock' }), /Live modes cannot use the mock provider/);
});

test('live purchase records and notifies the confirmed automatic pension ticket, not the simulated pick', async (t) => {
  const actualTicket = { group: 5, number: '123456' };
  const username = process.env.DHLOTTERY_USERNAME;
  const password = process.env.DHLOTTERY_PASSWORD;
  process.env.DHLOTTERY_USERNAME = 'fixture-user';
  process.env.DHLOTTERY_PASSWORD = 'fixture-password';
  const purchase = t.mock.method(BrowserDhlotteryProvider.prototype, 'purchase', async (input) => {
    assert.equal(input.pensionMode, 'random');
    assert.notDeepEqual(input.pensionTickets[0], actualTicket);
    return { receipts: { pension: 'fixture-receipt' }, pensionTicket: actualTicket, diagnosticsPath: '' };
  });
  const notify = t.mock.method(TelegramClient.prototype, 'send', async (_message: string) => undefined);
  try {
    const record = await runBuyCommand({ mode: 'live', product: 'pension', targetWeek: '2026-W12', seed: 'fixture-auto' });
    assert.ok(record);
    assert.deepEqual(record.pension.tickets, [actualTicket]);
    assert.equal(record.pension.count, 1);
    assert.equal(record.pension.receiptId, 'fixture-receipt');
    assert.equal(purchase.mock.callCount(), 1);
    assert.match(notify.mock.calls[0].arguments[0], /123456/);
  } finally {
    if (username === undefined) delete process.env.DHLOTTERY_USERNAME;
    else process.env.DHLOTTERY_USERNAME = username;
    if (password === undefined) delete process.env.DHLOTTERY_PASSWORD;
    else process.env.DHLOTTERY_PASSWORD = password;
  }
});
