import path from 'node:path';
import { newPage, downloadFile } from './browser.js';
import { parseStoresFile } from '../parse/stores.js';
import {
  isFullPriceFile,
  isPromoFile,
  newestByName,
  pickStore,
  branchLabel,
  storeIdFromName,
  storeNotFoundError,
} from './shared.js';

const PORTAL = 'https://shop.hazi-hinam.co.il';
const CHAIN_NAME = 'חצי חינם';

// The listing's own filter values: 1 = prices, 2 = promotions, 3 = stores.
const TYPE_PRICES = 1;
const TYPE_PROMOS = 2;
const TYPE_STORES = 3;
// Files are listed newest-first, so the branch's PriceFull surfaces early.
const MAX_PAGES = 20;

async function openPortal(page) {
  await page.goto(`${PORTAL}/Prices`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('table', { timeout: 30_000 });
}

const decode = (text) =>
  text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The file table from the listing's HTML, as readPage returns it. The page
 * is rendered on the server, so no browser is needed to read it.
 */
export function parseListing(html) {
  return html
    .split(/<tr[\s>]/i)
    .slice(1)
    .map((row) => {
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => decode(m[1]));
      const href = row.match(/href="(https:\/\/[^"]*blob\.core\.windows\.net[^"]*)"/i)?.[1];
      if (cells.length < 3 || !href) return null;
      return { storeCode: cells[1], name: cells[2], href: href.replace(/&amp;/g, '&') };
    })
    .filter(Boolean);
}

/**
 * Reads the listing straight over HTTPS, like any visitor's browser would.
 * Tried before the headless browser: GitHub's servers are a datacenter, and
 * Cloudflare in front of this portal turned the headless browser away there
 * every night from November 2026, while the same portal answers a plain
 * request from anywhere.
 */
function directLister() {
  return async (pageNumber, type) => {
    const response = await fetch(`${PORTAL}/Prices?p=${pageNumber}&t=${type}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'he-IL,he;q=0.9',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const blocked = response.headers.get('cf-mitigated') ? ' (נחסם ע"י Cloudflare)' : '';
      throw new Error(`HTTP ${response.status}${blocked}`);
    }
    return parseListing(await response.text());
  };
}

/**
 * How the file table is read: directly if the portal allows it, through the
 * headless browser if not. `page` is null on the direct route.
 */
async function openListing(browser, log) {
  const direct = directLister();
  try {
    const stores = await direct(1, TYPE_STORES);
    if (stores.length > 0) return { read: direct, page: null };
    throw new Error('הרשימה חזרה ריקה');
  } catch (error) {
    log?.(`${CHAIN_NAME}: קריאה ישירה נכשלה (${error.message}) — עובר לדפדפן`);
  }
  const page = await newPage(browser);
  try {
    await openPortal(page);
  } catch (error) {
    await page.close().catch(() => {});
    throw error;
  }
  return { read: (pageNumber, type) => readPage(page, pageNumber, type), page };
}

/**
 * Reads one page of the file table.
 * Columns are: date | store code | file name | type | size | download link,
 * and the link points straight at public Azure blob storage — no login.
 */
async function readPage(page, pageNumber, type) {
  return page.evaluate(
    async (p, t) => {
      const response = await fetch(`/Prices?p=${p}&t=${t}`, { credentials: 'include' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      return Array.from(doc.querySelectorAll('table tr'))
        .map((row) => {
          const cells = Array.from(row.querySelectorAll('td')).map((cell) =>
            cell.textContent.trim(),
          );
          const link = row.querySelector('a[href*="blob.core.windows.net"]');
          if (cells.length < 3 || !link) return null;
          return { storeCode: cells[1], name: cells[2], href: link.href };
        })
        .filter(Boolean);
    },
    pageNumber,
    type,
  );
}

async function resolveStores({ read, page }, cacheDir) {
  const rows = await read(1, TYPE_STORES);
  const storesRow = newestByName(rows);
  if (!storesRow) throw new Error(`לא נמצא קובץ סניפים בפורטל של ${CHAIN_NAME}`);

  const localPath = path.join(cacheDir, 'hazihinam-stores.gz');
  await downloadFile(page, storesRow.href, localPath);
  return parseStoresFile(localPath);
}

export async function listStores(browser, { cacheDir }) {
  const listing = await openListing(browser);
  try {
    // Awaited, not returned bare: the finally below would otherwise close the
    // page while this promise is still driving it.
    return await resolveStores(listing, cacheDir);
  } finally {
    await listing.page?.close();
  }
}

export async function fetchHaziHinam({ browser, city, storeOverride, cacheDir, log }) {
  log(`${CHAIN_NAME}: נפתח הפורטל`);
  const listing = await openListing(browser, log);
  const { page } = listing;
  try {
    const stores = await resolveStores(listing, cacheDir);
    const picked = pickStore(stores, city, storeOverride);
    if (!picked) throw storeNotFoundError('hazihinam', CHAIN_NAME, city);

    const { store, viaOnline, nearby } = picked;
    log(`${CHAIN_NAME}: סניף ${store.name || store.storeId}${viaOnline ? ' (משלוחים ארצי)' : nearby ? ` (אין סניף בעיר — ${nearby})` : ''}`);

    // Walk the paged listing until this branch's full catalogue turns up.
    const candidates = [];
    for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
      const rows = await listing.read(pageNumber, TYPE_PRICES);
      if (rows.length === 0) break;

      candidates.push(
        ...rows.filter(
          (row) => isFullPriceFile(row.name) && storeIdFromName(row.name) === store.storeId,
        ),
      );
      if (candidates.length > 0) break;
    }

    if (candidates.length === 0) {
      throw new Error(`לא נמצא קובץ PriceFull לסניף ${store.storeId} של ${CHAIN_NAME}`);
    }

    const newest = newestByName(candidates);
    const destination = path.join(cacheDir, `hazihinam-${store.storeId}.gz`);

    log(`${CHAIN_NAME}: מוריד ${newest.name}`);
    await downloadFile(page, newest.href, destination);

    // Promotions are a bonus; a failure here must not cost us the prices.
    let promosPath = null;
    try {
      const promoRows = [];
      for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
        const rows = await listing.read(pageNumber, TYPE_PROMOS);
        if (rows.length === 0) break;
        promoRows.push(
          ...rows.filter(
            (row) => isPromoFile(row.name) && storeIdFromName(row.name) === store.storeId,
          ),
        );
        if (promoRows.length > 0) break;
      }

      if (promoRows.length > 0) {
        promosPath = path.join(cacheDir, `hazihinam-${store.storeId}-promo.gz`);
        await downloadFile(page, newestByName(promoRows).href, promosPath);
      }
    } catch (error) {
      log(`${CHAIN_NAME}: המבצעים לא נטענו — ${error.message}`);
      promosPath = null;
    }

    return {
      pricesPath: destination,
      promosPath,
      storeId: store.storeId,
      storeName: branchLabel(store, nearby),
      // No branch in the city, so this is the chain's delivery store: the
      // catalogue has to say so, or it reads as a shop down the road.
      viaOnline,
    };
  } finally {
    await page?.close();
  }
}
