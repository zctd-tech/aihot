import { useState } from "react";
import { Link, useLoaderData, useSearchParams } from "react-router";
import { apiGet, cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import {
  band, bands, benchmark, csiLink, metrics, nextLevel, toCents, valuationRank,
  type Metric, type Reading, type Reference, type ValuationPage,
} from "../valuation";
import { broadcastUrl, coverage, pilots, type BroadcastPage, type BroadcastSummary } from "../broadcast";
import { Broadcast } from "./broadcast";
import css from "./valuation.css?url";

export const handle: Screen = { tab: "stock", name: "核心估值" };
export const links = () => [{ rel: "stylesheet", href: css }];
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const params = new URL(request.url).searchParams;
  const view = params.get("view");
  const candidate = params.get("index") ?? "";
  const themed = params.get("scope") === "theme";
  const code = (themed ? pilots.includes(candidate) : Object.hasOwn(coverage, candidate)) ? candidate : pilots[0];
  const date = params.get("date");
  const query = new URLSearchParams({ code });
  if (date) query.set("date", date);
  if (themed) query.set("scope", "theme");
  const optional = async <T,>(suffix: string) => {
    try {
      return (await apiGet<{ data: T | null }>("/api/stock/valuation/broadcast?" + suffix, { signal: request.signal })).data;
    } catch (error) {
      if (request.signal.aborted) throw error;
      return null;
    }
  };
  const [page, summary, news] = await Promise.all([
    loadOr404<ValuationPage>("/api/stock/valuation", { signal: request.signal }),
    view === "broadcast" || view === "compare" || view === "method" ? null : optional<BroadcastSummary>("summary=1"),
    view === "broadcast" ? optional<BroadcastPage>(query.toString()) : null,
  ]);
  return cachedPage(60, { page, summary, news, code });
}

export function meta() {
  return pageMeta({
    title: "核心估值 · 全球指数",
    description: "按市盈率、市净率、股息率和市销率观察全球指数的历史位置，核对估值差异，试算分批价格。",
    path: "/stock/valuation",
  });
}

const views = { latest: "最新估值", broadcast: "联播联动", compare: "原图核验", method: "方法与试算" };
const proxies: Record<string, string> = { NDX: "QQQ", SPX: "SPY", DJIA: "DIA" };
const sources = { bfw: "百分位", csi: "中证指数", pingan: "平安证券", proxy: "WorldPEratio", none: "暂缺" };
const unit = (m: Metric) => m === "DY" ? "%" : "倍";
const pct = (n: number) => n.toFixed(1) + "%";
const signed = (n: number, digits: number) => (n > 0 ? "+" : "") + n.toFixed(digits);
const searchable = (r: Reference, q: string) =>
  !q.trim() || [r.name, r.code, r.on, r.off, proxies[r.code]].some((s) => s?.toLowerCase().includes(q.trim().toLowerCase()));

function Tag({ rank }: { rank: number }) {
  const i = band(rank);
  return <span className="cv-tag" data-band={i}>{bands[i]}</span>;
}

function Ruler({ rank }: { rank: number }) {
  return (
    <span className="cv-ruler">
      <span className="cv-track" aria-hidden="true">
        {bands.map((name, i) => <i key={name} data-band={i} />)}
        <b style={{ left: pct(rank) }} />
      </span>
      <strong>{pct(rank)}</strong>
    </span>
  );
}

function Distribution({ ranks, selected, select }: { ranks: number[]; selected: number; select: (n: number) => void }) {
  const counts = bands.map((_, i) => ranks.filter((n) => band(n) === i).length);
  return (
    <div className="cv-distribution">
      <div className="cv-between"><strong>估值分布</strong><small>{ranks.length} 只 · 点击档位筛选</small></div>
      <div className="cv-distribution-bar" aria-hidden="true">
        {counts.map((n, i) => n > 0 && <span key={i} data-band={i} style={{ flex: n }} />)}
      </div>
      <div className="cv-legend">
        {bands.map((label, i) => (
          <button key={label} type="button" data-band={i} aria-pressed={selected === i}
            onClick={() => select(selected === i ? -1 : i)} disabled={!counts[i]}>
            <i />{label}<strong>{counts[i]}</strong>
          </button>
        ))}
      </div>
    </div>
  );
}

