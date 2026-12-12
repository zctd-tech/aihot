import { useState } from "react";
import { Link, useLoaderData, useNavigate } from "react-router";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { broadcastUrl } from "../broadcast";
import type { PolicyPage } from "../policy";
import css from "./policy.css?url";

export const handle: Screen = { tab: "stock", name: "政策风向" };
export const links = () => [{ rel: "stylesheet", href: css }];
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const params = new URL(request.url).searchParams;
  const q = new URLSearchParams();
  const date = params.get("date"), index = params.get("index");
  if (date) q.set("date", date);
  if (index) q.set("code", index);
  for (const key of ["q","issue","offset"]) {
    const v = params.get(key);
    if (v) q.set(key,v);
  }
  return cachedPage(60, await loadOr404<{ data: PolicyPage | null }>("/api/stock/policy?" + q, { signal: request.signal }));
}

export function meta() {
  return pageMeta({
    title: "政策风向 · 新闻联播与产业跟踪",
    description: "逐条核对联播中的产业变化，查看板块资金、指数估值和政策落地证据。",
    path: "/stock/policy",
  });
}

type Row = PolicyPage["rows"][number];
const md = (day: string) => day.slice(5);
const position = (r: {seq: number; order?: number}) => r.order && r.seq !== r.order
  ? "站内第 " + r.seq + " 条 · 央视目录第 " + r.order + " 条" : "第 " + r.seq + " 条";
const signed = (n: number, digits = 0) => (n > 0 ? "+" : "") + n.toFixed(digits);
const duration = (seconds: number) => Math.floor(seconds / 60) + "分" + String(seconds % 60).padStart(2, "0") + "秒";
const policy = (code: string, date: string) => "/stock/policy?date=" + date + "&index=" + code;
const story = (day: string, seq: number) => "/stock/xwlb?date=" + day + "&seq=" + seq + "#segment-" + seq;
const funds = (d: string) => "/stock/funds?news=" + d + "#broadcast";
const value = (code: string, date: string) => broadcastUrl(code, date) + "#lb-evidence";
const delta = (r: Row) => r.recent - r.previous;
const full = (p: PolicyPage) => p.recentEpisodes === 7 && p.previousEpisodes === 7;
const sections = [["daily", "今日变化"], ["heat", "产业热度"], ["flow", "资金背离"], ["watch", "低估观察"], ["trail", "兑现进度"]];

function Toggle({ label, options, selected, change }: {
  label: string; options: string[]; selected: number; change: (index: number) => void;
}) {
  return <div className="pd-toggle" role="group" aria-label={label}>
    {options.map((name,i) => <button type="button" key={name} aria-pressed={selected === i} onClick={() => change(i)}>{name}</button>)}
  </div>;
}
function Expand({ count, on, toggle }: { count: number; on: boolean; toggle: () => void }) {
  return count > 0 ? <button className="pd-more" type="button" aria-expanded={on} onClick={toggle}>
    {on ? "收起 ↑" : "展开其余 " + count + " 条 ↓"}</button> : null;
}

function Daily({ p }: { p: PolicyPage }) {
  const [all, setAll] = useState(false);
  const changes = new Set(p.current.flatMap((t) => t.newNames));
  const ordered = p.current.slice().sort((a,b) =>
    Number(!!b.codes.length) - Number(!!a.codes.length) || Number(/快讯|简讯/.test(a.title))-Number(/快讯|简讯/.test(b.title)) ||
    Number(b.stage !== "行业动态") - Number(a.stage !== "行业动态")
    || b.newNames.length - a.newNames.length || b.sectors.length - a.sectors.length || a.seq - b.seq);
  return <section className="pd-panel" id="daily">
    <div className="pd-top"><h2>{p.date === p.dates[0] ? "今日" : "当期"}政策变化</h2>
      <Link to={"/stock/xwlb?date=" + p.date}>联播全文 →</Link></div>
    <p className="pd-desc">{p.current.length} 条有板块标注的报道 · {p.priorComplete ? changes.size + " 个板块在此前 7 天未提及" : "此前 7 期未齐，暂不判断新增"}
      {p.late && " · 事后分析或手动录入"}</p>
    {ordered.slice(0,all ? undefined : 3).map((s,i) => <article className={i ? "pd-brief" : "pd-lead"} key={s.seq}>
      <div className="pd-line"><span className="pd-kind">{s.stage}</span>
        <small>{position(s)}{s.seconds ? "　整段 " + duration(s.seconds) : ""}</small></div>
      <h3><Link to={story(p.date,s.seq)}>{s.title}</Link></h3>
      {s.quote && <p>“{s.quote}”</p>}
      <div className="pd-tags">{s.sectors.map((n) => <span key={n} data-fresh={s.newNames.includes(n)}>{n}{s.newNames.includes(n) ? " · 新见" : ""}</span>)}</div>
      <div className="pd-line">
        {s.codes.map((c) => <Link key={c} to={policy(c,p.date) + "#trail"}>{p.rows.find((r) => r.code === c)?.name}进度 →</Link>)}
        <Link to={story(p.date,s.seq)}>查看原文</Link>
        {s.url && <a href={s.url} target="_blank" rel="noreferrer">央视 ↗</a>}
      </div>
    </article>)}
    {!ordered.length && <p className="pd-empty">本期暂无已标注板块的片段。</p>}
    <Expand count={ordered.length - 3} on={all} toggle={() => setAll(!all)} />
  </section>;
}

