import { chromium, request, type APIRequestContext, type Browser, type BrowserContext, type LaunchOptions, type Page } from 'playwright';

const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const CONTEXT_OPTIONS = {
  viewport: { width: 1440, height: 1024 },
  locale: 'ko-KR',
  timezoneId: 'Asia/Seoul',
  userAgent: DESKTOP_USER_AGENT,
};

export async function createHistorySession({ forPurchase = false } = {}): Promise<APIRequestContext> {
  return request.newContext({
    extraHTTPHeaders: { 'Accept-Language': 'ko-KR,ko;q=0.9' },
    ...(forPurchase ? { userAgent: DESKTOP_USER_AGENT } : {}),
  });
}

export async function createBrowserSession(
  storageState?: Awaited<ReturnType<APIRequestContext['storageState']>>,
  launchOptions: Pick<LaunchOptions, 'channel' | 'executablePath'> = { channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL },
): Promise<{ browser: Browser; context: BrowserContext; page: Page }> {
  const browser = await chromium.launch({ headless: true, ...launchOptions });
  try {
    const context = await browser.newContext({ ...CONTEXT_OPTIONS, storageState });
    const page = await context.newPage();
    return { browser, context, page };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}
