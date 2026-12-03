// Chạy: node worker-cron/check.mjs
import assert from "node:assert";
import { shouldRun } from "./index.mjs";

// cron 17:01Z = 00:01 VN hôm sau
assert.equal(shouldRun(Date.parse("2026-12-02T17:01:00Z")), true); // 00:01 VN 03/12
assert.equal(shouldRun(Date.parse("2026-12-08T17:01:00Z")), true); // 00:01 VN 09/12 (ngày cuối)
assert.equal(shouldRun(Date.parse("2026-12-09T17:01:00Z")), false); // 00:01 VN 10/12 → dừng
assert.equal(shouldRun(Date.parse("2026-12-03T02:00:00Z")), true); // 09:00 VN 03/12
console.log("ok");
