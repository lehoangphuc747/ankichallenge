import type { APIRoute } from 'astro';
import nacl from 'tweetnacl';
import { InteractionType, InteractionResponseType, InteractionResponseFlags, MessageComponentTypes, ButtonStyleTypes } from 'discord-interactions';
import { getFromKV, putToKV } from '../../../utils/kv';
import { getUserByDiscordId, recordCheckinInDB, getUsersFromDB, getChallengesFromDB, getRecordsFromDB } from '../../../utils/db';
import { calculateUserStats } from '../../../utils/calculateStats.js';

function hexToUint8Array(hex: string): Uint8Array {
  const matches = hex.match(/.{1,2}/g);
  if (!matches) throw new Error('Invalid hex string');
  return new Uint8Array(matches.map((b) => Number.parseInt(b, 16)));
}

function verifyDiscordKey(rawBody: string, signature: string, timestamp: string, publicKey: string): boolean {
  try {
    const message = new TextEncoder().encode(timestamp + rawBody);
    return nacl.sign.detached.verify(
      message,
      hexToUint8Array(signature),
      hexToUint8Array(publicKey)
    );
  } catch (e) {
    console.error('[discord/interact] verifyKey error:', e);
    return false;
  }
}

export const prerender = false;

const KV_RECORDS: Record<number, string> = {
  1: 'records_08',
  2: 'records_09',
  3: 'records_10',
  4: 'records_11',
};

function jsonResponse(type: number, data: any): Response {
  return new Response(JSON.stringify({
    type,
    data,
  }), { headers: { 'Content-Type': 'application/json' } });
}

const WEBHOOK_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'DiscordBot (https://ankichallenge.pages.dev, 1.0)',
};

