import { useEffect, useRef, useState } from "react";
import { Link, useLoaderData, useNavigate, useSearchParams } from "react-router";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { eventUrl, windows, type EventBoard, type EventDetail, type EventPage, type Headline, type Reaction } from "../events";
import css from "./events.css?url";

export const handle: Screen = { tab: "stock", name: "事件追踪" };
export const links = () => [{ rel: "stylesheet", href: css }];
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const params = new URL(request.url).searchParams;
  const q = new URLSearchParams();
  for (const key of ["date", "seq", "wire", "source", "verified"]) {
    const value = params.get(key);
    if (value) q.set(key, value);
  }
  return cachedPage(60, await loadOr404<EventPage>("/api/stock/events?" + q, { signal: request.signal }));
}

export function meta() {
  return pageMeta({
    title: "事件追踪 · 新闻影响与市场验证", path: "/stock/events",
    description: "从联播报道和财联社电报查到关联板块与个股，核对首日主力净流入、后续涨跌和相对沪深 300 的表现。",
  });
}

const signed = (n: number) => (n > 0 ? "+" : "") + n.toFixed(2);
const tone = (n: number) => n > 0 ? "up" : n < 0 ? "down" : "";
const dateLabel = (d: string) => d.slice(5);
const origin = (item: Headline) => item.wire ? "财联社 " + item.time : "新闻联播 · 第 " + item.seq + " 条";
const pathFor = (item: Headline) => item.wire ? "https://www.cls.cn/detail/" + item.wire
  : "/stock/xwlb?date=" + item.date + "&seq=" + item.seq + "#segment-" + item.seq;

function EventList({ items, detail }: EventPage) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [source, setSource] = useState(params.get("source") ?? "");
  const [date, setDate] = useState(params.has("seq") || params.has("wire") ? "" : params.get("date") ?? "");
  const [verified, setVerified] = useState(params.has("verified"));
  const [open, setOpen] = useState(false);
  const needle = q.trim().toLowerCase();
  const matches = items.filter(e => (!source || (source === "wire") === !!e.wire)
    && (!date || date === e.date) && (!verified || e.observed)
    && [e.title, ...e.sectors, ...e.stocks].some(s => s.toLowerCase().includes(needle)));
  const dates = [...new Set(items.map(i => i.date))];
  const feed = useRef<HTMLElement>(null);
  useEffect(() => {
    if (params.has("seq") || params.has("wire")) return;
    setDate(params.get("date") ?? "");
    setSource(params.get("source") ?? "");
    setVerified(params.has("verified"));
    setQ("");
    setOpen(false);
  }, [params]);
  useEffect(() => { if (feed.current) feed.current.scrollTop = 0; }, [date, source, verified, needle]);
  useEffect(() => {
    const list = feed.current, active = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !active) return;
    const offset = active.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 0 || offset + active.offsetHeight > list.clientHeight) list.scrollTop += offset;
  }, [detail?.id, open]);
  return <aside className="ev-list">
    <button type="button" className="ev-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
      {open ? "收起事件列表 ↑" : "查找或切换事件 ↓"}<span>近 30 天 · {items.length} 条</span>
    </button>
    <div className="ev-browser" data-open={open}>
      <form className="ev-search" onSubmit={e => {
        e.preventDefault();
        if (matches.length) { navigate(eventUrl(matches[0].id)); setOpen(false); }
      }}>
        <input type="search" placeholder="搜新闻、板块、公司或代码" aria-label="搜索事件"
          value={q} onChange={e => setQ(e.target.value)} />
        <div className="ev-filters">
          <select aria-label="事件日期" value={date} onChange={e => setDate(e.target.value)}>
            <option value="">近 30 天</option>
            {dates.map(d => <option key={d}>{d}</option>)}
          </select>
          <select aria-label="新闻来源" value={source} onChange={e => setSource(e.target.value)}>
            <option value="">全部来源</option><option value="tv">新闻联播</option><option value="wire">财联社</option>
          </select>
        </div>
        <div className="ev-between">
          <label><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} /> 有首日实测</label>
          <span aria-live="polite">{matches.length} 条</span>
        </div>
      </form>
      <nav aria-label="新闻事件" className="ev-feed" ref={feed}>
        {!matches.length && <p className="ev-empty">没有匹配的事件，试试其他日期或关键词。</p>}
        {matches.map(e => <Link key={e.id} to={eventUrl(e.id)} onClick={() => setOpen(false)}
          aria-current={e.id === detail?.id ? "page" : undefined}>
          <span className="ev-between"><small>{dateLabel(e.date)} · {origin(e)}</small><b>{e.score} 分</b></span>
          <strong>{e.title}</strong>
          <small>{e.sectors.slice(0,2).join(" · ")}{e.observed && "　✓ 有实测"}</small>
        </Link>)}
      </nav>
    </div>
  </aside>;
}

