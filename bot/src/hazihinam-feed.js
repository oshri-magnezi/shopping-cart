// Writes Hazi Hinam's current file list to a JSON file.
//
// Run on a machine in Israel (see scripts/hazihinam-feed.ps1): the portal
// answers Israeli addresses only, so the nightly job on GitHub's servers
// cannot read the list itself. The list is a few kilobytes of file names and
// links; the files themselves are downloaded by the nightly job.
//
//   node src/hazihinam-feed.js <output.json>
import { writeFile } from 'node:fs/promises';
import { readListing, TYPE_PRICES, TYPE_PROMOS, TYPE_STORES } from './fetch/hazihinam.js';

const output = process.argv[2];
if (!output) {
  console.error('usage: node src/hazihinam-feed.js <output.json>');
  process.exit(2);
}

const rows = {};
for (const type of [TYPE_STORES, TYPE_PRICES, TYPE_PROMOS]) rows[type] = await readListing(type);

// An empty list would only replace a good one with nothing.
if (rows[TYPE_STORES].length === 0 || rows[TYPE_PRICES].length === 0) {
  console.error('The portal returned an empty list; nothing written.');
  process.exit(1);
}

await writeFile(output, JSON.stringify({ fetchedAt: new Date().toISOString(), rows }));
console.log(
  `${rows[TYPE_STORES].length} store files, ${rows[TYPE_PRICES].length} price files, ` +
    `${rows[TYPE_PROMOS].length} promotion files.`,
);
