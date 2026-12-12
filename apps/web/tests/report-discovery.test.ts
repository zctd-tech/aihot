// Production SSR with a local health stub. Failure case: machine entry points for weekly and monthly
// reports exist but cannot be found from the access page.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as cheerio from 'cheerio';
import { MCP_TOOL_NAMES } from '@aihot/contracts/mcp';
import { fakeApi, startWebServer, type WebServer } from './web-server.ts';

let web: WebServer;
const stockRequests: string[] = [];
const api = fakeApi((url) => {
  if (url.pathname === '/api/health') return { ok: true };
  if (url.pathname === '/api/stock/quant') {
    stockRequests.push(url.pathname);
    return {
      predictionDate: '2026-11-30',
      executionDate: '2026-12-01',
      models: [],
      rankings: [],
      backtests: [],
      sentiment: { models: [], riskOnlyAlerts: [] },
      evaluations: [],
      recentTasks: [],
      tracking: { holding: [], postSell: [], archived: [] },
      distilledInsights: [],
    };
  }
  if (url.pathname === '/api/stock/overview') {
    return {
      date: '2026-11-30', availableDates: ['2026-11-30'], availableSlots: [], report: null,
      topSectors: { endDate: '2026-11-30', '7d': [], '30d': [], '1d': [] },
    };
  }
  if (/^\/api\/stock\/(daily|weekly|monthly)\b/.test(url.pathname)) {
    stockRequests.push(url.pathname);
    return { today: '2026-11-30', currentPeriodKey: '2026-11', edition: null, index: [], trend: [] };
  }
});
before(async () => { web = await startWebServer(api); });
after(() => web.stop());

for (const [tab, names] of [
  ['rss', ['/feed/daily.xml', '/feed/weekly.xml', '/feed/monthly.xml']],
  ['api', ['/api/v1/dailies/latest', '/api/v1/weeklies/latest', '/api/v1/monthlies/latest']],
  ['mcp', [MCP_TOOL_NAMES.daily, MCP_TOOL_NAMES.weekly, MCP_TOOL_NAMES.monthly]],
] as const) {
  test(`the ${tab} panel exposes all report entry points`, async () => {
    const response = await fetch(`${web.origin}/agent?tab=${tab}`);
    assert.equal(response.status, 200, web.logs());
    const panel = cheerio.load(await response.text())('#agent-panel').text();
    for (const name of names) assert.ok(panel.includes(name), `${tab} panel omits ${name}`);
  });
}

test('readers can reach the stock guide without a report and return to their selected period', async () => {
  for (const [path, expectedReturn] of [
    ['/', '/'],
    ['/stock?date=2026-11-30&slot=mid&q=ignored', '/?date=2026-11-30&slot=mid'],
  ] as const) {
    const overview = await fetch(web.origin + path);
    assert.equal(overview.status, 200, web.logs());
    const entry = cheerio.load(await overview.text())('a:contains("使用指南")').attr('href');
    assert.ok(entry);
    const guide = await fetch(new URL(entry, web.origin));
    assert.equal(guide.status, 200, web.logs());
    const article = cheerio.load(await guide.text())('article');
    assert.match(article.find('h1').text(), /使用指南/);
    const links = article.find('a[href]').toArray().map(a => new URL(a.attribs.href!, web.origin));
    for (const section of ['policy', 'xwlb', 'funds', 'telegraph', 'sectors', 'valuation', 'daily', 'quant', 'trading', 'journal']) {
      assert.ok(links.some(link => link.pathname === '/stock/' + section), section);
    }
    const back = article.find('a:contains("返回投资洞察")').attr('href');
    assert.equal(back, expectedReturn);
  }
});

test('stock review navigation loads the requested period, including archived editions', async () => {
  for (const path of ['/stock/daily', '/stock/weekly', '/stock/monthly', '/stock/weekly/2026-W48', '/stock/monthly/2026-11']) {
    const response = await fetch(`${web.origin}${path}.data`);
    assert.equal(response.status, 200, web.logs());
    await response.text();
    assert.equal(stockRequests.at(-1), `/api${path}`);
  }
});

test('stock review documents name the selected period even when no edition has been published', async () => {
  for (const [kind, label] of [['daily', '日报'], ['weekly', '周报'], ['monthly', '月报']]) {
    const response = await fetch(`${web.origin}/stock/${kind}`);
    assert.equal(response.status, 200, web.logs());
    const html = cheerio.load(await response.text());
    assert.ok(html('title').text().includes(`股市复盘 · ${label}`));
    assert.ok(html('body').text().includes(`暂未出刊《股市复盘 · ${label}》`));
  }
});


test('regenerated stock issues reload the requested archive without using the previous browser cache', async () => {
  const response = await fetch(`${web.origin}/stock/weekly/2026-W48.data?rev=123`);
  assert.equal(response.status, 200, web.logs());
  await response.text();
  assert.equal(stockRequests.at(-1), '/api/stock/weekly/2026-W48');
  assert.match(response.headers.get('cache-control') ?? '', /no-cache|no-store|max-age=0/);
});

test('stock quant route bypasses the 30s browser cache when rev query param is present', async () => {
  const normal = await fetch(`${web.origin}/stock/quant.data`);
  assert.equal(normal.status, 200, web.logs());
  await normal.text();
  assert.equal(stockRequests.at(-1), '/api/stock/quant');
  assert.match(normal.headers.get('cache-control') ?? '', /max-age=(?:2[89]|30)/);

  const bypassed = await fetch(`${web.origin}/stock/quant.data?rev=456`);
  assert.equal(bypassed.status, 200, web.logs());
  await bypassed.text();
  assert.equal(stockRequests.at(-1), '/api/stock/quant');
  assert.match(bypassed.headers.get('cache-control') ?? '', /no-cache|no-store|max-age=0/);
});
