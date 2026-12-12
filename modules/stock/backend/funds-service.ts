import { setTimeout as wait } from "node:timers/promises";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { valuationPage } from "./valuation-service.ts";
import { fundsSchema, mergeByDay, spread, type Funds, type Derivative } from "./funds-model.ts";
import { refreshEventPrices } from "./event-prices.ts";
import { refreshStudy } from "./funds-study-service.ts";
import * as feeds from "./funds-sources.ts";

export const fundsPublication = moduleSnapshot<Funds>("stock-funds", raw => fundsSchema.parse(raw));

export async function refreshFunds() {
  const now = Date.now(), today = beijingDate(now), clock = beijingTime(now);
  // Never attach today's live stock list to yesterday's close.
  if (clock >= "09:00" && clock < "16:30") return { skipped: "只采集收盘行情" };
  const last = await fundsPublication.read();
  const sessions = await feeds.indexDays("sh000300", 65, today);
  const latest = sessions.at(-1)!;
  const date = latest.date;
  if (last && last.sessions.at(-1)!.date > date) throw Error("指数交易日倒退，保留原快照");
  const prev = sessions.at(-2)!.date;
  const next: Funds = { ...last, checked: new Date(now).toISOString(), missed: [], sessions,
    contexts: last?.contexts ?? [], history: last?.history ?? [], derivatives: last?.derivatives ?? [] };
  const missed = (name: string, error: unknown) => {
    next.missed.push(name);
    console.warn("[stock/funds]", name, error instanceof Error ? error.message.slice(0, 160) : "采集失败");
  };
  async function record<K extends "volume" | "money" | "operation" | "cd" | "fx" | "gdp" | "hsi" | "holders" | "etf">(
    key: K, name: string, job: Promise<NonNullable<Funds[K]>>,
  ) {
    try {
      const value = await job;
      fundsSchema.shape[key].parse(value);
      const old = next[key];
      if (old && "date" in old && "date" in value && old.date > value.date) throw Error("观察日期倒退");
      next[key] = value;
    } catch (e) { missed(name, e); }
  }
  async function breadth() {
    if (last?.history.at(-1)?.date === date) return;
    try {
      next.history = mergeByDay(next.history, [await feeds.marketClose(latest)], 2500);
    } catch (e) { missed("全市场行情", e); }
  }
  async function derivatives() {
    const rows: Derivative[] = [];
    for (const session of sessions.slice(-5).reverse()) {
      if (next.derivatives.some(d => d.date === session.date)) continue;
      if (rows.length) await wait(650);
      try {
        rows.push(fundsSchema.shape.derivatives.element.parse(await feeds.derivative(session)));
      } catch (e) { missed("中金所 " + session.date, e); break; }
    }
    next.derivatives = mergeByDay(next.derivatives, rows, 60);
  }
  await Promise.all([
    breadth(), derivatives(),
    record("money", "中国货币网", feeds.repurchase(today)),
    record("operation", "央行公告", feeds.latestOperation(today)),
    record("fx", "离岸人民币", feeds.currency(today)),
    record("hsi", "恒生指数", feeds.hangSeng(today)),
    record("gdp", "年度 GDP", feeds.annualGdp(today)),
    record("holders", "股东披露", feeds.positions(today)),
    next.cd?.date === date || record("cd", "存单", feeds.certificate(date)),
    next.volume?.date === date || record("volume", "沪深成交量", feeds.indexVolume(sessions)),
    next.etf?.date === date || record("etf", "宽基份额", feeds.etfFlow(date, prev)),
  ]);
  // Store only like-dated observations. Historical episodes must not inherit current conditions.
  const { snapshot } = await valuationPage();
  const reading = snapshot?.readings["000300"];
  const context = next.contexts.find(r => r.date === date) ?? { date };
  if (reading?.date === date) context.peRank = reading.rank;
  if (next.money?.date === date) context.dr007 = next.money.dr007;
  if (next.etf?.date === date) context.etfRate = next.etf.rate;
  const premium = spread(next.history.find(r => r.date === date), snapshot?.yields);
  if (premium != null) context.premium = premium;
  next.contexts = mergeByDay(next.contexts, [context], 65);
  await fundsPublication.publish(next);
  // The study has its own snapshot. A history-provider outage cannot hold back the main page.
  const study = await refreshStudy(sessions).catch((error: unknown) => {
    console.warn("[stock/funds] 联播回测", error instanceof Error ? error.message.slice(0,160) : "刷新失败");
    return { failed: true };
  });
  const events = await refreshEventPrices(sessions).catch((error: unknown) => {
    console.warn("[stock/funds] 事件个股行情", error instanceof Error ? error.message.slice(0,160) : "刷新失败");
    return { failed: true };
  });
  return { date, listed: next.history.at(-1)?.listed, missed: next.missed, study, events };
}
