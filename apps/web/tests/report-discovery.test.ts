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
  if (url.pathname.startsWith('/api/stock/')) {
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