function News({ item }: { item: EventDetail }) {
  return <section className="ev-news">
    <div className="ev-between ev-kicker">
      <span>01　新闻事件　·　{item.date}　<span className="ev-origin">{origin(item)}</span></span>
      {item.wire ? <a href={pathFor(item)} target="_blank" rel="noreferrer">财联社原文 ↗</a>
        : <Link to={pathFor(item)}>联播原文 ↗</Link>}
    </div>
    <h2>{item.title}</h2>
    {!item.timely && <p className="ev-note">历史补录或非当日分析，单独展示，不计入评分统计。</p>}
    <div className="ev-score">
      <div><h3><i>02</i>影响评分</h3><b>{item.score}</b><small> / 100</small></div>
      <div className="ev-parts">{item.parts.map(p => <div key={p.label}>
        <span>{p.label} <b>{p.points}</b>/{p.max}</span>
        <div className="ev-track"><div style={{ width: p.points / p.max * 100 + "%" }} /></div>
        <small>{p.reason}</small>
      </div>)}</div>
    </div>
    <details className="ev-note">
      <summary>分数不代表上涨概率。查看计分方法</summary>
      <p>点名并核对股票代码计 40 分，解读中有同板块公司计 30 分，仅有板块计 20 分。标题或已核实的摘录中，带单位的数量和政策监管词各计 20 分。近 7 天任一关联板块的报道按条去重，含本条每条 5 分，最多 20 分。只统计当时已收录的报道。利空也可能得高分。</p>
    </details>
  </section>;
}

function Linkage({ item, sector }: { item: EventDetail; sector: EventBoard }) {
  return <section className="ev-links">
    <h3><i>03</i>关联板块</h3>
    <nav className="ev-boards" aria-label="切换关联板块">
      {item.boards.map(b => <Link key={b.slug} to={eventUrl(item.id) + "&sector=" + encodeURIComponent(b.name)}
        preventScrollReset aria-current={b.slug === sector.slug ? "true" : undefined}>
        {b.name}{!!b.stocks.length && <span> · {b.stocks.length} 只</span>}
      </Link>)}
    </nav>
    {item.wire
      ? <p>板块采用电报发布前，站内最近一批包含这家公司的量化记录。</p>
      : <p><strong>当期解读 · {sector.direction}</strong>　{sector.excerpt ? "“" + sector.excerpt + "”" : "未匹配到逐字摘录，请核对原文。"}</p>}
    <details className="ev-trail" key={sector.slug}>
      <summary>同板块报道 · 截至本条近 7 天 {sector.recent} 条，前 7 天 {sector.previous} 条</summary>
      <p className="ev-note">近 30 天的其他相关报道，可能涉及不同项目。后续报道不计入本条评分。</p>
      {sector.related.map(r => <Link key={r.id} to={eventUrl(r.id) + "&sector=" + encodeURIComponent(sector.name)}>
        <small>{dateLabel(r.date)} · {r.wire ? "电报" : "联播"}</small><span>{r.title}</span>
      </Link>)}
      {!sector.related.length && <small>暂无其他同板块报道。</small>}
    </details>
    <h3><i>04</i>相关个股</h3>
    {sector.stocks.length ? <>
      <div className="ev-chips">{sector.stocks.map(s =>
        <a key={s.code} href={"https://data.eastmoney.com/zjlx/" + s.code + ".html"} target="_blank" rel="noreferrer">
          {s.name} <span>{s.code} ↗</span>
        </a>)}</div>
      {sector.stocks.filter(s => s.mismatch).map(s => <p key={s.code} className="ev-note">
        {s.code} 行情简称为「{s.mismatch}」，与报道中的名称不符，未合并行情。
      </p>)}
      <p className="ev-note">{item.wire ? "电报标题点名，正文中的公司简称和交易所代码均匹配。" :
        "取自当期联播解读中同板块的公司。行业关联不代表节目点名或公司实际受益。"}</p>
    </> : <p className="ev-note">当期解读未列出该板块个股，保留板块表现供核对。</p>}
  </section>;
}

function Cash({ rows, day, pending }: { rows: Reaction[]; day?: string; pending: string }) {
  const peak = Math.max(...rows.map(r => Math.abs(r.net ?? 0)));
  return <>
    <div className="ev-between"><h3><i>05</i>资金流向</h3><small>{day ? day + " · " : ""}首日主力净额</small></div>
    <div className="ev-money">{rows.map((r,i) => {
      const amount = r.net;
      const width = amount && peak ? Math.abs(amount) / peak * 50 : 0;
      return <div key={i}>
        <span>{!i && <small>板块 · </small>}{r.name}</span>
        <span className="ev-scale" aria-hidden="true">{amount != null &&
          <span data-move={tone(amount)} style={{ width: width + "%", left: (amount < 0 ? 50 - width : 50) + "%" }} />}</span>
        {amount == null ? <small>{day ? "缺净额" : pending}</small>
          : <b data-move={tone(amount)}>{Math.abs(amount) < 0.1 ? signed(amount * 10000) + " 万" : signed(amount) + " 亿"}</b>}
      </div>;
    })}</div>
  </>;
}