function sourceInfo(row: Reference, r: Reading) {
  if (row.source === "bfw") return [row.code === "HSTECH" || row.code === "000688" ? "可用历史 · 日" : "近 10 年 · 日", "https://baifenwei.com/index/" + row.key + "/"];
  if (row.source === "csi") return [(r.count! < 2200 ? "自 " + r.start!.slice(0, 4) : "近 10 年") + " · 日", csiLink(row.code, r.date)];
  if (row.source === "proxy") return [proxies[row.code] + " 估算 · 月", "https://worldperatio.com/index/" + row.key + "/"];
  return ["最长 5 年 · 周", "https://m.stock.pingan.com/omm/phonex/indexZone/light.html"];
}

function FundRefs({ row }: { row: Reference }) {
  if (row.off === "-" && row.on === "-") return <span>原图没有对应基金</span>;
  return <span>原图基金{row.proxyFund && "（近似）"}　场内 {row.on}　场外 {row.off}</span>;
}

function Quote({ row, reading: r, missed, stale, summary }: {
  row: Reference; reading?: Reading; missed: boolean; stale: boolean; summary: BroadcastSummary | null;
}) {
  const pulse = summary?.codes[row.code];
  const [label, url] = r ? sourceInfo(row, r) : ["", ""];
  return (
    <details className="cv-quote">
      <summary className="cv-grid">
        <span className="cv-name">{row.name}<small>{row.code.includes("-") ? "" : row.code} {row.source === "proxy" && "· ETF 估算"}</small></span>
        <span className="cv-metric">{row.metric}</span>
        {r ? <>
          <span className="cv-value">{r.value.toFixed(2)}<small>{unit(row.metric)}</small></span>
          <Ruler rank={r.rank} />
          <Tag rank={r.rank} />
          <span className="cv-horizon">{label}<small>{r.date}{missed ? " · 上次数据" : stale && " · 较早"}</small></span>
        </> : <span className="cv-missing">{row.source === "none" ? "暂无同口径数据" : "暂未取得数据"} · 不参与分档</span>}
        {pulse ? <Link className="cv-pulse" to={broadcastUrl(row.code) + "#lb-evidence"}
          aria-label={row.name + "近七日联播 " + pulse.recent + " 条，查看报道"}>
          <span>联播 </span>{pulse.recent} 条 ↗
        </Link> : <span className="cv-pulse cv-off" title={summary ? "暂无明确的行业映射" : "联播数据暂缺"}>—</span>}
        <span className="cv-chevron" aria-hidden="true">⌄</span>
      </summary>
      <div className="cv-details">
        {r && <>
          <a href={url} target="_blank" rel="noreferrer">{sources[row.source]} ↗</a>
          <span>{r.count ? r.start + " 至 " + r.date + " · " + r.count + " 个观测值" : "采用来源公布的近十年内分位，未披露完整样本数"}</span>
          {row.metric === "DY" && <span>股息率原始分位 {pct(100 - r.rank)}，已反向显示</span>}
          {row.source === "proxy" && <span>以 {proxies[row.code]} 的月度市盈率估算，与指数官方口径有差异。</span>}
        </>}
        <FundRefs row={row} />
        {pulse && summary && <Link to={broadcastUrl(row.code) + "#lb-evidence"}>
          联播截至 {summary.date} · 近 7 天 {pulse.recent} 条，涉及 {pulse.days} 个播出日 · 前 7 天 {pulse.previous} 条 · 查看原文 →
        </Link>}
      </div>
    </details>
  );
}

function Search({ q, setQ }: { q: string; setQ: (s: string) => void }) {
  return <input type="search" placeholder="搜索指数或基金代码" aria-label="搜索指数或基金代码"
    value={q} onChange={(e) => setQ(e.target.value)} />;
}

