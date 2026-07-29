import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function get(url) {
  return new Promise((res, rej) => {
    https
      .get(
        url,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept-Language': 'en-IN,en;q=0.9',
          },
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => res({ status: r.statusCode, body: Buffer.concat(chunks), headers: r.headers }));
        }
      )
      .on('error', rej);
  });
}

const htmlRes = await get('https://www.amazon.in/dp/B071VM44Q2');
const html = htmlRes.body.toString('utf8');
console.log('page status', htmlRes.status, 'bytes', html.length);

const idRe = /images\/I\/([A-Za-z0-9+_-]{8,})\./g;
const ids = new Set();
let m;
while ((m = idRe.exec(html))) {
  const id = m[1].replace(/\._.*$/, '');
  if (!/^R1/i.test(id)) ids.add(id);
}
console.log('unique image ids:', [...ids].slice(0, 30).join(', '));

const hiRes = [];
const hiRe = /"hiRes":"(https:[^"]+)"/g;
while ((m = hiRe.exec(html))) hiRes.push(m[1].replace(/\\u002F/g, '/'));
const uniqHi = [...new Set(hiRes)];
console.log('hiRes urls:', uniqHi.length);
for (const u of uniqHi.slice(0, 10)) console.log(' ', u);

const outDir = path.join(__dirname, '../data/tmp-wheat-1kg');
fs.mkdirSync(outDir, { recursive: true });

const targets = uniqHi.slice(0, 8);
for (const url of targets) {
  const idMatch = url.match(/\/images\/I\/([A-Za-z0-9+_-]+)/i);
  const id = idMatch ? idMatch[1].replace(/\._.*$/, '') : 'img';
  const jpgUrl = url.replace(/\.webp(\?|$)/i, '.jpg$1').replace(/\._[^.]+_\./, '._UX1500_.');
  try {
    const img = await get(jpgUrl);
    if (img.status >= 300 && img.headers.location) {
      const redirected = await get(img.headers.location);
      fs.writeFileSync(path.join(outDir, `${id}.jpg`), redirected.body);
      console.log('saved', id, redirected.body.length);
    } else {
      fs.writeFileSync(path.join(outDir, `${id}.jpg`), img.body);
      console.log('saved', id, img.status, img.body.length);
    }
  } catch (e) {
    console.warn('fail', id, e.message);
  }
}

console.log('done →', outDir);
