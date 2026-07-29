const short = process.argv[2] || 'https://amzn.in/d/06esBKz0';
const headers = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-IN,en;q=0.9',
};

const res = await fetch(short, { headers, redirect: 'follow' });
const html = await res.text();
console.log('final URL:', res.url, 'status', res.status);
console.log('html len', html.length);

const title =
  html.match(/id="productTitle"[^>]*>\s*([^<]+)/)?.[1]?.trim() ||
  html.match(/<title>([^<]+)/)?.[1];
console.log('title:', (title || '').slice(0, 140));

const asin =
  res.url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1] ||
  html.match(/"asin"\s*:\s*"([A-Z0-9]{10})"/)?.[1] ||
  html.match(/data-asin="([A-Z0-9]{10})"/)?.[1];
console.log('asin:', asin);

/** @type {{ id: string, url: string, src: string }[]} */
const images = [];
const seen = new Set();
const add = (u, src) => {
  if (!u || !u.includes('media-amazon.com/images/I/')) return;
  const id = u.match(/\/images\/I\/([A-Za-z0-9+_-]+)/)?.[1]?.replace(/\..*$/, '');
  if (!id || seen.has(id)) return;
  seen.add(id);
  images.push({ id, url: u.replace(/\\u002F/g, '/'), src });
};

let m;
const hiResRe = /"hiRes"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/g;
while ((m = hiResRe.exec(html))) add(m[1].replace(/\\u002F/g, '/'), 'hiRes');

const largeRe = /"large"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/g;
while ((m = largeRe.exec(html))) add(m[1].replace(/\\u002F/g, '/'), 'large');

const landing =
  html.match(/data-old-hires="(https:[^"]+)"/)?.[1] ||
  html.match(/id="landingImage"[^>]*src="([^"]+)"/)?.[1];
if (landing) add(landing, 'landing');

// Also catch dynamic image block variants
const dynRe = /https:\/\/m\.media-amazon\.com\/images\/I\/([A-Za-z0-9+_-]+)[^"'\s]*/g;
const dynSeen = new Set(seen);
/** @type {string[]} */
const extraIds = [];
while ((m = dynRe.exec(html)) && extraIds.length < 40) {
  const id = m[1];
  if (dynSeen.has(id)) continue;
  // skip tiny icons / sprites by checking nearby size hints later
  if (id.length < 8) continue;
  dynSeen.add(id);
  extraIds.push(id);
}

console.log('\n=== Gallery images (hiRes/large, same as extension scrape) ===');
console.log('count:', images.length);
for (const [i, img] of images.entries()) {
  console.log(String(i + 1).padStart(2), img.src.padEnd(7), img.id, '→', `https://m.media-amazon.com/images/I/${img.id}._UX1500_.jpg`);
}

if (images.length === 0) {
  console.log('\nNo hiRes/large found — sample extra image IDs from HTML:', extraIds.slice(0, 20));
  console.log('html head:', html.slice(0, 400).replace(/\s+/g, ' '));
}

// Probe known IDs from prior Mad Angles (B07RQKHTCK) debugging if this ASIN matches
if (asin === 'B07RQKHTCK') {
  const known = ['71lzv7YikvL', '41ZPkDgL0NL', '31hkRYDVzNL', '313TopjrPaL'];
  const { default: sharp } = await import('sharp');
  console.log('\n=== Known pack slides from prior runs (CDN still live?) ===');
  for (const id of known) {
    for (const tag of ['UX1500', 'SL1500']) {
      const url = `https://m.media-amazon.com/images/I/${id}._${tag}_.jpg`;
      const r = await fetch(url);
      if (!r.ok) {
        console.log(id, tag, r.status);
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      const m = await sharp(buf).metadata();
      console.log(id, tag, `${m.width}x${m.height}`, buf.length);
    }
  }
}