function Latest({ universe, snapshot, today, summary }: ValuationPage & { summary: BroadcastSummary | null }) {
  const [metric, setMetric] = useState("");
  const [kind, setKind] = useState("all");
  const [q, setQ] = useState("");
  const [tier, setTier] = useState(-1);
  const [order, setOrder] = useState("default");
  const values = snapshot?.readings ?? {};
  const anchor = values["000985"];
  const rates = snapshot?.yields;
  const dates = Object.values(values).map((r) => r.date).sort();
  const asOf = dates.at(-1);
  const stale = (date: string) => Date.parse(today) - Date.parse(date) > 7 * 86400000;
  const category = (r: Reference) => !values[r.code] ? "none" :
    r.source === "pingan" ? "weekly" : r.source === "proxy" ? "proxy" : "daily";
  const kinds = { all: "全部口径", daily: "指数日频", weekly: "指数周频", proxy: "ETF 估算", none: "暂无数据" };
  const rows = universe.filter((r) => (!metric || r.metric === metric) &&
    (kind === "all" || category(r) === kind) && searchable(r, q));
  const ranks = rows.filter((r) => values[r.code] && (kind !== "all" || r.source !== "proxy")).map((r) => values[r.code].rank);
  const visible = rows.filter((r) => tier < 0 || (values[r.code] && band(values[r.code].rank) === tier && (kind !== "all" || r.source !== "proxy")));
  visible.sort((a, b) => {
    const left = values[a.code], right = values[b.code];
    if (!left || !right) return Number(!left) - Number(!right);
    if (order === "default") return Number(a.source === "proxy") - Number(b.source === "proxy");
    return (left.rank - right.rank) * (order === "asc" ? 1 : -1);
  });
  const reset = () => { setQ(""); setMetric(""); setKind("all"); setTier(-1); setOrder("default"); };
  const counts = (key: string) => universe.filter((r) => category(r) === key).length;
  return <>
    {!asOf ? <div className="cv-note">还没有发布当期数据。<Link to="?view=compare">查看 11 月 11 日的历史核验 →</Link></div> : <>
      <div className="cv-status">
        <span>数据截至 {asOf}{dates[0] !== asOf && " · 各指数日期见表内"}</span>
        <span>指数 {counts("weekly") + counts("daily")}　ETF 估算 {counts("proxy")}　暂无 {counts("none")}</span>
      </div>
      {(stale(asOf) || !!snapshot?.missed.length) && <p className="cv-note">部分数据已过期或更新失败。保留上次有效值，具体日期见各行。</p>}
      <div className="cv-panel cv-summary">
        <div className="cv-anchor">
          <div className="cv-between"><strong>中证全指</strong><small>A 股市场参考</small></div>
          {anchor ? <>
            <div><b>{pct(anchor.rank)}</b><Tag rank={anchor.rank} /></div>
            <small>PE {anchor.value.toFixed(2)} 倍 · {anchor.date} · 中证指数</small>
          </> : <p>暂无数据</p>}
        </div>
        <Distribution ranks={ranks} selected={tier} select={setTier} />
      </div>
    </>}
    {rates && <div className="cv-bonds">
      <small><a href="https://data.eastmoney.com/cjsj/zmgzsyl.html" target="_blank" rel="noreferrer">10 年期国债 ↗</a>　{rates.date}</small>
      <span>中国 <b>{rates.cn.toFixed(2)}%</b></span><span>美国 <b>{rates.us.toFixed(2)}%</b></span>
      <span>中美利差 <b>{signed(rates.cn - rates.us, 2)} 个百分点</b></span>
    </div>}
    <div className="cv-toolbar">
      <div className="cv-switch" aria-label="主指标">
        {["", "PE", "PB", "DY", "PS"].map((m) => <button type="button" key={m} aria-pressed={metric === m} onClick={() => {
          setMetric(m); setTier(-1);
        }}>{m ? metrics[m as Metric] : "全部"}</button>)}
      </div>
      <div className="cv-controls">
        <Search q={q} setQ={(s) => { setQ(s); setTier(-1); }} />
        <select value={kind} onChange={(e) => { setKind(e.target.value); setTier(-1); }} aria-label="数据口径">
          {Object.entries(kinds).map(([key, label]) => <option value={key} key={key}>{label} {key === "all" ? universe.length : counts(key)}</option>)}
        </select>
        <select value={order} onChange={(e) => setOrder(e.target.value)} aria-label="排序方式">
          <option value="default">默认顺序</option><option value="asc">分位从低到高</option><option value="desc">分位从高到低</option>
        </select>
      </div>
    </div>
    <div className="cv-caption">
      <span>{visible.length} 只{tier >= 0 && " · " + bands[tier]}　{kind === "all" ? "分布合计日频与周频指数，排除 ETF 估算及缺数项。" : "按当前筛选范围统计。"}股息率分位已反向。</span>
      {(q || metric || tier !== -1 || kind !== "all" || order !== "default") && <button type="button" onClick={reset}>清空筛选</button>}
    </div>
    {summary && <div className="cv-caption"><Link to="?view=broadcast">新闻联播 · 截至 {summary.date} 的 7 天覆盖 {summary.recentEpisodes} 期，{Object.keys(summary.codes).length} 只指数有行业映射。破折号表示未映射。查看变化 →</Link></div>}
    <div className="cv-panel">
      <div className="cv-grid cv-tablehead"><span>指数名称</span><span>指标</span><span className="cv-value">最新值</span><span>历史分位 · 低 → 高</span><span>估值判断</span><span>口径与数据日</span><span>联播 · 7 日</span></div>
      {visible.map((row) => <Quote key={row.code} summary={summary} row={row} reading={values[row.code]} missed={!!snapshot?.missed.includes(row.code)}
        stale={!!values[row.code] && stale(values[row.code].date)} />)}
      {!visible.length && <div className="cv-empty">没有匹配的指数。<button type="button" onClick={reset}>查看全部</button></div>}
    </div>
    <p className="cv-caption">展开指数查看来源、样本与原图基金代码。不同采样周期的分位不宜直接比较。</p>
  </>;
}