function Bars({ row, peak }: { row: Row; peak: number }) {
  return <span role="img" className="pd-bars" aria-label={"逐日条数 " + row.daily.map(v => v ?? "缺期").join("、")}>
    {row.daily.map((n,i) => <i key={i} title={n === null ? "缺期" : n + " 条"} data-empty={!n} data-gap={n === null}
      style={{ height: n ? (100 * n / peak) + "%" : undefined }} />)}
  </span>;
}

function Heat({ p }: { p: PolicyPage }) {
  const complete = full(p);
  const [order, setOrder] = useState(complete ? 0 : 1);
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const rows = p.rows.filter((r) => (r.name + r.code).includes(q.trim()))
    .sort((a,b) => (order === 0 ? delta(b)-delta(a) : order === 2 ? delta(a)-delta(b) : 0) || b.recent-a.recent || b.days-a.days);
  const peak = Math.max(1,...p.rows.flatMap(r => r.daily.map(n => n ?? 0)));
  return <section className="pd-panel" id="heat">
    <div className="pd-top"><h2>产业热度榜</h2><small>覆盖 {p.rows.length} 只指数</small></div>
    <p className="pd-desc">正文板块标签 · 前 7 天 {p.previousEpisodes} 期 → 近 7 天 {p.recentEpisodes} 期</p>
    <div className="pd-controls">
      {complete && <Toggle label="产业热度排序" options={["升温", "报道量", "降温"]} selected={order} change={setOrder} />}
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索指数" placeholder="指数名称或代码" />
    </div>
    <div className="pd-rank pd-label"><span>关联指数</span><span>14 天走势</span><span>前 → 近</span><span>变化</span></div>
    <div className="pd-ranking">
      {rows.slice(0, all ? undefined : 8).map((r,i) =>
        <Link className="pd-rank" key={r.code} to={policy(r.code,p.date) + "#trail"}>
          <span><small>{String(i+1).padStart(2,"0")}</small>{r.name}</span>
          <Bars row={r} peak={peak} />
          <span>{r.previous} → <b>{r.recent}</b></span>
          <strong data-sign={complete ? Math.sign(delta(r)) : 0}>{complete ? signed(delta(r)) : "—"}</strong>
        </Link>)}
      {!rows.length && <p className="pd-empty">没有匹配的指数。</p>}
    </div>
    <Expand count={rows.length-8} on={all} toggle={() => setAll(!all)} />
    <p className="pd-foot">按播出日和序号去重。同一报道可关联多只指数。点击指数查看兑现进度。</p>
  </section>;
}

