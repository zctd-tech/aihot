import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { buildApp } from "../../../apps/api/src/app.ts";
import { parseMindmeshRssXml } from "../backend/mindmesh-fetcher.ts";
import {
  getIndieHotTopics,
  getIndieReportView,
  listIndieItems,
  listPublicSelectedIndieItems,
  retainIndieItems,
  saveIndieHotSnapshot,
  upsertIndieItems,
  upsertIndieReport,
} from "../backend/sync-service.ts";
import { indieCategoryLabel, normalizeIndieCategory, safeHttpUrl } from "../backend/types.ts";
import { indieServerModule } from "../server.ts";

const FIXED_NOW_MS = Date.parse("2026-11-25T08:00:00.000Z");

before(async () => {
  installModules([indieServerModule]);
  await sql`DELETE FROM indie_items`;
  await sql`DELETE FROM indie_reports`;
  await sql`DELETE FROM indie_hot_snapshots`;
});

after(closeDb);

test("MindMesh RSS 2.0 parser extracts clean summary, original link, category slug and source name", () => {
  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>独立开发雷达 — 精选全文</title>
    <item>
      <title><![CDATA[Carry 将 AI 对话自动保存为本地 Markdown 文件]]></title>
      <link>https://newshub.mindmesh.site/items/xknlbb5hfcs6jkd3v883v89du</link>
      <description><![CDATA[<p>Carry 把 ChatGPT、Claude 与 Gemini 的对话自动保存为本地文件夹里的 Markdown。</p>
<p>🔗 <a href="https://carry.md/">阅读原文</a></p>
<p>via 独立开发雷达 · <a href="https://newshub.mindmesh.site/items/xknlbb5hfcs6jkd3v883v89du">https://newshub.mindmesh.site/items/xknlbb5hfcs6jkd3v883v89du</a></p>]]></description>
      <category>产品发布</category>
      <pubDate>Wed, 25 Nov 2026 03:19:02 GMT</pubDate>
      <guid isPermaLink="false">xknlbb5hfcs6jkd3v883v89du</guid>
      <author>noreply@newshub.mindmesh.site (Show HN)</author>
    </item>
    <item>
      <title><![CDATA[RevenueCat 讲解 Android Paywall 自适应设计]]></title>
      <link>https://newshub.mindmesh.site/items/n4anr3y6xzcwuxt3rvkcaicwk</link>
      <description><![CDATA[<p>讲解折叠屏与分屏下的订阅墙布局与状态保持。</p>
<p>🔗 <a href="https://www.revenuecat.com/blog/engineering/paywall-foldable">阅读原文</a></p>]]></description>
      <category>设计体验</category>
      <pubDate>Wed, 25 Nov 2026 01:41:44 GMT</pubDate>
      <guid isPermaLink="false">n4anr3y6xzcwuxt3rvkcaicwk</guid>
      <author>noreply@newshub.mindmesh.site (RevenueCat Blog)</author>
    </item>
  </channel>
</rss>`;

  const parsed = parseMindmeshRssXml(sampleXml, true);
  assert.equal(parsed.length, 2);

  assert.equal(parsed[0]!.id, "xknlbb5hfcs6jkd3v883v89du");
  assert.equal(parsed[0]!.originalUrl, "https://carry.md/");
  assert.equal(parsed[0]!.remoteItemUrl, "https://newshub.mindmesh.site/items/xknlbb5hfcs6jkd3v883v89du");
  assert.equal(parsed[0]!.category, "ai-products");
  assert.equal(indieCategoryLabel(parsed[0]!.category), "产品发布");
  assert.equal(parsed[0]!.sourceName, "Show HN");
  assert.equal(parsed[0]!.summary, "Carry 把 ChatGPT、Claude 与 Gemini 的对话自动保存为本地文件夹里的 Markdown。");

  assert.equal(parsed[1]!.category, "tip");
  assert.equal(indieCategoryLabel(parsed[1]!.category), "设计体验");
  assert.equal(normalizeIndieCategory("增长运营"), "paper");
  assert.equal(indieCategoryLabel("unknown-key"), "其他");

  const unsafeXml = `<rss version="2.0"><channel><item>
    <title>Missing date and bad link</title>
    <link>https://newshub.mindmesh.site/items/badlink1</link>
    <description><![CDATA[<p><a href="javascript:alert(1)">阅读原文</a></p>]]></description>
    <guid>badlink1</guid>
  </item><item>
    <title>Bad item link</title>
    <link>javascript:alert(2)</link>
    <guid>badlink2</guid>
  </item></channel></rss>`;
  const unsafeParsed = parseMindmeshRssXml(unsafeXml, true);
  assert.equal(unsafeParsed.length, 1);
  assert.equal(unsafeParsed[0]!.originalUrl, "https://newshub.mindmesh.site/items/badlink1");
  assert.equal(unsafeParsed[0]!.publishedAt, null);
  assert.equal(unsafeParsed[0]!.discoveredAt, null);
  assert.equal(safeHttpUrl("javascript:alert(1)"), "");
  assert.equal(safeHttpUrl("https://example.com/ok"), "https://example.com/ok");
});

test("indie sync service preserves score/reason across RSS fallback, enriches hot topics, and serves routes", async () => {
  await upsertIndieItems([
    {
      id: "indie-item-high",
      title: "Gerdr 发布开源图形界面管理编程智能体",
      originalTitle: "开源编程 Agent 面板 Gerdr",
      summary: "支持电脑与手机端统一派活与查看流水线。",
      reason: "适合同时调度多个 coding agent 的独立开发者。",
      category: "ai-products",
      score: 88,
      selected: true,
      sourceName: "V2EX 分享创造",
      originalUrl: "https://www.v2ex.com/t/1259668",
      remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-high",
      publishedAt: "2026-11-25T03:50:00.000Z",
      discoveredAt: "2026-11-25T04:00:00.000Z",
    },
    {
      id: "indie-item-pool",
      title: "独立开发者月入 $5k 的定价实验笔记",
      originalTitle: null,
      summary: "对比买断制与年付订阅的转化率变化。",
      reason: null,
      category: "paper",
      score: 72,
      selected: false,
      sourceName: "Indie Hackers",
      originalUrl: "https://example.com/pricing-experiment",
      remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-pool",
      publishedAt: "2026-11-24T12:00:00.000Z",
      discoveredAt: "2026-11-24T12:10:00.000Z",
    },
    {
      id: "indie-item-old-unselected",
      title: "半年前的普通未入选动态",
      originalTitle: null,
      summary: "用于测试 90 天清理策略。",
      reason: null,
      category: "opinion",
      score: 55,
      selected: false,
      sourceName: "Show HN",
      originalUrl: "https://example.com/old-post",
      remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-old-unselected",
      publishedAt: "2026-05-01T00:00:00.000Z",
      discoveredAt: "2026-05-01T00:05:00.000Z",
    },
  ]);

  // 模拟后续一次无评分且缺失 pubDate 的 RSS 回退覆盖，确保已有的 selected、score、reason 与时间戳不会丢失
  await upsertIndieItems([
    {
      id: "indie-item-high",
      title: "Gerdr 发布开源图形界面管理编程智能体",
      originalTitle: null,
      summary: "支持电脑与手机端统一派活与查看流水线。",
      reason: null,
      category: "产品发布",
      score: null,
      selected: false,
      sourceName: "V2EX 分享创造",
      originalUrl: "https://www.v2ex.com/t/1259668",
      remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-high",
      publishedAt: null,
      discoveredAt: null,
    },
  ]);

  const selectedFeed = await listIndieItems({ mode: "selected", nowMs: FIXED_NOW_MS });
  assert.equal(selectedFeed.total, 1);
  assert.equal(selectedFeed.todayCount, 1);
  assert.equal(selectedFeed.highScoreCount, 1);
  assert.equal(selectedFeed.items[0]!.score, 88);
  assert.equal(selectedFeed.items[0]!.reason, "适合同时调度多个 coding agent 的独立开发者。");
  assert.equal(selectedFeed.items[0]!.publishedAt, "2026-11-25T03:50:00.000Z");
  assert.equal(selectedFeed.items[0]!.discoveredAt, "2026-11-25T04:00:00.000Z");

  const allFeed = await listIndieItems({ mode: "all", category: "增长运营", nowMs: FIXED_NOW_MS });
  assert.equal(allFeed.total, 1);
  assert.equal(allFeed.items[0]!.id, "indie-item-pool");

  const highPublic = await listPublicSelectedIndieItems({ windowDays: 7, minScore: 85, nowMs: FIXED_NOW_MS });
  assert.equal(highPublic.length, 1);
  assert.equal(highPublic[0]!.id, "indie-item-high");

  await saveIndieHotSnapshot([
    {
      rank: 1,
      id: "indie-item-high",
      title: "Gerdr 发布开源图形界面管理编程智能体",
      sourceName: "V2EX 分享创造",
      originalUrl: "https://www.v2ex.com/t/1259668",
      remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-high",
      remoteStoryUrl: "https://newshub.mindmesh.site/story/demo-story",
      sourceCount: 2,
      signalCount: 0,
      participantCount: 2,
      sourceNames: ["V2EX 分享创造", "小众软件发现频道"],
      latestAt: "2026-11-25T03:50:00.000Z",
    },
  ]);

  const hot = await getIndieHotTopics();
  assert.equal(hot.items.length, 1);
  assert.equal(hot.items[0]!.score, 88);
  assert.equal(hot.items[0]!.categoryLabel, "产品发布");

  await upsertIndieReport({
    kind: "daily",
    periodKey: "2026-11-25",
    generatedAt: "2026-11-25T00:00:30.000Z",
    leadTitle: "Gerdr 领衔今日独立开发工具更新",
    leadParagraph: "围绕本地优先与多端远程控制展开。",
    overview: null,
    remoteUrl: "https://newshub.mindmesh.site/daily/2026-11-25",
    payload: {
      sections: [
        {
          label: "产品与竞品",
          summary: null,
          items: [
            {
              id: "indie-item-high",
              title: "Gerdr 发布开源图形界面管理编程智能体",
              summary: "支持电脑与手机端统一派活与查看流水线。",
              sourceName: "V2EX 分享创造",
              originalUrl: "https://www.v2ex.com/t/1259668",
              remoteItemUrl: "https://newshub.mindmesh.site/items/indie-item-high",
              publishedAt: "2026-11-25T03:50:00.000Z",
            },
          ],
        },
      ],
      highlights: [],
      flashes: [],
    },
  });

  const repView = await getIndieReportView("daily");
  assert.equal(repView.report?.periodKey, "2026-11-25");
  assert.deepEqual(repView.availableKeys, ["2026-11-25"]);

  const retained = await retainIndieItems(new Date(FIXED_NOW_MS));
  assert.equal(retained.deletedUnselectedIndieItems, 1);

  const app = await buildApp();
  try {
    const itemsRes = await app.inject({ method: "GET", url: "/api/indie/items?mode=selected" });
    assert.equal(itemsRes.statusCode, 200);
    assert.equal(itemsRes.json().items.length, 1);

    const hotRes = await app.inject({ method: "GET", url: "/api/indie/hot" });
    assert.equal(hotRes.statusCode, 200);
    assert.equal(hotRes.json().items[0].score, 88);

    const repRes = await app.inject({ method: "GET", url: "/api/indie/reports?kind=daily" });
    assert.equal(repRes.statusCode, 200);
    assert.equal(repRes.json().report.periodKey, "2026-11-25");

    const v1Res = await app.inject({ method: "GET", url: "/api/v1/indie/selected?window=30d" });
    assert.equal(v1Res.statusCode, 200);
    assert.equal(v1Res.headers["access-control-allow-origin"], "*");

    const unauthSync = await app.inject({ method: "POST", url: "/api/indie/admin/sync" });
    assert.equal(unauthSync.statusCode, 401);
  } finally {
    await app.close();
  }
});