function Compare({ universe }: ValuationPage) {
  const [tab, setTab] = useState("csi");
  const [q, setQ] = useState("");
  const [diff, setDiff] = useState(false);
  const checks = universe.filter((r) => r.csi);
  const raw = universe.filter((r) => r.lx);
  const sameBand = (row: Reference) => band(row.rank) === band(valuationRank(row.csi!, row.metric));
  const same = (v: number, ref: number) => toCents(v) === toCents(ref);
  const sameValue = (row: Reference) => same(row.lx!.day, row.reference);
  const match = checks.filter(sameBand).length;
  const hits = raw.filter(sameValue).length;
  const prev = raw.filter((r) => same(r.lx!.prev, r.reference)).length;
  const options = [["csi", "独立复算", checks.length], ["raw", "主指标对照", raw.length], ["ref", "原图样本", universe.length]] as const;
  const isCSI = tab === "csi", isRaw = tab === "raw";
  const visible = (isCSI ? checks : isRaw ? raw : universe).filter((r) =>
    searchable(r, q) && (!diff || (isCSI ? !sameBand(r) : !sameValue(r))));
  return <>
    <section className="cv-panel cv-audit">
      <div><small>核验日 · 2026 年 11 月 11 日</small>
        <h2>分档规则吻合，估值数值有差异</h2>
        <p>取自研究员雷牛牛的指数估值观察表。按图中已给分位重新分档，四档数量依次为
          {bands.map((_, i) => universe.filter((r) => band(r.rank) === i).length).join(" / ")}。这一步只检验分档规则。</p>
      </div>
      <div><b>{match}<small> / {checks.length}</small></b><span>独立复算同档</span></div>
      <div><b>{hits}<small> / {raw.length}</small></b><span>同日主指标一致</span></div>
    </section>
    <div className="cv-toolbar">
      <div className="cv-switch">{options.map(([id, label, count]) =>
        <button type="button" key={id} aria-pressed={tab === id} onClick={() => { setTab(id); setDiff(false); setQ(""); }}>{label} {count}</button>)}
      </div>
      <div className="cv-controls">
        {tab !== "ref" && <label><input type="checkbox" checked={diff} onChange={(e) => setDiff(e.target.checked)} /> 只看{isCSI ? "跨档" : "差异"}</label>}
        <Search q={q} setQ={setQ} />
      </div>
    </div>
    <p className="cv-explain">{isCSI
      ? "本表统一按中证指数日线 PE 复算，最新页部分指数取自其他来源。分位差为复算减原图，单位为百分点。中证 A500、红利质量的可用历史不足 10 年。点击指数查看日线。"
      : isRaw ? "理杏仁总市值加权数值统一保留两位小数。11 月 10 日有 " + prev + " 只吻合，11 日有 " + hits + " 只吻合。仅核对指标值，未采用网站默认分位。"
      : "仅为历史对照。主分位按原图抄录，档位由本站重算。带 * 的基金为图中标记的近似品种，代码仅供核对。"}
    </p>
    <span className="cv-scroll-tip">左右滑动表格查看全部列 ↔</span>
    <div className="cv-panel cv-audit-table" role="region" aria-label="估值核验明细" tabIndex={0}>
      <table>
        <thead><tr><th>指数 / 指标</th>
          {isCSI ? <><th>原图 PE</th><th>中证 PE</th><th>原图分位</th><th>复算分位</th><th>分位差</th><th>样本日数</th><th>结果</th></> :
            isRaw ? <><th>原图值</th><th>11 月 10 日</th><th>11 月 11 日</th><th>同日差</th><th>结果</th></> :
            <><th>原图值</th><th>估值分位</th><th>复核档位</th><th>场内基金</th><th>场外基金</th></>}
        </tr></thead>
        <tbody>{visible.map((r) => {
          const rank = r.csi ? valuationRank(r.csi, r.metric) : null;
          const url = isCSI ? csiLink(r.code, benchmark) : isRaw ? r.lx?.url : null;
          const matches = isCSI ? sameBand(r) : isRaw ? sameValue(r) : true;
          return <tr key={r.code}>
            <th scope="row">{url ? <a href={url} rel="noreferrer" target="_blank">{r.name} ↗</a> : r.name}<small>{r.metric}</small></th>
            <td>{r.reference.toFixed(2)}{r.metric === "DY" && "%"}</td>
            {isCSI && r.csi && rank !== null ? <>
              <td>{r.csi.value.toFixed(2)}</td><td>{pct(r.rank)}</td><td><strong>{pct(rank)}</strong></td>
              <td>{signed(Number(rank.toFixed(1)) - r.rank, 1)}</td>
              <td title={r.csi.start + " 起，低于当日 " + r.csi.below + " 天，相同 " + r.csi.equal + " 天"}>{r.csi.count}</td>
            </> : isRaw && r.lx ? <>
              <td>{(toCents(r.lx.prev) / 100).toFixed(2)}{r.metric === "DY" && "%"}</td>
              <td>{(toCents(r.lx.day) / 100).toFixed(2)}{r.metric === "DY" && "%"}</td>
              <td>{signed((toCents(r.lx.day) - toCents(r.reference)) / 100, 2)}{r.metric === "DY" && " 个百分点"}</td>
            </> : <>
              <td>{pct(r.rank)}</td><td><Tag rank={r.rank} /></td>
              <td>{r.on}{r.proxyFund && "*"}</td><td>{r.off}{r.proxyFund && "*"}</td>
            </>}
            {tab !== "ref" && <td><span className={matches ? "cv-match" : "cv-diff"}>{isCSI ? (matches ? "同档" : "跨档") : (matches ? "一致" : "不同")}</span></td>}
          </tr>;
        })}</tbody>
      </table>
      {!visible.length && <div className="cv-empty">没有匹配的记录</div>}
    </div>
    <p className="cv-caption">原图国债栏取 2026 年 11 月 10 日。中国 1.60%，美国 4.98%，中美利差 −3.38 个百分点，均与公开数据按两位小数核对一致。</p>
    <p className="cv-caption">显示 {visible.length} 条。两项核验的样本有重叠，不合并计算一致率。原表的 70.6% 是中证全指 PE 分位。</p>
  </>;
}

