import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium, errors } from 'playwright';
import { buyLottoOnScreen, buyPensionOnScreen, type PensionSelection } from '../src/providers/dhlottery/purchase-screen.ts';
import { runPurchaseBatch } from '../src/providers/dhlottery/purchase-run.ts';
import { openPurchaseIntro, withPurchaseWindow } from '../src/providers/dhlottery/purchase-window.ts';
import { createBrowserSession, createHistorySession } from '../src/providers/dhlottery/session.ts';

const numbers = [1, 3, 5, 7, 9, 11];
const ticket = { group: 1, number: '012345' };
const autoTicket = { group: 1, number: '987654' };

test('pension intro retries navigation timeouts before clicking any purchase control', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeouts: number[] = [];
  const opened = openPurchaseIntro({ goto: async (url, { timeout }) => {
    assert.equal(url, 'https://www.dhlottery.co.kr/pt720/intro');
    timeouts.push(timeout);
    if (timeouts.length === 1) throw new errors.TimeoutError('page.goto: Timeout 20000ms exceeded.');
    if (timeouts.length === 2) return { ok: () => false, status: () => 503 };
    return { ok: () => true, status: () => 200 };
  } }, 'pension', () => undefined);
  for (const backoff of [1000, 4000]) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(backoff);
  }
  await opened;
  assert.deepEqual(timeouts, [20000, 35000, 45000]);
});

test('purchase intro never retries site dialogs or permanent HTTP failures', async () => {
  let calls = 0;
  const page = { goto: async () => {
    calls += 1;
    return { ok: () => false, status: () => 403 };
  } };
  await assert.rejects(openPurchaseIntro(page, 'lotto', () => undefined), /HTTP 403/);
  assert.equal(calls, 1);
  await assert.rejects(openPurchaseIntro(page, 'lotto', () => { throw new Error('Site message: unavailable'); }), /Site message/);
  assert.equal(calls, 1);
});

