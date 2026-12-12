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
  if (url.pathname === '/api/stock/overview' && url.searchParams.get('date') === '2026-12-01') return {
    date: '2026-12-01', availableDates: ['2026-12-01'], availableSlots: ['pre', 'mid'],
    topSectors: { '7d': [], '30d': [], '1d': [], endDate: '2026-11-29' },
    report: {
      date: '2026-12-01', slot: url.searchParams.get('slot'), marketMood: '震荡', summary: '时段样例',
      stocks: url.searchParams.get('slot') === 'pre' ? [{
        code: '600406', name: '电网样本', sector: '电网设备', market: '主板', strength: '中', horizon: '中线',
        signal_source: '新闻联播政策', logic: '工程投运', risk: '进度不确定',
      }] : [],
      selection: { rankDate: '2026-11-30', replayed: true, cutoff: '2026-12-01T04:01:00Z', radar: '缺失',
        items: [{ name: '电网样本', code: '600406', rank: 1, sector: '电网设备',
          status: url.searchParams.get('slot') === 'mid' ? '优先研究' : '待验证',
          policy: { date: '2026-11-29', seq: 2, excerpt: '工程投运' },
          headline: url.searchParams.get('slot') === 'mid' ? { id: 1, title: '电网样本：项目中标', time: 1796089200 } : null },
        { name: '设备样本', code: '600001', rank: 2, sector: '专用设备', status: '待验证',
          policy: { date: '2026-11-29', seq: 3, excerpt: '设备更新' } }] },
    },
  };
  if (url.pathname === '/api/stock/events') {
    stockRequests.push(url.pathname + url.search);
    const news = { id: '2026-11-29/2', date: '2026-11-29', seq: 2, title: '工程投运', timely: true,
      sectors: ['电网设备'], stocks: ['电网样本 600406'], score: 55, observed: true };
    return { through: '2026-11-30', items: [news], stats: [],
      detail: { ...news, base: '2026-11-27', horizons: [{ date: '2026-11-30', index: 1 }, null, null],
        parts: [{ label: '公司关联', points: 30, max: 40, reason: '同板块公司' }],
        boards: [{ slug: 'grid', name: '电网设备', direction: '利好', excerpt: '新增电网', related: [],
          recent: 1, previous: 0, source: '收盘快照',
          board: { name: '电网设备', net: -2, changes: [{ change: -1, excess: -2 }, null, null] },
          stocks: [{ code: '600406', name: '电网样本', net: 3, changes: [{ change: 1.8, excess: 0.8 }, null, null] }] }] } };
  }
  if (url.pathname === '/api/stock/quotes') return { quotes: {} };
  if (url.pathname === '/api/stock/indices') return { items: [] };
  if (['signals', 'risk-radar', 'macro'].includes(url.pathname.split('/').at(-1)!)) return null;
  if (url.pathname === '/api/stock/quant') {
    stockRequests.push(url.pathname);
    return {
      predictionDate: '2026-11-30',
      executionDate: '2026-12-01',
      models: [],
      rankings: Array.from({ length: 6 }, (_, i) => ({
        instrument: `SH60000${i}`, code: `60000${i}`, stockName: `排名样本${i + 1}`, rank: i + 1,
        score: 0.9 - i / 10, expectedReturn: 0.01, downsideQuantile: -0.02, sentimentScore: 0,
      })),
      backtests: [{
        sourceKind: 'AIHOT_REPORT', equityCurve: [], closedTrades: 0, winRate: 0,
        summary: { picks: ['mid', 'post'].map(slot => ({
          reportDate: '2026-11-30', slot, instrument: 'SH600406', name: '电网样本', status: 'PENDING_T1',
        })) },
      }],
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
    for (const section of ['events', 'policy', 'xwlb', 'funds', 'telegraph', 'sectors', 'valuation', 'daily', 'quant', 'trading', 'journal']) {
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

test('stock insight shows the independent shortlist and the original broadcast even without AI picks', async () => {
  for (const path of ['/?date=2026-12-01&slot=mid', '/stock?date=2026-12-01&slot=mid']) {
    const response = await fetch(web.origin + path);
    assert.equal(response.status, 200, web.logs());
    const $ = cheerio.load(await response.text());
    $('script').remove();
    const section = $('section[aria-label="选股结果"]');
    assert.match(section.text(), /优先研究/);
    assert.match(section.text(), /电网样本：项目中标/);
    assert.match(section.text(), /600406/);
    assert.match(section.text(), /历史回放/);
    assert.match(section.find('details[open] article').text(), /设备样本/);
    assert.match(section.find('details[open] summary').text(), /筛选依据/);
    assert.match($('details[open] h2').text(), /新闻联播板块排行/);
    assert.ok(section.find('a[href="/stock/xwlb?date=2026-11-29&seq=2#segment-2"]').length);
  }
});

test('stock insight reveals the pending names when no company is corroborated', async () => {
  const response = await fetch(web.origin + '/?date=2026-12-01&slot=pre');
  assert.equal(response.status, 200, web.logs());
  const $ = cheerio.load(await response.text());
  assert.match($('section[aria-label="选股结果"] details[open]').text(), /等待个股催化或板块资金验证/);
  assert.ok($('details[open] [aria-label="按市场筛选"]').length);
  assert.match($('details[open] article').text(), /进度不确定/);
});

test('an insight links to the right event, separate stock and board flows, and fixed follow-up dates', async () => {
  const overview = cheerio.load(await (await fetch(web.origin + '/stock?date=2026-12-01&slot=mid')).text());
  const link = overview('a:contains("追踪这条新闻")').attr('href');
  assert.ok(link);
  const response = await fetch(new URL(link, web.origin));
  assert.equal(response.status, 200, web.logs());
  assert.equal(stockRequests.at(-1), '/api/stock/events?date=2026-11-29&seq=2');
  const article = cheerio.load(await response.text())('article');
  assert.equal(article.find('h2').text(), '工程投运');
  assert.ok(article.find('a[href="/stock/xwlb?date=2026-11-29&seq=2#segment-2"]').length);
  assert.match(article.text(), /-2.00 亿/);
  assert.match(article.text(), /电网样本.*[+]3.00 亿/s);
  assert.match(article.find('table').text(), /[+]1.80%.*待收盘/s);
});

test('an event keeps its broadcast issue across news views without carrying its board filter to unrelated pages', async () => {
  const response = await fetch(web.origin + '/stock/events?date=2026-11-29&seq=2&sector=grid');
  assert.equal(response.status, 200, web.logs());
  const $ = cheerio.load(await response.text());
  const news = $('nav[aria-label="新闻追踪"]');
  assert.equal(news.find('[aria-current="page"]').text(), '事件追踪');
  assert.equal(news.find('a:contains("新闻联播")').attr('href'), '/stock/xwlb?date=2026-11-29&seq=2');
  assert.equal(news.find('a:contains("政策风向")').attr('href'), '/stock/policy?date=2026-11-29');
  assert.equal(news.find('a:contains("实时电报")').attr('href'), '/stock/telegraph');
  assert.equal($('nav[aria-label="底部导航"] [aria-current="page"]').attr('href'), '/');
});

test('archived reviews select only review, while the guide still belongs to insights', async () => {
  for (const [path, href] of [['/stock/weekly/2026-W48', '/stock/daily'], ['/stock/guide', '/']] as const) {
    const response = await fetch(web.origin + path);
    assert.equal(response.status, 200, web.logs());
    const $ = cheerio.load(await response.text());
    for (const nav of $('nav[aria-label="主导航"],nav[aria-label="底部导航"]')) {
      const current = $(nav).find('[aria-current="page"]');
      assert.equal(current.length, 1);
      assert.equal(current.attr('href'), href);
    }
  }
});

test('the full ranking and model details are visible on the initial quant page', async () => {
  const response = await fetch(web.origin + '/stock/quant');
  assert.equal(response.status, 200, web.logs());
  const $ = cheerio.load(await response.text());
  assert.match($('tbody').text(), /排名样本6/);
  assert.match($('details[open] h2').text(), /模型矩阵与滚动权重分配/);
});

test('same-day research records show their separate time slots alongside links to trading and the journal', async () => {
  const response = await fetch(web.origin + '/stock/quant');
  assert.equal(response.status, 200, web.logs());
  const $ = cheerio.load(await response.text());
  const records = $('tr:contains("电网样本")');
  assert.match(records.eq(0).text(), /午间/);
  assert.match(records.eq(1).text(), /盘后/);
  const strategy = $('nav[aria-label="策略验证"]');
  assert.equal(strategy.find('a:contains("开放验证")').attr('href'), '/stock/trading');
  assert.equal(strategy.find('a:contains("投资心得")').attr('href'), '/stock/journal');
});