function Flows({ p }: { p: PolicyPage }) {
  const options = ["背离", "同向", "待开市", "其他"];
  const [choice, setChoice] = useState(p.flows.some((f) => f.state === "背离") ? 0 : p.flows.some((f) => f.state === "同向") ? 1 : p.flows.some((f) => f.state === "待开市") ? 2 : 3);
  const [all, setAll] = useState(false);
  const [linked, setLinked] = useState(false);
  const groups = options.map((key,i) => p.flows.filter(f => (!linked || !!f.codes.length) &&
    (i === 3 ? !options.slice(0,3).includes(f.state) : f.state === key)));
  const rows = groups[choice];
  return <section className="pd-panel" id="flow">
    <div className="pd-top"><h2>政策与资金背离</h2><div className="pd-line">
      <Link to={funds(p.date)}>资金追踪 →</Link><Link to="/stock/funds?view=study">历史回测 →</Link></div></div>
    <p className="pd-desc">近 7 天的板块方向标签与播出后首个交易日的主力净流向对照。覆盖 {p.boardDates.length} 个收盘日，按资金板块与首个交易日合并。</p>
    <div className="pd-controls">
      <Toggle label="资金方向" options={options.map((s,i) => s + " " + groups[i].length)} selected={choice} change={(i) => { setChoice(i); setAll(false); }} />
      <label><input type="checkbox" checked={linked} onChange={(e) => setLinked(e.target.checked)} /> 仅看关联指数</label>
    </div>
    <div className="pd-flow pd-label">
      <span>资金板块 / 报道标签</span><span>播出日期</span><span>首个交易日</span><span>主力净流入</span><span>相对沪深 300</span><span>关联指数</span>
    </div>
    {rows.slice(0,all ? undefined : 6).map((r) => <article className="pd-flow" key={r.sector + (r.traded ?? r.stories[0].date)}>
      <div><strong>{r.sector}</strong> <span className="pd-kind">{r.direction}</span>
        <small>{r.names.join(" / ") !== r.sector && r.names.join(" / ") + " · "}{r.state}</small></div>
      <div className="pd-dates">{r.stories.map(s => <Link key={s.date + "/" + s.seq} title={s.title} to={story(s.date,s.seq)}>
        {md(s.date)} #{s.seq}{s.late && " 补录"}</Link>)}</div>
      <div><small className="pd-mobile">首个交易日</small><Link to={funds(r.stories[0].date)}>{r.traded ? md(r.traded) : r.state} ↗</Link></div>
      <div><small className="pd-mobile">主力净流入</small><b data-sign={r.net === null ? 0 : Math.sign(r.net)}>{r.net === null ? "—" : signed(r.net,2) + " 亿"}</b></div>
      <div><small className="pd-mobile">相对沪深 300</small>{r.excess === null ? "—" : signed(r.excess,2) + " 个百分点"}</div>
      <div className="pd-dates">{r.codes.map(c => <Link key={c} to={policy(c,p.date) + "#trail"}>{p.rows.find(v => v.code === c)?.name} →</Link>)}
        {!r.codes.length && <small>暂无映射</small>}</div>
    </article>)}
    {!rows.length && <p className="pd-empty">本期没有符合条件的板块。</p>}
    <Expand count={rows.length-6} on={all} toggle={() => setAll(!all)} />
    <p className="pd-foot">利好但净流出，或承压但净流入，标为背离。板块主力资金与指数资金口径不同。其他包括未匹配、缺数据、中性或混合等。涨跌幅单列，不参与方向判断。</p>
  </section>;
}

function Watch({ p }: { p: PolicyPage }) {
  const [filter,setFilter] = useState(0);
  const [all,setAll] = useState(false);
  const low = p.rows.filter(r => r.quote?.tier === 0)
    .sort((a,b) => b.evidence-a.evidence || b.recent-a.recent || a.name.localeCompare(b.name,"zh"));
  const lists = [low, low.filter(r => r.evidence), low.filter(r => r.risks), low.filter(r => !r.recent && p.recentEpisodes === 7)];
  const rows = lists[filter];
  return <section className="pd-panel" id="watch">
    <div className="pd-top"><h2>低估行业观察池</h2><Link to="/stock/valuation">核心估值 →</Link></div>
    <p className="pd-desc">主指标历史分位 ≤ 20% · {p.rows.filter(r => r.quote).length} 只具备有效估值。日频和周频分别标注，按证据条数排列。</p>
    <Toggle label="观察池筛选" options={["全部", "新进展", "承压", "无报道"].map((s,i) => s + " " + lists[i].length)}
      selected={filter} change={(i) => { setFilter(i); setAll(false); }} />
    <div className="pd-pool">
      {rows.slice(0,all ? undefined : 6).map((r) => {
        const v = r.quote!;
        const linked = p.flows.filter(f => f.codes.includes(r.code) && f.state === "背离").length;
        return <article key={r.code}>
          <div className="pd-top"><h3>{r.name}</h3><strong>{v.metric} {v.rank.toFixed(1)}%</strong></div>
          <small>{v.date} · {v.weekly ? "周频" : "日频"}分位</small>
          <div className="pd-meter" aria-hidden><i style={{ width: v.rank + "%" }} /></div>
          <p>报道 {r.previous} → {r.recent} 条　新进展 {r.evidence}　承压 {r.risks}</p>
          <div className="pd-line"><Link to={value(r.code,p.date)}>估值与报道 ↗</Link>
            <Link to={policy(r.code,p.date) + "#trail"}>追踪进度 →</Link></div>
          {linked > 0 && <small>关联板块出现 {linked} 次方向背离</small>}
        </article>;
      })}
    </div>
    <Expand count={rows.length-6} on={all} toggle={() => setAll(!all)} />
    {!rows.length && <p className="pd-empty">{p.rows.some(r => r.quote) ? "没有符合条件的指数。" : "该日缺少同期估值，不用后来的分位补算。"}</p>}
    <p className="pd-foot">只采用截至当日 7 天内可用且未标记更新失败的估值。低估不代表价格会回升，新闻不会改变估值分档。</p>
  </section>;
}

const stages = ["规划部署", "支持措施", "招标签约", "建设投运", "经营数据", "业绩披露"];
type Entry = PolicyPage["trail"]["timeline"][number];
function Origin({ entry: t, children }: { entry: Entry; children: string }) {
  if (t.source === "联播原文") return <Link to={story(t.date,t.seq)}>{children}</Link>;
  return t.url ? <a href={t.url} target="_blank" rel="noreferrer">{children} ↗</a> : <span>{children}</span>;
}

function Trail({ p }: { p: PolicyPage }) {
  const a = p.trail;
  const navigate = useNavigate();
  const [stage,setStage] = useState("");
  const [all,setAll] = useState(false);
  const [period,setPeriod] = useState(-1);
  const row = p.rows.find(r => r.code === a.code)!;
  const peak = Math.max(1,...a.points.map(v => v.hits));
  const range = a.points[period];
  const events = a.timeline.filter(t => (!stage || stage === t.stage) && (!range || (t.date >= range.first && t.date <= range.last)));
  const first = a.timeline.find(t => t.stage !== "行业动态");
  return <section className="pd-panel" id="trail">
    <div className="pd-top"><h2>政策兑现进度</h2>
      <select aria-label="选择追踪指数" value={a.code} onChange={(e) => { void navigate(policy(e.target.value,p.date) + "#trail"); }}>
        {p.rows.map(r => <option value={r.code} key={r.code}>{r.name} · {r.code}</option>)}
      </select></div>
    <p className="pd-desc">汇集同行业不同项目的报道。按关键词归类，点击阶段查看依据。暂无证据的环节保留空缺。</p>
    <div className="pd-stages">
      {stages.map(s => {
        const hits = a.timeline.filter(t => t.stage === s);
        return <button key={s} type="button" aria-pressed={stage === s} disabled={!hits.length} onClick={() => {
          setStage(s === stage ? "" : s); setAll(false); setPeriod(-1);
        }}><span>{s}</span><b>{hits.length || "—"}<small>{hits.length ? " 条" : ""}</small></b><small>{hits.length ? <>最近 <time>{hits[0].date}</time></> : "未找到依据"}</small></button>;
      })}
    </div>
    <div className="pd-trail-grid">
      <div>
        <div className="pd-top"><h3>{row.name} · 年度版面</h3><a href="#directory">搜索全年标题 ↓</a></div>
        <p className="pd-desc">仅匹配央视标题 · {a.start} 至 {p.date} · 收录 {a.count} / 365 期 · {a.titles.toLocaleString("zh-CN")} 个片段</p>
        <div className="pd-facts">
          <span>标题提及 <b>{a.headlineHits}</b> 条</span>
          <span>位列前三 <b>{a.front}</b> 条</span>
          <span>整段总时长 <b>{Math.floor(a.seconds / 60)}</b> 分 {a.seconds % 60} 秒</span>
        </div>
        <div className="pd-chart" aria-label="近 360 天每 30 天的标题命中量">
          {a.points.map((v,i) => <button type="button" key={v.first} aria-pressed={i === period}
            title={v.first + " 至 " + v.last + " · " + v.hits + " 条 · 收录 " + v.count + " 期"}
            aria-label={v.first + " 至 " + v.last + " 提及 " + v.hits + " 条"}
            onClick={() => { setPeriod(period === i ? -1 : i); setStage(""); setAll(false); }}>
            <span>{v.count ? v.hits : "—"}</span><i data-partial={v.count < 30} style={{height: Math.max(1,v.hits * 70 / peak) + "%"}} />
            <small>{md(v.last)}</small></button>)}
        </div>
        <p className="pd-foot">近 360 天，每柱 30 天，下方为截止日。点击筛选对应时段。浅色表示缺期。{a.durations < a.headlineHits && "时长仅统计已知片段。"}</p>
        <p className="pd-sentence">近 7 天标题命中 <b>{a.weekly} 条</b>，
          {a.weeklyMean === null ? "此前 90 天或近期目录未齐，暂停周均比较。" : "此前 90 天周均 " + a.weeklyMean.toFixed(1) + " 条。"}
          {a.firstIn90 && "此前 90 天未见相关标题。"}{a.weeks > 1 && "连续 " + a.weeks + " 周出现相关标题。"}</p>
        <small>标题关键词　{a.terms.join("、")}</small>
        {!!a.pair.length && <div className="pd-pair">
          <h3>措辞对照 · {a.pair[0].term}</h3>
          {a.pair.map(t => <p key={t.date}><small>{t.date}</small> <b>{t.cue}</b> <Origin entry={t}>{t.cue && t.title.includes(t.cue) ? t.title : t.detail}</Origin></p>)}
          <small>同一关键词的两次表述，需核对政策主体和具体项目。</small>
        </div>}
      </div>
      <div>
        <div className="pd-top"><h3>{stage || "全部线索"} · {events.length} 条</h3>
          {(stage || range) && <button type="button" onClick={() => {setStage(""); setPeriod(-1); setAll(false);}}>清空筛选</button>}
          <Link to={value(a.code,p.date)}>查看指数 →</Link></div>
        {range && <p className="pd-desc">{range.first} 至 {range.last} · 目录覆盖 {range.count} 期</p>}
        {first && !range && !stage && <p className="pd-desc">最近进展 · {first.date} {first.stage}</p>}
        <div className="pd-timeline">
          {events.slice(0,all ? undefined : 5).map(t => <article key={t.date + "/" + t.seq + "/" + t.source}>
            <div className="pd-line"><b>{t.stage}</b><small>{t.date} · {position(t)} · {t.source}{t.late && " · 补录"}</small></div>
            <Origin entry={t}>{t.title}</Origin>
            {t.source === "联播原文" && <p>{t.detail}</p>}
          </article>)}
        </div>
        {!events.length && <p className="pd-empty">该范围内暂无可核对的文字线索。</p>}
        <Expand count={events.length-5} on={all} toggle={() => setAll(!all)} />
      </div>
    </div>
    {p.directory && <Directory key={p.directory.day + "/" + p.directory.query + p.directory.offset} p={p} d={p.directory} />}
  </section>;
}

function Directory({ p, d }: { p: PolicyPage; d: NonNullable<PolicyPage["directory"]> }) {
  const navigate = useNavigate();
  const [q, setQ] = useState(d.query);
  const root = policy(p.trail.code, p.date);
  const target = root + (d.query ? "&q=" + encodeURIComponent(d.query) : "&issue=" + d.day);
  return <div className="pd-library" id="directory">
    <div className="pd-top"><h3>查阅全年联播目录</h3><small>{d.first} 至 {d.last} · {d.total} 期</small></div>
    <div className="pd-controls">
      <label>按日查看　<input type="date" min={d.first} max={d.last} value={d.day} aria-label="选择目录日期"
        onChange={(e) => { if (e.target.validity.valid && e.target.value)
          void navigate(root + "&issue=" + e.target.value + "#directory"); }} /></label>
      <form onSubmit={(e) => { e.preventDefault(); void navigate(root + (q.trim() ? "&q=" + encodeURIComponent(q.trim()) : "&issue=" + d.day) + "#directory"); }}>
        <input type="search" placeholder="全年标题关键词" aria-label="全年标题关键词" maxLength={60} value={q} onChange={e => setQ(e.target.value)} />
        <button type="submit">搜索</button>
        {d.query && <Link to={root + "#directory"}>清空</Link>}
      </form>
    </div>
    <div className="pd-top">
      <small>{d.query ? "全年标题包含“" + d.query + "”" : d.day + " 当期目录"} · {d.hits} 条</small>
      <a href={"https://tv.cctv.com/lm/xwlb/day/" + d.day.replaceAll("-","") + ".shtml"} target="_blank" rel="noreferrer">央视当期目录 ↗</a>
    </div>
    <div className="pd-clips">
      {d.clips.map(c => <a key={c.url} href={c.url} target="_blank" rel="noreferrer">
        <small>{c.date} · 第 {c.seq} 条</small><span>{c.title} ↗</span><small>{c.seconds ? duration(c.seconds) : "—"}</small>
      </a>)}
    </div>
    {!d.hits && <p className="pd-empty">{d.query ? "没有匹配的标题，请换一个关键词。" : "当日未收录完整目录。"}</p>}
    {d.hits > 20 && <div className="pd-top">
      {d.offset > 0 && <Link to={target + "&offset=" + (d.offset-20) + "#directory"}>← 上一页</Link>}
      <small>第 {d.offset+1} 至 {Math.min(d.hits,d.offset+20)} 条</small>
      {d.offset+20 < d.hits && <Link to={target + "&offset=" + (d.offset+20) + "#directory"}>下一页 →</Link>}
    </div>}
  </div>;
}

export default function Policy() {
  const {data: p} = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  if (!p) return <div className="pd"><h1>政策风向</h1><p className="pd-empty">当前没有可用的分析记录。<Link to="/stock/policy">查看最新一期</Link>　<Link to="/stock/xwlb">新闻联播</Link></p></div>;
  const up = p.rows.filter(r => delta(r)>0);
  const recent = p.date === p.dates[0];
  const evidence = p.rows.filter(r => r.quote?.tier === 0 && r.evidence > 0);
  const against = p.flows.filter(f => f.state === "背离");
  const matched = p.flows.filter(f => f.state === "背离" || f.state === "同向");
  return <div className="pd" key={p.date}>
    <header className="pd-top">
      <div><h1>政策风向</h1><p>从联播报道追踪产业变化、资金反应和兑现依据</p></div>
      <div className="pd-line">
        {!recent && <Link to={"/stock/policy?index=" + p.trail.code}>返回最新</Link>}
        <label><span>联播日　</span><select value={p.date} aria-label="切换播出日期" onChange={e => void navigate(policy(p.trail.code,e.target.value))}>
          {p.dates.map((d,i) => <option key={d} value={d}>{d}{!i && " 最新"}</option>)}
        </select></label>
      </div>
    </header>
    <nav className="pd-nav" aria-label="政策风向栏目">
      {sections.map(([id,label]) => <a href={"#" + id} key={id}>{label}</a>)}
    </nav>
    <div className="pd-summary">
      <a href="#heat"><span>报道升温</span><b>{full(p) ? up.length : "—"}<small> / {p.rows.length} 只</small></b><span>{md(p.previousFrom)} 至 {md(p.previousEnd)} → {md(p.from)} 至 {md(p.date)}</span></a>
      <a href="#flow"><span>方向背离</span><b>{against.length}<small> / {matched.length} 组</small></b><span>只计标签和资金均有方向的板块</span></a>
      <a href="#watch"><span>低估且有新进展</span><b>{p.rows.some(r => r.quote) ? evidence.length : "—"}<small> 只</small></b><span>{evidence.map(r => r.name).slice(0,3).join("、") || "暂无可核对线索"}</span></a>
    </div>
    {!full(p) && <p className="pd-sentence">两周归档尚未齐全，按已有片段展示，缺期不计为零。</p>}
    {!recent && <p className="pd-sentence">已切换到 {p.date}。只展示截至该日的行情和估值。事后补录的报道单独标识。</p>}
    <div className="pd-columns"><Daily p={p}/><Heat p={p}/></div>
    <Flows p={p}/><Watch p={p}/><Trail p={p} key={p.trail.code}/>
    <details className="pd-about">
      <summary>数据来源与判断口径</summary>
      <p>短期热度、资金方向和观察池复用站内已分析的 {p.dates.length} 期联播。新见表示此前连续 7 期未出现该板块。报道可能重复，同一片段内同一指数只计一次。进度和措辞按关键词归类，可能存在误判。</p>
      <p>年度版面只统计<a href="https://tv.cctv.com/lm/xwlb/" target="_blank" rel="noreferrer">央视新闻联播目录 ↗</a>的独立片段标题、排序和整段时长。标题可能遗漏快讯内的主题。时间线将标题和可在正文逐字核对的摘录按原链接合并，按行业汇总不同项目。</p>
      <p>板块方向为站内分析标签，非央视观点。收盘数据来自资金追踪，超额以沪深 300 为基准。未映射与尚未开市的记录不参与背离占比。回看包含事后信息，不能作为实时策略回测。仅供研究，不构成投资建议。</p>
    </details>
  </div>;
}