function Results({ item, sector }: { item: EventDetail; sector: EventBoard }) {
  const rows = [sector.board, ...sector.stocks];
  const day = item.horizons[0]?.date;
  const pending = item.base ? "待收盘" : "缺基准";
  const first = sector.board.changes[0];
  return <section className="ev-results">
    <Cash rows={rows} day={day} pending={pending} />
    <div className="ev-between"><h3><i>06</i>后续市场表现验证</h3><small>涨跌幅 / 相对沪深 300</small></div>
    {day && first && sector.board.net != null && <p className="ev-verdict">首日{sector.board.name}
      {sector.board.net > 0 ? "主力净流入" : sector.board.net < 0 ? "主力净流出" : "主力净额为零"}，
      {Math.abs(first.excess) < 0.005 ? "与沪深 300 基本持平" :
        (first.excess > 0 ? "跑赢" : "跑输") + "沪深 300 " + Math.abs(first.excess).toFixed(2) + " 个百分点"}。</p>}
    <table>
      <thead><tr><th>观察对象</th>{windows.map((n,i) => <th key={n}>{n} 日<small>
        {item.horizons[i] && dateLabel(item.horizons[i]!.date)}</small></th>)}</tr></thead>
      <tbody>
        {rows.map((r,j) => <tr key={j}>
          <th scope="row">{r.name}<small>{j ? r.code : "板块"}</small></th>
          {r.changes.map((c,i) => <td key={i}>{c
            ? <><b data-move={tone(c.change)}>{signed(c.change)}%</b><small>{signed(c.excess)}</small></>
            : <small>{item.horizons[i] ? "缺行情" : pending}</small>}</td>)}
        </tr>)}
        <tr><th scope="row">沪深 300<small>基准</small></th>{item.horizons.map((h,i) => <td key={i}>
          {h ? <b data-move={tone(h.index)}>{signed(h.index)}%</b> : <small>{pending}</small>}
        </td>)}</tr>
      </tbody>
    </table>
    <p className="ev-note">{item.base && "以 " + item.base + " 收盘为基准。"}从报道日后的首个交易日起算，第二行是相对沪深 300 的超额涨跌，单位为百分点。</p>
    <p className="ev-note">{sector.source ? "板块取自" + sector.source + "。" : day ? "缺同名或可唯一匹配的板块收盘记录。" : ""}
      {!item.wire && <Link to={"/stock/funds?news=" + item.date + "#broadcast"}>查看当期板块对照 →</Link>}
    </p>
  </section>;
}

function Review({ stats, checked }: EventPage) {
  return <details className="ev-review">
    <summary>高分事件之后，个股相对大盘的波动更大吗？</summary>
    <p>按影响分列出近 30 天已到期的样本。先取每只个股相对沪深 300 超额涨跌的绝对值，再按事件平均。数值越大，偏离大盘越多，涨跌都计入。</p>
    <table>
      <thead><tr><th>影响分</th>{windows.map(n => <th key={n}>{n} 日</th>)}</tr></thead>
      <tbody>{stats.filter(s => s.terms[0].count > 0).map(s => <tr key={s.score}><th scope="row">{s.score}</th>
        {s.terms.map((t,i) => <td key={i}>{t.mean != null ? <>{t.mean.toFixed(2)}<small>{t.count} 条</small></> : "—"}</td>)}</tr>)}</tbody>
    </table>
    {!stats.some(s => s.terms[0].count > 0) && <p>暂无完整样本。</p>}
    <p className="ev-note">单位为百分点。只采用当日入库且关联个股行情齐全的事件。多条报道可能关联相同公司或重叠日期，样本不独立，不能证明因果关系。</p>
    <p className="ev-note">个股主力净额来自东方财富，收盘价采用东方财富、腾讯或新浪的不复权日线。除权除息会影响涨跌幅。{checked && "个股快照更新于 " + beijingDate(checked) + " " + beijingTime(checked) + "。"}</p>
  </details>;
}

export default function Events() {
  const data = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const item = data.detail;
  const sector = item?.boards.find(b => b.name === params.get("sector"))
    ?? item?.boards.find(b => b.board.net != null && b.board.changes[0] && b.stocks.some(s => s.net != null && s.changes[0]))
    ?? item?.boards[0];
  return <div className="ev">
    <header className="ev-between">
      <div><h1 data-page-title="">事件追踪</h1><p>近 30 天 · 按日期和影响分排列{data.through && <span className="ev-origin"> · 行情截至 {data.through}</span>}</p></div>
      <nav><Link to="/stock/events">最新事件</Link>
        {data.items.some(e => e.observed) && <Link to="/stock/events?verified=1">查看首日实测 →</Link>}
      </nav>
    </header>
    <div className="ev-layout">
      <EventList {...data} />
      <div className="ev-reading">
        {item && sector ? <article key={item.id}>
          <News item={item} />
          <Linkage item={item} sector={sector} />
          <Results item={item} sector={sector} />
        </article> : <p className="ev-empty">当前选择没有可用事件。<Link to="/stock/events">查看最近 30 天 →</Link></p>}
        <Review {...data} />
      </div>
    </div>
  </div>;
}
