// Fetch tin nhắn + ảnh của các thread ngày AC11 về discord-export/dayN/.
// Dùng: node scripts/fetch_threads.mjs 68 94
import fs from 'fs';
import path from 'path';

const CHANNEL_ID = '1541493820242264256';
const TOKEN = process.env.DISCORD_TOKEN || fs.readFileSync(new URL('../.env', import.meta.url), 'utf8')
  .match(/^DISCORD_TOKEN=(.+)$/m)?.[1].trim();
const H = { Authorization: `Bot ${TOKEN}`, 'User-Agent': 'DiscordBot (hermes-fetch,1.0)' };

const api = async (u) => {
  const r = await fetch(u, { headers: H });
  if (!r.ok) throw new Error(`${r.status} ${u}`);
  return r.json();
};

async function threadIds() {
  const out = {};
  const g = await api(`https://discord.com/api/v10/guilds/867268399687663616/threads/active`);
  const all = g.threads.filter((t) => t.parent_id === CHANNEL_ID);
  let url = `https://discord.com/api/v10/channels/${CHANNEL_ID}/threads/archived/public?limit=100`;
  while (url) {
    const d = await api(url);
    all.push(...d.threads);
    if (!d.has_more || !d.threads.length) break;
    url = `https://discord.com/api/v10/channels/${CHANNEL_ID}/threads/archived/public?limit=100&before=${d.threads.at(-1).thread_metadata.archive_timestamp}`;
  }
  for (const t of all) {
    const m = t.name.match(/^D(\d+)-/);
    if (m) out[Number(m[1])] = { id: t.id, name: t.name };
  }
  return out;
}

async function messages(id) {
  const out = [];
  let before = null;
  for (;;) {
    const b = await api(`https://discord.com/api/v10/channels/${id}/messages?limit=100${before ? `&before=${before}` : ''}`);
    out.push(...b);
    if (b.length < 100) break;
    before = b.at(-1).id;
  }
  return out.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
}

const [from, to] = process.argv.slice(2).map(Number);
const ids = await threadIds();
let files = 0;
for (let day = from; day <= to; day++) {
  const t = ids[day];
  if (!t) { console.log(`D${day}: KHONG CO THREAD`); continue; }
  const dir = path.join('discord-export', `day${day}`);
  const imgDir = path.join(dir, 'images');
  fs.mkdirSync(imgDir, { recursive: true });
  const msgs = await messages(t.id);
  let got = 0;
  for (const m of msgs) {
    for (const [i, a] of (m.attachments || []).entries()) {
      if (!a.content_type?.startsWith('image')) continue;
      const ext = path.extname(a.filename) || '.png';
      const f = path.join(imgDir, `${m.id}_${i}${ext}`);
      if (fs.existsSync(f)) continue;
      const r = await fetch(a.url);
      fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
      got++; files++;
    }
  }
  const slim = msgs.map((m) => ({
    id: m.id, author: m.author.username, authorId: m.author.id, content: m.content, timestamp: m.timestamp,
    attachments: (m.attachments || []).map((a) => ({ url: a.url, filename: a.filename, contentType: a.content_type })),
  }));
  fs.writeFileSync(path.join(dir, 'chat.json'), JSON.stringify(slim, null, 1));
  console.log(`${t.name}: ${msgs.length} tin, ${got} ảnh mới`);
}
console.log(`Xong. Tổng ảnh tải mới: ${files}`);
