import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseListing } from '../src/fetch/hazihinam.js';

const row = (code, name) => `
  <tr>
    <td style="direction:ltr;"><span>13-12-2026</span> <span>23:44</span></td>
    <td>
      ${code}
    </td>
    <td>${name}</td>
    <td>&#x5DE;&#x5D7;&#x5D9;&#x5E8;&#x5D9;&#x5DD;</td>
    <td><a href="https://hazihinamprod01.blob.core.windows.net/regulatories/${name}">הורדה</a></td>
  </tr>`;

describe('parseListing', () => {
  it('reads the file table the portal renders', () => {
    const html = `<table><tr><th>תאריך</th><th>קוד חנות</th></tr>${row('204', 'Price7290700100008-000-204-20261213-234308.gz')}${row('103', 'PriceFull7290700100008-000-103-20261213-221403.gz')}</table>`;
    assert.deepEqual(parseListing(html), [
      {
        storeCode: '204',
        name: 'Price7290700100008-000-204-20261213-234308.gz',
        href: 'https://hazihinamprod01.blob.core.windows.net/regulatories/Price7290700100008-000-204-20261213-234308.gz',
      },
      {
        storeCode: '103',
        name: 'PriceFull7290700100008-000-103-20261213-221403.gz',
        href: 'https://hazihinamprod01.blob.core.windows.net/regulatories/PriceFull7290700100008-000-103-20261213-221403.gz',
      },
    ]);
  });

  it('returns nothing for a page that is not the listing', () => {
    assert.deepEqual(parseListing('<html><title>Just a moment...</title></html>'), []);
  });
});