function Method() {
  const [anchor, setAnchor] = useState("1.0000");
  const [budget, setBudget] = useState("10000");
  const [parts, setParts] = useState("10");
  const n = Number(parts);
  const valid = Number.isInteger(n) && n >= 2 && n <= 30 && Number(anchor) > 0 && Number(anchor) <= 1e8
    && Number(budget) >= n * 0.01 && Number(budget) <= 1e10;
  return <div className="cv-methods">
    <section className="cv-panel">
      <h2>怎么看估值分位</h2>
      <p>每只指数只用一个主指标，与自身历史比较。中证全指单独反映 A 股市场位置，不能代表海外市场。</p>
      {[
        ["PE", "市盈率", "宽基和盈利相对稳定的指数。利润骤降时，PE 可能被动升高。"],
        ["PB", "市净率", "周期、消费与医药等板块。净资产减值、盈利能力变化都会影响可比性。"],
        ["DY", "股息率", "红利策略。估值分位等于 100% 减去股息率分位，分红削减会改变结论。"],
        ["PS", "市销率", "互联网和信息技术。营收增长不保证利润率改善。"],
      ].map(([m, title, text]) => <p key={m}><strong>{m} · {title}</strong>　{text}</p>)}
      <h3>分位口径</h3>
      <p>自算分位 =（低于当日的样本数 + 0.5 × 相同样本数）÷ 有效样本数。计入当日，最多回看十年，只用正值，少于 52 个观测不分档。未满十年按可用区间计算。</p>
      <p>≤ 20% 为低估，超过 20% 且低于 50% 为合理偏低，50% 至不足 80% 为合理偏高，≥ 80% 为高估。分档先于显示取整。</p>
      <p>中证指数用日线 PE，百分位网按其近十年内日频分位展示。平安证券采用近五年内的周度数据。美股三项来自 WorldPEratio，以跟踪 ETF 估计月度 PE。样本长度、权重和盈利口径不同都可能造成跨档。</p>
    </section>
    <section className="cv-panel">
      <h2>4% 定投法 · 分批试算</h2>
      <p>估值决定观察范围，跌幅决定下一笔价格。以同一标的上一笔实际买入价为基准，每下跌 4% 计算一档。下表假设每次恰好按阈值成交。</p>
      <div className="cv-fields">
        <label>首笔价格<input type="number" min="0" step="any" value={anchor} onChange={(e) => setAnchor(e.target.value)} /></label>
        <label>总预算（元）<input type="number" min="0" step="any" value={budget} onChange={(e) => setBudget(e.target.value)} /></label>
        <label>份数（含首笔）<input type="number" min="2" max="30" value={parts} onChange={(e) => setParts(e.target.value)} /></label>
      </div>
      {valid ? <>
        <div className="cv-note" aria-live="polite">第二笔阈值 <b>{nextLevel(Number(anchor)).toFixed(4)}</b>　每份约 <b>{(Number(budget) / n).toFixed(2)}</b> 元</div>
        <div className="cv-steps">
          <table><thead><tr><th>份次</th><th>价格</th><th>较首笔</th><th>累计投入（元）</th></tr></thead>
            <tbody>{Array.from({ length: n }, (_, i) => <tr key={i}><th scope="row">{i + 1}</th>
              <td>{nextLevel(Number(anchor), i).toFixed(4)}</td>
              <td>{pct((nextLevel(1, i) - 1) * 100)}</td><td>{(Number(budget) * (i + 1) / n).toFixed(2)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <p>第 {n} 份在较首笔下跌 {pct((1 - nextLevel(1, n - 1)) * 100)} 时用完预算。之后仍可能继续下跌，反弹过早也可能只投入少量资金。</p>
      </> : <p role="alert">请输入有效的价格、预算和 2 至 30 的整数份数。</p>}
      <p>按原图，低估区重点观察，合理偏低区有条件参与，合理偏高区持有或小幅减仓，高估区考虑分批退出。仅作规则演示，未计费率、溢价和最小交易单位，不会下单。</p>
      <small>微信正文未核实，依据原图、<a href="https://xueqiu.com/1852468973/247807297" target="_blank" rel="noreferrer">作者的公开说明</a>和<a href="https://github.com/Koko-ry/fund-monitor" target="_blank" rel="noreferrer">公开实现</a>整理。示例参数可调。<br />
        微信参考　<a href="https://mp.weixin.qq.com/s/D2ip6hLNuRFpe1H2zNzQqg" target="_blank" rel="noreferrer">估值方法 ↗</a>　<a href="https://mp.weixin.qq.com/s/8Dhofw5taUPL_teHoYJ8-w" target="_blank" rel="noreferrer">4% 定投法 ↗</a></small>
    </section>
  </div>;
}

export default function CoreValuation() {
  const { page, summary, news, code } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const selected = params.get("view");
  const view = selected === "broadcast" || selected === "compare" || selected === "method" ? selected : "latest";
  return <div className="cv">
    <header>
      <h1>全球核心指数估值</h1>
      <nav aria-label="估值视图">
        {Object.entries(views).map(([k, label]) => <Link key={k} to={k === "latest" ? "/stock/valuation" : "?view=" + k}
          aria-current={k === view ? "page" : undefined}>{label}</Link>)}
      </nav>
    </header>
    {view === "compare" ? <Compare {...page} /> : view === "method" ? <Method /> : view === "broadcast"
      ? <Broadcast page={page} news={news} code={code} seq={Number(params.get("seq"))} />
      : <Latest {...page} summary={summary} />}
  </div>;
}
