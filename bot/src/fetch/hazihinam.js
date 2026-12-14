import path from 'node:path';
import { downloadFile } from './browser.js';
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
export const TYPE_PRICES = 1;
export const TYPE_PROMOS = 2;
export const TYPE_STORES = 3;
// A day's listing runs to three or four pages; this is only a backstop.
const MAX_PAGES = 15;
// A file list from the home machine older than this is not used.
const FEED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

const decode = (text) =>
  text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The file table from the listing's HTML: date | store code | file name |
 * type | size | link, the link pointing at public Azure blob storage. The page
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

const isoDay = (date) => date.toISOString().slice(0, 10);

async function getListingPage(query) {
  const response = await fetch(`${PORTAL}/Prices?${query}`, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'he-IL,he;q=0.9',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const blocked = response.headers.get('cf-mitigated') ? ', נחסם ע"י Cloudflare' : '';
    throw new Error(`HTTP ${response.status}${blocked}`);
  }
  return parseListing(await response.text());
}

/**
 * Every file of one type listed for today and yesterday.
 *
 * The date matters: without one the portal shows only its newest fifteen
 * files and no further pages, so a branch whose file was not among them
 * looked as if it had published nothing.
 */
export async function readListing(type, now = new Date()) {
  const rows = new Map();
  for (const day of [now, new Date(now.getTime() - 24 * 60 * 60 * 1000)]) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const found = await getListingPage(`d=${isoDay(day)}&t=${type}&p=${page}`);
      if (found.length === 0) break;
      for (const row of found) rows.set(row.name, row);
    }
  }
  return [...rows.values()];
}

/**
 * The file list a machine in Israel published (scripts/hazihinam-feed.ps1).
 * The portal answers Israeli addresses only, so GitHub's servers cannot read
 * the list themselves; the files it points at are on Azure and download from
 * anywhere.
 */
async function readFeed(feedUrl, now = Date.now()) {
  const response = await fetch(feedUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`רשימת הקבצים מהבית לא נמצאה (HTTP ${response.status})`);
  const feed = await response.json();
  const age = now - Date.parse(feed.fetchedAt);
  if (!(age >= 0 && age <= FEED_MAX_AGE_MS)) {
    throw new Error(`רשימת הקבצים מהבית ישנה (${feed.fetchedAt})`);
  }
  return feed;
}

/** Reads the listing from the portal, or failing that from the home feed. */
async function openListing(feedUrl, log) {
  try {
    const stores = await readListing(TYPE_STORES);
    if (stores.length === 0) throw new Error('הרשימה חזרה ריקה');
    return { stores, read: (type) => readListing(type) };
  } catch (error) {
    if (!feedUrl) throw error;
    log?.(`${CHAIN_NAME}: הפורטל לא ענה (${error.message}) — משתמש ברשימה מהבית`);
  }
  const feed = await readFeed(feedUrl);
  log?.(`${CHAIN_NAME}: רשימה מהבית מ-${feed.fetchedAt}`);
  return { stores: feed.rows[TYPE_STORES] ?? [], read: async (type) => feed.rows[type] ?? [] };
}

async function resolveStores(listing, cacheDir) {
  const storesRow = newestByName(listing.stores);
  if (!storesRow) throw new Error(`לא נמצא קובץ סניפים בפורטל של ${CHAIN_NAME}`);

  const localPath = path.join(cacheDir, 'hazihinam-stores.gz');
  await downloadFile(null, storesRow.href, localPath);
  return parseStoresFile(localPath);
}

export async function listStores(browser, { cacheDir, feedUrl }) {
  return resolveStores(await openListing(feedUrl), cacheDir);
}

export async function fetchHaziHinam({ feedUrl, city, storeOverride, cacheDir, log }) {
  log(`${CHAIN_NAME}: נפתח הפורטל`);
  const listing = await openListing(feedUrl, log);
  const stores = await resolveStores(listing, cacheDir);
  const picked = pickStore(stores, city, storeOverride);
  if (!picked) throw storeNotFoundError('hazihinam', CHAIN_NAME, city);

  const { store, viaOnline, nearby } = picked;
  log(`${CHAIN_NAME}: סניף ${store.name || store.storeId}${viaOnline ? ' (משלוחים ארצי)' : nearby ? ` (אין סניף בעיר — ${nearby})` : ''}`);

  const ofStore = (rows, isWanted) =>
    rows.filter((row) => isWanted(row.name) && storeIdFromName(row.name) === store.storeId);

  const newest = newestByName(ofStore(await listing.read(TYPE_PRICES), isFullPriceFile));
  if (!newest) {
    throw new Error(`לא נמצא קובץ PriceFull לסניף ${store.storeId} של ${CHAIN_NAME}`);
  }
  const destination = path.join(cacheDir, `hazihinam-${store.storeId}.gz`);
  log(`${CHAIN_NAME}: מוריד ${newest.name}`);
  await downloadFile(null, newest.href, destination);

  // Promotions are a bonus; a failure here must not cost us the prices.
  let promosPath = null;
  try {
    const promo = newestByName(ofStore(await listing.read(TYPE_PROMOS), isPromoFile));
    if (promo) {
      promosPath = path.join(cacheDir, `hazihinam-${store.storeId}-promo.gz`);
      await downloadFile(null, promo.href, promosPath);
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
}
