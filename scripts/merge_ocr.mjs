// Gộp discord-export/ocr/dayN.json vào discord-export/ocr-results.json (idempotent).
import fs from 'fs';
import path from 'path';

const root = path.resolve('discord-export');
const file = path.join(root, 'ocr-results.json');
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const dir = path.join(root, 'ocr');

let n = 0;
for (const f of fs.readdirSync(dir)) {
  const m = f.match(/^day(\d+)\.json$/);
  if (!m) continue;
  const day = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  raw[`day${m[1]}`] = day;
  n++;
}
raw.meta = { ...(raw.meta || {}), lastUpdated: new Date().toISOString(), latestDay: n };
fs.writeFileSync(file, JSON.stringify(raw, null, 1));
const days = Object.keys(raw).filter((k) => /^day\d+$/.test(k)).map((k) => +k.slice(3)).sort((a, b) => a - b);
console.log(`merged ${n} file; ocr-results có day${days[0]}..day${days.at(-1)} (${days.length} ngày)`);