test('authenticated HTTP cookies and user agent are carried into checkout without a second login', {
  skip: process.env.RUN_PURCHASE_FIXTURES !== '1', timeout: 30000,
}, async () => {
  let loginAgent: string | undefined;
  let loginCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      loginCalls += 1;
      loginAgent = req.headers['user-agent'];
      res.setHeader('Set-Cookie', 'fixture-session=verified; Path=/; HttpOnly');
      res.end('Logged in');
    } else if (req.url === '/checkout') {
      const authenticated = req.headers.cookie?.includes('fixture-session=verified') && req.headers['user-agent'] === loginAgent;
      res.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'text/plain' });
      res.end(authenticated ? 'Authenticated' : 'Unauthorized');
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const request = await createHistorySession({ forPurchase: true });
  try {
    assert.equal((await request.get(`${origin}/login`)).status(), 200);
    const executablePath = process.env.PURCHASE_FIXTURE_CHROME;
    const session = await createBrowserSession(await request.storageState(), executablePath ? { executablePath } : { channel: 'chrome' });
    try {
      assert.equal((await session.page.goto(`${origin}/checkout`))?.status(), 200);
      assert.equal(await session.page.locator('body').innerText(), 'Authenticated');
      assert.equal(loginCalls, 1);
    } finally {
      await session.browser.close();
    }
  } finally {
    await request.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function lottoFixture(): string {
  return `<meta charset="utf-8">
    <span id="curRound">1250</span><span id="payAmt">0</span>
    <div id="checkNumGroup">${numbers.map((n) => `<input type="checkbox" id="check645num${n}" name="check645num" value="${n}"><label for="check645num${n}">${n}</label>`).join('')}</div>
    <button id="btnSelectNum" onclick="selectTicket()">Select</button>
    ${Array.from('ABCDE', (slot) => Array.from({ length: 6 }, (_, i) => `<span id="num${i}${slot}"></span>`).join('')).join('')}
    <button id="btnBuy" onclick="document.querySelector('#popupLayerConfirm').hidden = false">Confirm</button>
    <div id="popupLayerConfirm" hidden><input type="button" value="확인" onclick="submitFixture()"></div>
    <div id="popupLayerAlert" hidden></div>
    <div id="report" hidden><span id="barCode1">fixture-lotto</span><span id="buyRound">제 1250회</span><span id="nBuyAmount">1,000</span>
      <ul id="reportRow"><li><div class="nums">${numbers.map((number) => `<span>${number}</span>`).join('')}</div></li></ul></div>
    <script>
      function selectTicket() {
        Array.from(document.querySelectorAll('input:checked')).forEach((input,i) => {
          document.querySelector('#num' + i + 'A').textContent = input.value;
          input.checked = false;
        });
        document.querySelector('#payAmt').textContent = '1,000';
      }
      async function submitFixture() {
        await recordFixtureSubmission('lotto');
        document.querySelector('#popupLayerConfirm').hidden = true;
        document.querySelector('#report').hidden = false;
      }
    </script>`;
}

function pensionFixture(outcome: 'closed' | 'number-only' | 'success' | 'wrong-price' | 'low-balance' | 'sold-out' | 'automatic-all'): string {
  return `<meta charset="utf-8">
    <input id="ROUND" type="hidden" value="341"><input id="classnum" type="hidden">
    <button class="jogroup num1" onclick="document.querySelector('#classnum').value='1'">1</button>
    <input id="selnum" type="hidden"><input id="auto_process" type="hidden"><input id="set_type" type="hidden"><input id="buytype" type="hidden">
    <button class="lotto720_btn_auto_number" onclick="chooseAuto()">Auto</button>
    ${Array.from({ length: 6 }, (_, i) => `<input id="num${i + 1}" type="hidden">`).join('')}
    <div class="lotto720_select_number_wrapper">${Array.from(ticket.number, (digit) => `<button class="numsgroup num${digit}" onclick="choose('${digit}')">${digit}</button>`).join('')}</div>
    <form id="frm"><input name="BUY_NO" type="hidden"><input name="BUY_CNT" type="hidden"><input id="curpay" type="hidden"></form>
    <button class="lotto720_btn_confirm_number" onclick="verify()">Verify</button>
    <div id="lotto720_popup_recomand" hidden>Already sold</div>
    <button class="lotto720_btn_pay" onclick="prepare()">Confirm</button>
    <div id="lotto720_popup_confirm" hidden><button class="btn_blue" onclick="submitFixture()">Submit</button></div>
    <input id="orderNo" type="hidden">
    <div id="lotto720_popup_pay" hidden><span class="orderNo">fixture-pension</span><span class="saleCnt">1</span><span class="failCnt">0</span>
      <ul class="saleTicket"><li><span>1조</span>012345</li></ul></div>
    <script>
      const scenario = ${JSON.stringify(outcome)};
      let digits = '';
      function choose(value) {
        if (scenario === 'closed') { alert('Fixture session ended'); parent.close(); return; }
        digits += value;
        document.querySelector('#num' + digits.length).value = value;
      }
      function chooseAuto() {
        digits = '${autoTicket.number}';
        document.querySelector('#selnum').value = digits;
        document.querySelector('#set_type').value = scenario === 'automatic-all' ? 'SA' : 'S';
        document.querySelector('#buytype').value = 'A';
        document.querySelector('#auto_process').value = 'Y';
      }
      function verify() {
        if (scenario === 'sold-out') { document.querySelector('#lotto720_popup_recomand').hidden = false; return; }
        document.querySelector('[name=BUY_NO]').value = '1' + digits;
        document.querySelector('[name=BUY_CNT]').value = '1';
        document.querySelector('#curpay').value = scenario === 'wrong-price' ? '2000' : '1000';
      }
      function prepare() {
        if (scenario === 'low-balance') { alert('보유중인 예치금을 확인해 주세요'); return; }
        if (confirm('모든조 구매 안내. 정말 구매하시겠습니까?')) document.querySelector('#lotto720_popup_confirm').hidden = false;
      }
      async function submitFixture() {
        await recordFixtureSubmission('pension');
        document.querySelector('#orderNo').value = 'created-only';
        if (scenario === 'number-only') { parent.close(); return; }
        document.querySelector('.saleTicket li').textContent = '1조' + digits;
        document.querySelector('#lotto720_popup_pay').hidden = false;
      }
    </script>`;
}

test('purchase browser fixtures isolate both windows and never treat an order number as a receipt', {
  skip: process.env.RUN_PURCHASE_FIXTURES !== '1', timeout: 45000,
}, async () => {
  const executablePath = process.env.PURCHASE_FIXTURE_CHROME;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const submissions: string[] = [];
    let outcome: Parameters<typeof pensionFixture>[0] = 'success';
    await context.exposeBinding('recordFixtureSubmission', (_, product: string) => { submissions.push(product); });
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET' || url.origin !== 'https://www.dhlottery.co.kr') return route.abort();
      const product = url.pathname.includes('pt720') ? 'pt720' : 'lt645';
      let body: string;
      if (url.pathname === `/${product}/intro`) {
        const button = product === 'pt720' ? 'btnBuyPt720' : 'btnBuyLt645';
        body = `<button id="${button}" onclick="window.open('/${product}/fixture-popup', 'fixture')">Open</button>`;
      } else if (url.pathname === `/${product}/fixture-popup`) {
        body = `<iframe id="ifrm_tab" src="/${product}/fixture-frame"></iframe>`;
      } else if (url.pathname === `/${product}/fixture-frame`) {
        body = product === 'pt720' ? pensionFixture(outcome) : lottoFixture();
      } else {
        return route.abort();
      }
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });

    const page = await context.newPage();
    let actualTicket: typeof ticket | undefined;
    const run = (selection: PensionSelection = { mode: 'fixed', ticket }) => runPurchaseBatch(['lotto', 'pension'], (product, stage) =>
      withPurchaseWindow(page, product, async (frame, allow, check) => {
        if (product === 'lotto') return buyLottoOnScreen(frame, [numbers], 1250, stage, check);
        const confirmed = await buyPensionOnScreen(frame, selection, 341, stage, allow, check);
        actualTicket = confirmed.ticket;
        return confirmed.receiptId;
      }));
    assert.deepEqual(await run(), { lotto: 'fixture-lotto', pension: 'fixture-pension' });
    assert.deepEqual(submissions.splice(0), ['lotto', 'pension']);
    assert.deepEqual(actualTicket, ticket);
    assert.equal(context.pages().length, 1);

    assert.deepEqual(await run({ mode: 'random', group: 1 }), { lotto: 'fixture-lotto', pension: 'fixture-pension' });
    assert.deepEqual(actualTicket, autoTicket);
    assert.deepEqual(submissions.splice(0), ['lotto', 'pension']);

    outcome = 'automatic-all';
    await assert.rejects(run({ mode: 'random', group: 1 }), /automatic selection did not return a valid single ticket/);
    assert.deepEqual(submissions.splice(0), ['lotto']);

    outcome = 'sold-out';
    await assert.rejects(run(), /number is already sold; no recommended number will be selected/);
    assert.deepEqual(submissions.splice(0), ['lotto']);

    outcome = 'closed';
    await assert.rejects(run(), /stage=selection lotto=confirmed pension=not-submitted.*Fixture session ended/);
    assert.deepEqual(submissions.splice(0), ['lotto']);

    outcome = 'number-only';
    await assert.rejects(run(), /lotto=confirmed pension=unconfirmed/);
    assert.deepEqual(submissions.splice(0), ['lotto', 'pension']);

    outcome = 'wrong-price';
    await assert.rejects(run(), /lotto=confirmed pension=not-submitted.*amount was not verified/);
    assert.deepEqual(submissions.splice(0), ['lotto']);

    outcome = 'low-balance';
    await assert.rejects(run(), /stage=confirmation lotto=confirmed pension=not-submitted.*예치금을 확인해 주세요/);
    assert.deepEqual(submissions, ['lotto']);
  } finally {
    await browser.close();
  }
});
