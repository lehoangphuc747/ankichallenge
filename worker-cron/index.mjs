// Tạm thay GitHub Actions cron (schedule hay bị nuốt khi GH sự cố) cho những ngày cuối AC11.
const END_DATE = "2026-12-09"; // ngày cuối challenge
const URL = "https://ankichallenge.pages.dev/api/discord/create-daily-thread";

// true nếu hôm nay (giờ VN) còn trong challenge — tính cả ngày cuối
export function shouldRun(nowMs = Date.now()) {
  const today = new Date(nowMs + 7 * 3600e3).toISOString().slice(0, 10);
  return today <= END_DATE;
}

export default {
  async scheduled(_event, _env, ctx) {
    if (!shouldRun()) return;
    ctx.waitUntil(
      fetch(URL, {
        method: "POST",
        headers: { "User-Agent": "CF-Cron-DailyThread/1.0", "Content-Type": "application/json" },
      }),
    );
  },
};
