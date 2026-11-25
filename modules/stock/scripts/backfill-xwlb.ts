/**
 * 一次性初始化/回填脚本：
 * 1. 同步同花顺全量行业 + 概念板块（451 个）
 * 2. 拉取最新财联社电报
 * 3. 回填最近 N 天（默认 7 天，最高 60 天）真实央视《新闻联播》并逐条映射同花顺板块（自动跳过已完成日期）
 * 4. 若当日尚无报告则刷新最新晚间双信号融合报告
 *
 * 运行：node --env-file-if-exists=.env modules/stock/scripts/backfill-xwlb.ts --days 30
 */
import { addDays, beijingDate } from "@aihot/contracts/time";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { stockServerModule } from "../server.ts";
import { ensureStandardSectors, syncThsSectorsFromLive } from "../backend/sectors-seed.ts";
import { fetchClsList } from "../backend/cls-fetcher.ts";
import { saveTelegraphs } from "../backend/telegraph-service.ts";
import { fetchCctvXwlbDay } from "../backend/xwlb-fetcher.ts";
import { analyzeXwlbDay, probeXwlbDay } from "../backend/xwlb-service.ts";
import { generateSlotReport } from "../backend/report-service.ts";

const daysArgIdx = process.argv.indexOf("--days");
const days = daysArgIdx >= 0 ? Math.max(1, Math.min(Number(process.argv[daysArgIdx + 1]) || 7, 60)) : 7;
const force = process.argv.includes("--force");
const concArgIdx = process.argv.indexOf("--concurrency");
const concurrency = concArgIdx >= 0 ? Math.max(1, Math.min(Number(process.argv[concArgIdx + 1]) || 3, 5)) : 3;

installModules([stockServerModule]);

try {
  await ensureStandardSectors();
  try {
    const syncRes = await syncThsSectorsFromLive();
    console.log(`[sectors] live synced ${syncRes.synced} Tonghuashun sectors`);
  } catch (err) {
    console.log(`[sectors] live sync skipped (using snapshot): ${String(err)}`);
  }

  try {
    const teleItems = await fetchClsList(30);
    const saved = await saveTelegraphs(teleItems, { autoQueueAB: false });
    console.log(`[cls] fetched=${teleItems.length}, inserted=${saved.inserted}`);
  } catch (err) {
    console.log(`[cls] fetch failed: ${String(err)}`);
  }

  const today = beijingDate(Date.now());
  const existingRows = await sql<{ d: string; status: string }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS d, status FROM stock_xwlb_days
  `;
  const doneSet = new Set(existingRows.filter((r) => r.status === "done").map((r) => r.d));

  const targetDates: string[] = [];
  for (let offset = days; offset >= 0; offset--) {
    const d = addDays(today, -offset);
    if (!force && doneSet.has(d)) {
      console.log(`[xwlb] ${d}: already done, skipping`);
      continue;
    }
    targetDates.push(d);
  }

  let cursor = 0;
  let completed = 0;
  let skippedNoCctv = 0;
  let failed = 0;

  async function worker() {
    while (cursor < targetDates.length) {
      const d = targetDates[cursor++]!;
      try {
        const segs = await fetchCctvXwlbDay(d);
        if (!segs.length) {
          console.log(`[xwlb] ${d}: no segments found on CCTV`);
          skippedNoCctv++;
          continue;
        }
        const probe = await probeXwlbDay(d, { forceAnalyze: false });
        const analyzed = await analyzeXwlbDay(d, { attemptTag: "backfill-ths-30d", triggerEveningReport: false });
        completed++;
        console.log(`[xwlb] ${d}: segs=${segs.length} (probe=${probe.action}) -> mentions=${analyzed.mentionsCount}, stocks=${analyzed.stocksCount}`);
      } catch (err) {
        failed++;
        console.log(`[xwlb] ${d}: FAILED ${String(err)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targetDates.length)) }, () => worker()));
  console.log(`[summary] target=${targetDates.length}, completed=${completed}, noCctv=${skippedNoCctv}, failed=${failed}`);

  // 刷新最新已完成日的晚间融合报告（带最新 30 天上下文）
  const [latestDone] = await sql<{ d: string }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS d
    FROM stock_xwlb_days
    WHERE status = 'done'
    ORDER BY report_date DESC
    LIMIT 1
  `;
  if (latestDone && completed > 0) {
    const rep = await generateSlotReport(latestDone.d, "evening", {
      generatedBy: "schedule",
      attemptTag: "backfill-ths-30d",
    });
    console.log(`[report] ${rep.date} evening refreshed: ${rep.stocks.length} stocks, mood=${rep.marketMood}`);
  }
} finally {
  await closeDb();
}
