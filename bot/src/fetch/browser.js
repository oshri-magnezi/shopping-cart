import { writeFile } from 'node:fs/promises';
import puppeteer from 'puppeteer';
import { isTransient, withRetries } from '../retry.js';

export const NAV_TIMEOUT = 30_000;

export async function launchBrowser(headless) {
  return puppeteer.launch({
    headless,
    args: ['--lang=he-IL', '--no-sandbox', '--disable-dev-shm-usage'],
    defaultViewport: { width: 1280, height: 900 },
  });
}

export async function newPage(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'he-IL,he;q=0.9' });
  // Headless Chrome names itself "HeadlessChrome", which sites behind
  // Cloudflare are quick to turn away. It is the same browser either way.
  // `browser` may be a browser context (each lane has one), which has no
  // user agent of its own; its browser does.
  const owner = typeof browser.userAgent === 'function' ? browser : browser.browser();
  await page.setUserAgent((await owner.userAgent()).replace('HeadlessChrome', 'Chrome'));
  return page;
}

/**
 * Downloads a price file.
 *
 * Same-origin files go through the page so the session cookie rides along —
 * Cerberus serves nothing to an anonymous request. Cross-origin ones (e.g.
 * Shufersal's signed Azure blob links) would be blocked by CORS inside the
 * page, but they are public, so Node fetches them directly.
 */
export async function downloadFile(page, url, destPath) {
  const sameOrigin = page !== null && new URL(url).origin === new URL(page.url()).origin;

  // These files are tens of megabytes over a connection the portal is in no
  // hurry to keep open, so a dropped socket part-way through is ordinary. One
  // more go costs seconds; losing it costs the chain its place in the night's
  // comparison. A 404 is not retried — the file really is not there.
  const buffer = await withRetries(
    async () => {
      const bytes = sameOrigin
        ? Buffer.from(
            await page.evaluate(async (target) => {
              const response = await fetch(target, { credentials: 'include' });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return Array.from(new Uint8Array(await response.arrayBuffer()));
            }, url),
          )
        : await fetchDirect(url);

      // Checked inside the retry on purpose: a truncated-to-nothing response is
      // exactly the transient failure worth another attempt.
      if (bytes.length === 0) throw new Error('הקובץ שהתקבל ריק');
      return bytes;
    },
    { attempts: 3, delayMs: 1_500, shouldRetry: isTransient },
  );

  await writeFile(destPath, buffer);
  return destPath;
}

async function fetchDirect(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`ההורדה נכשלה עם HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Reads every <select> on the page as {index, options:[{value,text}]}. */
export async function readSelects(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('select')).map((select, index) => ({
      index,
      id: select.id || null,
      name: select.getAttribute('name') || null,
      options: Array.from(select.options).map((option) => ({
        value: option.value,
        text: (option.textContent || '').trim(),
      })),
    })),
  );
}

/** Selects an option by value and fires the events frameworks listen for. */
export async function selectOption(page, selectIndex, value) {
  await page.evaluate(
    (index, val) => {
      const select = document.querySelectorAll('select')[index];
      select.value = val;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    },
    selectIndex,
    value,
  );
}