async function patchOriginalMessage(interaction: any, content: string, ephemeral = false, embeds?: any[]): Promise<void> {
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  const body: any = { content, components: [] }; // components: [] gỡ nút xác nhận sau khi đã bấm
  if (ephemeral) body.flags = InteractionResponseFlags.EPHEMERAL;
  if (embeds && embeds.length) body.embeds = embeds;
  await fetch(url, {
    method: 'PATCH',
    headers: WEBHOOK_HEADERS,
    body: JSON.stringify(body),
  });
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = (locals as any).runtime?.env ?? {};
    const discordPublicKey =
      env.DISCORD_PUBLIC_KEY ||
      import.meta.env.DISCORD_PUBLIC_KEY ||
      '1338d998546db898e644782be4c1d80b4bfa057553efc7aafe92a9c444857d32';
    const signature = request.headers.get('X-Signature-Ed25519') || '';
    const timestamp = request.headers.get('X-Signature-Timestamp') || '';
    const rawBody = await request.clone().text();

    const isValid = await verifyDiscordKey(rawBody, signature, timestamp, discordPublicKey);
    if (!isValid) {
      return new Response('Invalid signature', { status: 401 });
    }

    const interaction = JSON.parse(rawBody);
    const requestUrl = request.url;

    if (interaction.type === InteractionType.PING) {
      return new Response(JSON.stringify({ type: InteractionResponseType.PONG }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const commandName = interaction.data?.name;
      if (commandName === 'checkin') {
        return jsonResponse(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, checkinPrompt(interaction));
      }
      if (commandName === 'rank' || commandName === 'streak' || commandName === 'trangthai' || commandName === 'ping') {
        const ctx = (locals as any).runtime?.ctx;
        const run = async () => {
          try {
            if (commandName === 'ping') {
              await handlePing(interaction, env, requestUrl);
            } else {
              await handleRank(interaction, env, requestUrl);
            }
          } catch (error: any) {
            console.error(`[discord/interact] Background ${commandName} error:`, error);
            await patchOriginalMessage(
              interaction,
              'Đã xảy ra lỗi khi xử lý lệnh. Vui lòng thử lại sau.',
              true
            );
          }
        };
        if (ctx?.waitUntil) {
          ctx.waitUntil(run());
        } else {
          run();
        }
        return jsonResponse(InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, {});
      }
    }

    if (interaction.type === InteractionType.MESSAGE_COMPONENT && String(interaction.data?.custom_id || '').startsWith(CHECKIN_BUTTON_PREFIX)) {
      const ctx = (locals as any).runtime?.ctx;
      const run = async () => {
        try {
          await handleCheckin(interaction, env, requestUrl);
        } catch (error: any) {
          console.error('[discord/interact] Background checkin error:', error);
          await patchOriginalMessage(interaction, 'Đã xảy ra lỗi khi xử lý lệnh. Vui lòng thử lại sau.', true);
        }
      };
      if (ctx?.waitUntil) {
        ctx.waitUntil(run());
      } else {
        run();
      }
      return new Response(JSON.stringify({ type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Unknown interaction', { status: 400 });
  } catch (error: any) {
    console.error('[discord/interact] Error:', error);
    return jsonResponse(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, {
      content: 'Đã xảy ra lỗi khi xử lý lệnh. Vui lòng thử lại sau.',
      flags: InteractionResponseFlags.EPHEMERAL,
    });
  }
};

const CHECKIN_BUTTON_PREFIX = 'checkin:';

// Hỏi riêng người gọi lệnh; các option được gửi kèm trong nút (custom_id tối đa 100 ký tự nên cắt date, date dài quá thì đằng nào cũng không hợp lệ)
function checkinPrompt(interaction: any) {
  const option = (name: string) => interaction.data?.options?.find((o: any) => o.name === name)?.value;
  const custom_id = CHECKIN_BUTTON_PREFIX + JSON.stringify({
    d: String(option('date') ?? '').slice(0, 20),
    c: option('cards'),
    m: option('minutes'),
  });
  return {
    content: '📸 Bạn đã đăng ảnh screenshot trong thread chưa?',
    flags: InteractionResponseFlags.EPHEMERAL,
    components: [{
      type: MessageComponentTypes.ACTION_ROW,
      components: [{ type: MessageComponentTypes.BUTTON, style: ButtonStyleTypes.SUCCESS, label: 'Đăng rồi, check-in', custom_id }],
    }],
  };
}

function parseCheckinDate(input?: string): string | null {
  const now = new Date();
  const nowVN = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const nowVNStr = nowVN.toISOString().slice(0, 10);
  const today = new Date(nowVNStr + 'T00:00:00.000Z');

  if (!input || !input.trim()) return nowVNStr;

  let s = input.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  // Bỏ chữ 'ngay' ở đầu nếu có
  s = s.replace(/^ngay\s+/, '').trim();

  if (s === 'hn' || s === 'hom_nay' || s === 'hom nay' || s === 'today') return nowVNStr;
  if (s === 'hq' || s === 'hom_qua' || s === 'hom qua' || s === 'yesterday') {
    const y = new Date(today.getTime() - 86400000);
    return y.toISOString().slice(0, 10);
  }
  if (s === 'hk' || s === 'ht' || s === 'hom_kia' || s === 'hom kia') {
    const y = new Date(today.getTime() - 2 * 86400000);
    return y.toISOString().slice(0, 10);
  }
  if (s === 'nm' || s === 'ngay_mai' || s === 'ngay mai' || s === 'tomorrow') {
    const y = new Date(today.getTime() + 86400000);
    return y.toISOString().slice(0, 10);
  }

  // 1. Dạng YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD
  const ymd = s.match(/^(\d{4})\s*[\/\.\-]\s*(\d{1,2})\s*[\/\.\-]\s*(\d{1,2})$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  // 2. Dạng DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  const dmy = s.match(/^(\d{1,2})\s*[\/\.\-]\s*(\d{1,2})\s*[\/\.\-]\s*(\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  // 3. Dạng DD/MM, DD-MM, DD.MM (có thể có khoảng trắng ví dụ 14 / 08)
  const dm = s.match(/^(\d{1,2})\s*[\/\.\-]\s*(\d{1,2})$/);
  if (dm) {
    const day = Number(dm[1]);
    const month = Number(dm[2]);
    const year = nowVN.getUTCFullYear();
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      const candidate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (candidate > nowVNStr) {
        const currMonth = nowVN.getUTCMonth() + 1;
        if (month > currMonth) {
          return `${year - 1}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
      }
      return candidate;
    }
  }

  // 4. Dạng chỉ nhập ngày trong tháng hiện tại: VD '14', '5'
  const justDay = s.match(/^(\d{1,2})$/);
  if (justDay) {
    const day = Number(justDay[1]);
    const month = nowVN.getUTCMonth() + 1;
    const year = nowVN.getUTCFullYear();
    if (day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return null;
}

function formatDateDisplay(ymd: string): string {
  const parts = ymd.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return ymd;
}

function parseDateFromThreadName(name?: string): string | null {
  if (!name) return null;
  // Match thread format: D1-01/09, D05-05/09, D100-09/12, Test-31/08
  const m = name.match(/(?:D\d+|Test)\s*[-_:]\s*(\d{1,2})[\/\.-](\d{1,2})/i);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const now = new Date();
    const vnYear = new Date(now.getTime() + 7 * 3600 * 1000).getUTCFullYear();
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return `${vnYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return null;
}

async function getMergedRecords(env: any, challengeId: number, requestUrl: string): Promise<Record<string, Record<string, boolean>>> {
  let records: Record<string, Record<string, boolean>> = {};
  if (env.DB) {
    try {
      records = await getRecordsFromDB(env.DB, challengeId);
    } catch (e) {
      console.warn('[discord/interact] D1 getRecordsFromDB failed:', e);
      records = {};
    }
  }
  try {
    const kvKey = KV_RECORDS[challengeId] || 'records_11';
    const kvRecords = await getFromKV<any>(env, kvKey, requestUrl);
    if (kvRecords && typeof kvRecords === 'object') {
      for (const [date, uMap] of Object.entries(kvRecords)) {
        if (!records[date]) records[date] = {};
        for (const [uid, val] of Object.entries((uMap as any) || {})) {
          if (val) records[date][uid] = true;
        }
      }
    }
  } catch (_) {}
  return records;
}

async function handleCheckin(interaction: any, env: any, requestUrl: string): Promise<void> {
  // Option date - tùy chọn: bỏ trống thì lấy ngày của thread, ngoài thread thì lấy hôm nay (VN)
  // Chạy khi bấm nút xác nhận: option của lệnh nằm trong custom_id (xem checkinPrompt)
  const { d: rawInput, c: rawCards, m: rawMinutes } = JSON.parse(interaction.data.custom_id.slice(CHECKIN_BUTTON_PREFIX.length));
  let date = parseCheckinDate(rawInput);

  // Option cards/minutes - người dùng tự khai (đỡ phải đọc ảnh)
  let cardsStudied: number | null = null;
  let minutesStudied: number | null = null;
  if (rawCards !== undefined && rawCards !== null) {
    const n = Number(rawCards);
    if (Number.isFinite(n) && n >= 0) cardsStudied = Math.round(n);
  }
  if (rawMinutes !== undefined && rawMinutes !== null) {
    const rawVal = String(rawMinutes).replace(',', '.');
    const n = Number(rawVal);
    if (Number.isFinite(n) && n >= 0) minutesStudied = Math.round(n * 100) / 100;
  }

  if (!date) {
    return patchOriginalMessage(
      interaction,
      `Ngày "${rawInput || ''}" không hợp lệ. Vui lòng chọn ngày:\n` +
      `• \`/checkin date: hq\` (hôm qua) hoặc \`hk\` (hôm kia)\n` +
      `• \`/checkin date: 15/9\` hoặc \`15/09\` hoặc \`2026-09-15\``,
      true
    );
  }

  const now = new Date();
  const todayVN = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const todayStr = todayVN.toISOString().slice(0, 10);
  let displayDate = formatDateDisplay(date);

  if (date > todayStr) {
    return patchOriginalMessage(
      interaction,
      `Ngày **${displayDate}** là trong tương lai. Chỉ check-in được cho ngày hôm nay hoặc các ngày trước.`,
      true
    );
  }

  // Strict Thread Gate: Nếu lệnh được gọi trong thread ngày (VD: D5-05/09), bắt buộc ngày check-in phải khớp ngày thread
  let channelName = interaction.channel?.name;
  if (!channelName && interaction.channel_id) {
    const token = env.DISCORD_TOKEN || import.meta.env.DISCORD_TOKEN;
    if (token) {
      try {
        const chRes = await fetch(`https://discord.com/api/v10/channels/${interaction.channel_id}`, {
          headers: {
            'Authorization': `Bot ${token}`,
            'User-Agent': 'DiscordBot (https://ankichallenge.pages.dev, 1.0)',
          },
        });
        if (chRes.ok) {
          const chData: any = await chRes.json();
          channelName = chData?.name;
        }
      } catch (e) {
        // bỏ qua nếu lỗi mạng Discord
      }
    }
  }

  const threadDate = parseDateFromThreadName(channelName);
  if (threadDate && !rawInput?.trim() && threadDate <= todayStr) {
    date = threadDate;
    displayDate = formatDateDisplay(date);
  }
  if (threadDate && date !== threadDate) {
    const displayThreadDate = formatDateDisplay(threadDate);
    return patchOriginalMessage(
      interaction,
      `⚠️ **Bạn đang ở nhầm thread rồi!**\n\n` +
      `• Thread này là **${channelName}** (dành cho ngày **${displayThreadDate}**).\n` +
      `• Nhưng bạn lại đang chọn check-in cho ngày **${displayDate}**.\n\n` +
      `👉 Vui lòng chuyển sang đúng thread của ngày **${displayDate}** để check-in nhé!\n` +
      `*(Nếu bạn muốn check-in bù cho ngày này, hãy gõ lại với \`/checkin date: ${displayThreadDate.slice(0, 5)}\`)*`,
      true
    );
  }

  const discordId = interaction.member?.user?.id || interaction.user?.id;
  if (!discordId) {
    return patchOriginalMessage(interaction, 'Không thể xác định Discord ID.', true);
  }

  let member: any = null;

  if (env.DB) {
    try {
      member = await getUserByDiscordId(env.DB, discordId);
    } catch (e) {
      console.warn('[discord/interact] D1 getUserByDiscordId failed, falling back to KV:', e);
    }
  }
  if (!member) {
    const usersData = await getFromKV<any>(env, 'users', requestUrl);
    const userList = Array.isArray(usersData?.data) ? usersData.data : [];
    member = userList.find((u: any) => String(u.discordId) === String(discordId));
  }

  if (!member) {
    return patchOriginalMessage(
      interaction,
      '⚠️ **Tài khoản Discord của bạn chưa được liên kết với hệ thống Anki Challenge!**\n\n' +
      '👉 **Hướng dẫn:**\n' +
      '1. Bấm vào link đăng nhập trực tiếp: https://ankichallenge.pages.dev/api/auth/discord (hoặc truy cập https://ankichallenge.pages.dev và chọn **Đăng nhập Discord**).\n' +
      '2. Xác nhận uỷ quyền tài khoản Discord của bạn.\n' +
      '3. Sau khi đăng nhập thành công, quay lại đây và gõ `/checkin` nhé!',
      true
    );
  }

  const memberId = member.id;
  const challengeIds: number[] = member.challengeIds || [];
  const memberName = member.name || member.discordNickname || `#${memberId}`;

  if (challengeIds.length === 0) {
    return patchOriginalMessage(
      interaction,
      `⚠️ **Bạn (${memberName}) chưa tham gia thử thách nào!**\n\nVui lòng truy cập https://ankichallenge.pages.dev để đăng ký tham gia thử thách trước khi check-in.`,
      true
    );
  }

  // `/checkin` luôn check-in cho Anki Challenge 11 (challengeId = 4)
  const latestCid = 4;

  if (!challengeIds.includes(latestCid)) {
    return patchOriginalMessage(
      interaction,
      `⚠️ **Bạn (${memberName}) chưa đăng ký tham gia Anki Challenge 11!**\n\nCổng đăng ký Anki Challenge 11 hiện đã đóng. Hẹn gặp lại bạn ở các mùa thử thách tiếp theo!`,
      true
    );
  }

  let savedInDB = false;
  if (env.DB) {
    try {
      await recordCheckinInDB(env.DB, {
        challengeId: latestCid,
        userId: memberId,
        date,
        discordId: String(discordId),
        channelId: interaction.channel_id,
        imageUrl: null, // Ảnh nằm trong tin nhắn của chính người dùng, bot không nhận qua lệnh nữa
        cardsStudied,
        minutesStudied,
      });
      savedInDB = true;
    } catch (e) {
      console.warn('[discord/interact] D1 recordCheckinInDB failed, falling back to KV:', e);
    }
  }

  if (!savedInDB) {
    // Fallback KV
    const kvKey = KV_RECORDS[latestCid];
    if (!kvKey) {
      return patchOriginalMessage(interaction, `Không tìm thấy KV key cho challenge #${latestCid}.`, true);
    }

    const records = await getFromKV<Record<string, Record<string, boolean>>>(env, kvKey, requestUrl) || {};
    if (!records[date]) records[date] = {};

    records[date][String(memberId)] = true;
    await putToKV(env, kvKey, records);
  }

  // Tính thêm streak / kỷ luật / rank để hiển thị kèm (giống /trangthai)
  let statsPart = '';
  try {
    let allUsers: any[] = [];
    let challenge: any = null;
    let records: Record<string, Record<string, boolean>> = {};

    if (env.DB) {
      try {
        const dbUsers = await getUsersFromDB(env.DB);
        allUsers = dbUsers.data;
        const challenges = await getChallengesFromDB(env.DB);
        challenge = challenges[String(latestCid)] || { name: `Anki Challenge #${latestCid}`, start: '2026-01-01', end: '2026-12-31' };
      } catch (e) {
        console.warn('[discord/interact] D1 stats read failed, fallback to KV:', e);
        allUsers = [];
      }
    }

    if (!allUsers || allUsers.length === 0) {
      const usersData = await getFromKV<any>(env, 'users', requestUrl);
      allUsers = Array.isArray(usersData?.data) ? usersData.data : [];
      const challenges = await getFromKV<any>(env, 'challenges', requestUrl) || {};
      challenge = challenges[String(latestCid)] || { name: `Anki Challenge #${latestCid}`, start: '2026-01-01', end: '2026-12-31' };
    }

    records = await getMergedRecords(env, latestCid, requestUrl);

    const enrolled = allUsers.filter((u: any) => (u.challengeIds || []).includes(latestCid) && (latestCid !== 4 || u.ac11Approved === true));
    const dateRanges = { [latestCid]: { start: challenge.start, end: challenge.end } };
    const allStats = calculateUserStats(enrolled, records, latestCid, dateRanges);
    allStats.sort((a: any, b: any) => {
      const pA = a.currentStat?.disciplinePercentage ?? 0;
      const pB = b.currentStat?.disciplinePercentage ?? 0;
      if (pB !== pA) return pB - pA;
      return (b.currentStat?.streak ?? 0) - (a.currentStat?.streak ?? 0);
    });

    let rank = 1;
    let prev: number | null = null;
    let mine: any = null;
    let myRank = 1;
    for (let i = 0; i < allStats.length; i++) {
      const pct = allStats[i].currentStat?.disciplinePercentage ?? 0;
      if (prev !== null && pct < prev) rank = i + 1;
      prev = pct;
      if (String(allStats[i].id) === String(memberId)) {
        mine = allStats[i].currentStat;
        myRank = rank;
        break;
      }
    }
    if (mine) {
      const streak = mine.streak ?? 0;
      const pct = mine.disciplinePercentage ?? 0;
      // Gọn 1 dòng: 🏆 rank / total  🔥 streak  📈 %
      statsPart = `\n🏆 ${myRank} / ${enrolled.length} · 🔥 ${streak} · 📈 ${pct}%`;
    }
  } catch (e) {
    console.warn('[checkin stats] failed', e);
  }

  // Báo công khai bằng followup (lời hỏi xác nhận chỉ người bấm thấy); parse: [] để hiện tên mà không ping
  await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}`, {
    method: 'POST',
    headers: WEBHOOK_HEADERS,
    body: JSON.stringify({
      content: `✅ <@${discordId}> check-in ngày ${displayDate} thành công!${statsPart}`,
      allowed_mentions: { parse: [] },
    }),
  });
  return patchOriginalMessage(interaction, '✅ Đã ghi nhận.');
}

async function handlePing(interaction: any, env: any, requestUrl: string): Promise<void> {
  const dateOption = interaction.data?.options?.find((o: any) => o.name === 'date');
  const rawInput = dateOption?.value;
  const date = rawInput ? parseCheckinDate(rawInput) : (() => { const now=new Date(); const vn=new Date(now.getTime()+7*3600*1000); return vn.toISOString().slice(0,10); })();
  if (!date) {
    return patchOriginalMessage(interaction, `Ngày "${rawInput || ''}" không hợp lệ.`, true);
  }
  const displayDate = formatDateDisplay(date);
  const latestCid = 4;

  let userList: any[] = [];
  let challenge: any = null;
  if (env.DB) {
    try {
      const dbUsers = await getUsersFromDB(env.DB);
      userList = dbUsers.data;
      const challenges = await getChallengesFromDB(env.DB);
      challenge = challenges[String(latestCid)] || { name: `Anki Challenge 11`, start: '2026-09-01', end: '2026-12-09' };
    } catch (e) {
      console.warn('[discord/ping] D1 failed, fallback to KV:', e);
      userList = [];
    }
  }
  if (!userList || userList.length === 0) {
    const usersData = await getFromKV<any>(env, 'users', requestUrl);
    userList = Array.isArray(usersData?.data) ? usersData.data : [];
    const challenges = await getFromKV<any>(env, 'challenges', requestUrl) || {};
    challenge = challenges[String(latestCid)] || { name: `Anki Challenge 11`, start: '2026-09-01', end: '2026-12-09' };
  }

  const records = await getMergedRecords(env, latestCid, requestUrl);

  // Chỉ ping 33 người đã được duyệt AC11 (Còn 98 ngày • 33 thành viên), không phải 54 người đăng ký
  const enrolled = userList.filter((u: any) => (u.challengeIds || []).includes(latestCid) && u.discordId && u.ac11Approved === true);
  const checkedMap = records[date] || {};
  const notChecked = enrolled.filter((u: any) => !checkedMap[String(u.id)]);

  if (notChecked.length === 0) {
    return patchOriginalMessage(interaction, `✅ Ngày **${displayDate}** tất cả **${enrolled.length}** thành viên AC11 đã check-in rồi! 🎉`);
  }

  // Chia nhỏ nếu quá dài (Discord giới hạn 2000 ký tự)
  const header = `⏰ **Nhắc nhở check-in ${displayDate} — ${notChecked.length}/${enrolled.length} chưa check-in:**\n`;
  const mentions = notChecked.map((u: any) => `<@${u.discordId}>`);
  let content = header + mentions.join(' ') + `\n\n👉 Gõ \`/checkin\` để điểm danh ngay nhé!`;
  // Nếu quá dài, cắt thành nhiều tin? Hiện tại chỉ gửi 1 tin đầu (tối đa 2000 ký tự)
  if (content.length > 1900) {
    // Gửi batch đầu, phần còn lại sẽ bị cắt — cảnh báo
    content = header + mentions.slice(0, 40).join(' ') + `\n\n... và ${notChecked.length - 40} người khác. 👉 Gõ \`/checkin\` nhé!`;
  }

  // patchOriginalMessage không hỗ trợ allowed_mentions, nên dùng fetch trực tiếp với allowed_mentions
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://ankichallenge.pages.dev, 1.0)' },
    body: JSON.stringify({ content, allowed_mentions: { parse: ['users'] } }),
  });
}

async function handleRank(interaction: any, env: any, requestUrl: string): Promise<void> {
  const discordId = interaction.member?.user?.id || interaction.user?.id;
  if (!discordId) {
    return patchOriginalMessage(interaction, 'Không thể xác định Discord ID.', true);
  }

  let userList: any[] = [];
  if (env.DB) {
    try {
      const dbUsers = await getUsersFromDB(env.DB);
      userList = dbUsers.data;
    } catch (e) {
      console.warn('[discord/rank] D1 getUsersFromDB failed, fallback to KV:', e);
      userList = [];
    }
  }
  if (!userList || userList.length === 0) {
    const usersData = await getFromKV<any>(env, 'users', requestUrl);
    userList = Array.isArray(usersData?.data) ? usersData.data : [];
  }

  const member = userList.find((u: any) => String(u.discordId) === String(discordId));
  if (!member) {
    return patchOriginalMessage(
      interaction,
      '⚠️ **Tài khoản Discord của bạn chưa được liên kết với hệ thống Anki Challenge!**\n\n' +
      '👉 **Hướng dẫn:**\n' +
      '1. Bấm vào link đăng nhập trực tiếp: https://ankichallenge.pages.dev/api/auth/discord (hoặc truy cập https://ankichallenge.pages.dev và chọn **Đăng nhập Discord**).\n' +
      '2. Xác nhận uỷ quyền tài khoản Discord của bạn.\n' +
      '3. Sau khi đăng nhập thành công, quay lại đây và gõ `/trangthai` nhé!',
      true
    );
  }

  const challengeIds: number[] = member.challengeIds || [];
  if (challengeIds.length === 0) {
    return patchOriginalMessage(interaction, `⚠️ Bạn (${member.name}) chưa đăng ký tham gia thử thách nào!`, true);
  }

  // `/trangthai` hiển thị thống kê Anki Challenge 11 (challengeId = 4)
  const latestCid = 4;

  let challenges: Record<string, any> = {};
  if (env.DB) {
    try {
      challenges = await getChallengesFromDB(env.DB);
    } catch (e) {
      console.warn('[discord/rank] D1 getChallengesFromDB failed, fallback to KV:', e);
      challenges = {};
    }
  }
  if (!challenges || Object.keys(challenges).length === 0) {
    challenges = await getFromKV<any>(env, 'challenges', requestUrl) || {};
  }

  const challenge = challenges[String(latestCid)] || {
    name: `Anki Challenge #${latestCid}`,
    start: '2026-01-01',
    end: '2026-12-31',
    totalDays: 100,
  };

  const records = await getMergedRecords(env, latestCid, requestUrl);

  const enrolledUsers = userList.filter((u: any) => (u.challengeIds || []).includes(latestCid) && (latestCid !== 4 || u.ac11Approved === true));
  const dateRanges = { [latestCid]: { start: challenge.start, end: challenge.end } };
  const allStats = calculateUserStats(enrolledUsers, records, latestCid, dateRanges);

  allStats.sort((a: any, b: any) => {
    const pA = a.currentStat?.disciplinePercentage ?? 0;
    const pB = b.currentStat?.disciplinePercentage ?? 0;
    if (pB !== pA) return pB - pA;
    return (b.currentStat?.streak ?? 0) - (a.currentStat?.streak ?? 0);
  });

  let currentRank = 1;
  let prevPercent: number | null = null;
  let userRank = 1;
  let targetStat: any = null;

  for (let i = 0; i < allStats.length; i++) {
    const item = allStats[i];
    const pct = item.currentStat?.disciplinePercentage ?? 0;
    if (prevPercent !== null && pct < prevPercent) {
      currentRank = i + 1;
    }
    prevPercent = pct;

    if (item.id === member.id) {
      userRank = currentRank;
      targetStat = item.currentStat;
    }
  }

  const now = new Date();
  const todayVN = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const isCheckedToday = Boolean(records[todayVN]?.[String(member.id)]);

  const streak = targetStat?.streak ?? 0;
  const longestStreak = targetStat?.longestStreak ?? 0;
  const totalDays = targetStat?.totalDays ?? 0;
  const disciplinePercentage = targetStat?.disciplinePercentage ?? 0;

  const msg =
    `📊 **<@${discordId}>** — **${challenge.name}**\n` +
    `🏆 ${userRank} / ${enrolledUsers.length} · 🔥 ${streak} · 📈 ${disciplinePercentage}%\n\n` +
    `📅 **Hôm nay (${todayVN.slice(8, 10)}/${todayVN.slice(5, 7)})**: ${isCheckedToday ? '✅ Đã check-in' : '⏳ Chưa check-in (gõ `/checkin` ngay)'}`;

  return patchOriginalMessage(interaction, msg);
}

