import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { band, bands, type ValuationPage, type Reference, type Reading } from "../valuation";
import {
  broadcastUrl, coverage, pilots, themes,
  type BroadcastPage, type Hit, type Measure, type Pulse, type Study,
} from "../broadcast";

const pct = (v: number) => v.toFixed(1) + "%";
const signed = (v: number, digits = 0) => (v > 0 ? "+" : "") + v.toFixed(digits);
const short = (day: string) => day.slice(5);
const paths: Record<string, [string, string]> = {
  "930633": ["入境与景区客流可能带动门票、酒店及出行收入。", "核对人均消费、入住率和折扣。免票或补贴可能只增加客流。"],
  "399971": ["内容供给和档期变化可能影响票房、广告及版权收入。", "核对实际排片、分账和制作成本。行业会议本身没有披露订单。"],
  "399808": ["装机、出口或项目投运可能影响设备交付和订单兑现。", "核对中标价、回款和原材料成本。装机增长未必提高利润率。"],
};
const filters = ["全部", "近期有报道", "低估 · 新进展", "低估 · 风险增加", "高估 · 升温", "低估 · 无报道"];
function match(id: string, pulse: Pulse, quote: Reading | undefined, full: boolean) {
  if (id === filters[0]) return true;
  if (id === filters[1]) return pulse.recent > 0;
  if (!quote) return false;
  if (id === filters[4]) return full && band(quote.rank) === 3 && pulse.recent > pulse.previous;
  if (band(quote.rank) !== 0) return false;
  if (id === filters[2]) return pulse.evidence > 0;
  if (id === filters[3]) return full && pulse.risks > pulse.priorRisks;
  return full && !pulse.recent;
}

function Value({ row, reading }: { row: Reference; reading?: Reading }) {
  return reading ? <span className="lb-value" data-band={band(reading.rank)}>
    {row.metric} {pct(reading.rank)} · {bands[band(reading.rank)]}
  </span> : <small>估值暂缺</small>;
}

function Spark({ p, start, peak }: { p: Pulse; start: string; peak: number }) {
  return <span className="lb-spark" role="img" aria-label={"逐日条数 " + p.daily.map((n) => n ?? "缺期").join("、")}>
    {p.daily.map((n, i) => <i key={i} data-zero={n === 0} data-missing={n === null}
      title={addDays(start, i) + " · " + (n === null ? "未归档" : n + " 条")}
      style={{ height: n ? (100 * n / peak) + "%" : undefined }} />)}
  </span>;
}

function Story({ h, anchor, focused, themed }: { h: Hit; anchor: string; focused: boolean; themed: boolean }) {
  const original = "/stock/xwlb?date=" + h.date + "&seq=" + h.seq + (themed ? "&scope=theme" : "") + "#segment-" + h.seq;
  return <article id={h.date === anchor ? "lb-story-" + h.seq : undefined} className="lb-story" data-focused={focused}>
    <div className="lb-meta">
      <time dateTime={h.date}>{h.date} · 第 {h.seq} 条</time>
      <span>{h.kind}</span>
      {h.repeat ? <span>7 日内同文重复</span> : h.newEvidence && <b>新增证据</b>}
      {h.pressure && <b className="cv-diff">承压线索</b>}
      {h.late && <span>非当晚自动分析</span>}
    </div>
    <h3><Link to={original}>{h.title}</Link></h3>
    {h.tags.map((t, i) => <div className="lb-excerpt" key={i}>
      <small>{t.sector}{t.topics.length > 0 && " · " + t.topics.join(" / ")}　{t.exact ? "原文" : "分析摘要"}</small>
      <p>{t.exact ? "“" + t.excerpt + "”" : t.excerpt || "暂无摘录"}</p>
    </div>)}
    <div className="lb-meta">
      <span>{h.mentions.length ? "原文提及 " + h.mentions.map((m) => m.name).join("、") : "题材相关"}</span>
      <span>分析完成 {beijingDate(h.available) !== h.date && beijingDate(h.available) + " "}{beijingTime(h.available).slice(0, 5)}</span>
      <Link to={original}>查看联播原文 →</Link>
      {h.url && <a href={h.url} target="_blank" rel="noreferrer">央视 ↗</a>}
    </div>
  </article>;
}

function Evidence({ news, row, quote, seq }: { news: BroadcastPage; row: Reference; quote?: Reading; seq: number }) {
  const code = row.code;
  const p = news.codes[code];
  const { weight, move } = p;
  const [which, setWhich] = useState(0);
  const names = news.themed ? themes[code] : coverage[code];
  const recent = p.stories.filter((s) => s.date >= news.from);
  const previous = p.stories.filter((s) => s.date < news.from);
  const count = (stories: Hit[], name: string) => stories.filter((s) => s.tags.some((t) => t.sector === name)).length;
  const choices: [string, Hit[]][] = [
    ["近 7 天", recent], ["前 7 天", previous], ["新增证据", recent.filter((s) => s.newEvidence)],
    ["承压", recent.filter((s) => s.pressure)],
  ];
  const [label, hits] = choices[which];
  const matched = weight?.names ?? [];
  const focused = hits.find((s) => s.date === news.date && s.seq === seq);
  const ordered = focused ? [focused, ...hits.filter((h) => h !== focused)] : hits;
  return <section className="cv-panel lb-detail" id="lb-evidence">
    <div className="lb-detail-head">
      <div className="cv-between">
        <h2>{row.name} <small>{code}</small></h2>
        {news.study && <a href="#lb-study">查看样本检验 ↓</a>}
      </div>
      <div className="lb-meta">
        {quote && <span>最新估值 {quote.date} · {row.source === "pingan" ? "周频" : "日频"}　<Value row={row} reading={quote} /></span>}
        {move && <span>截至 {move.date} 近 5 个交易日涨跌 {signed(move.pct, 2)}%</span>}
      </div>
      <div className="lb-numbers">
        <div><small>近 7 天 · {p.days} 天提及</small><strong>{p.recent} 条</strong></div>
        <div><small>前 7 天 · {p.priorDays} 天提及</small><strong>{p.previous} 条</strong></div>
        <div><small>此前 90 天周均</small><strong>{p.baseline === null ? "样本不足" : p.baseline.toFixed(1) + " 条"}</strong></div>
      </div>
      <div className="lb-tags">{names.map((name) => <span key={name}>{name} {count(previous, name)} → {count(recent, name)}</span>)}</div>
      <small>各标签按前 7 天 → 近 7 天显示。同一片段命中多个标签，合计只计一次。</small>
      {paths[code] && <div className="lb-path">
        <p><b>可能影响</b>{paths[code][0]}</p>
        <p><b>反向核对</b>{paths[code][1]}</p>
      </div>}
      {weight ? <div className="lb-weight">
        <p>{matched.length ? "近 7 天原文点名 " + matched.map((m) => m.name + " " + m.weight.toFixed(2) + "%").join("、") +
          "，去重合计 " + matched.reduce((n, m) => n + m.weight, 0).toFixed(2) + "%" :
          "近 7 天没有核实到原文点名的成分股，相关权重未知。"}</p>
        <small><a href={"https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/closeweight/" + code + "closeweight.xls"}
          target="_blank" rel="noreferrer">中证指数最新权重表 ↗</a>　核对版本 {weight.date} · {weight.size} 只 · {weight.recorded} 采集</small>
        {weight.recorded > news.from && <small>　权重采集前的报道仅供回看。汇总限同一权重版本。</small>}
      </div> : <small>暂无同期成分权重，只展示题材关联。</small>}
    </div>
    <div className="cv-switch lb-stories" aria-label="片段筛选">
      {choices.map(([text, group], i) => <button key={text} type="button" aria-pressed={i === which} onClick={() => setWhich(i)}>{text} {group.length}</button>)}
    </div>
    {ordered.map((s) => <Story key={s.date + "/" + s.seq} h={s} focused={s === focused} anchor={news.date} themed={news.themed} />)}
    {!ordered.length && <div className="cv-empty">{label} · 已归档的片段中暂无直接关联</div>}
  </section>;
}

function ResultCells({ m }: { m: Measure | null }) {
  return m ? <><td>{signed(m.excess, 2)}</td><td>{pct(m.win)}</td><td>{m.drawdown.toFixed(2)}%</td></> :
    <td colSpan={3}>暂无可比样本</td>;
}

function Experiment({ study: s, row, date, themed }: { study: Study; row: Reference; date: string; themed: boolean }) {
  const [source, setSource] = useState(s.online ? "live" : "replay");
  const [mode, setMode] = useState("evidence");
  const results = s.tests[source + mode];
  const archival = source === "replay";
  const examples = results[0].examples;
  return <section id="lb-study" className="cv-panel lb-study">
    <div className="cv-between"><h2>{row.name} · 同估值档对照</h2>
      <small>行情截至 {s.asOf ?? "暂无"}　归档截至 {date}</small></div>
    <p className="cv-explain">剔除 {s.late} 期事后分析或手动录入、{s.missing} 期估值缺失。每个可交易开盘只观察一次。
      {themed ? "当前仅计算试点主题。" : "当前计算全部关联标签。"}</p>
    <div className="cv-between">
      <div className="cv-switch" aria-label="记录来源">
        <button type="button" aria-pressed={archival} onClick={() => setSource("replay")}>历史回放 {s.replay} 期</button>
        <button type="button" aria-pressed={!archival} onClick={() => setSource("live")}>当晚记录 {s.online} 期</button>
      </div>
      <div className="cv-switch" aria-label="事件定义">
        {[["heat", "有报道"], ["evidence", "有新增证据"], ["weight", "证据点名成分股"]].map(([key, text]) =>
          <button key={key} type="button" aria-pressed={key === mode} onClick={() => setMode(key)}>{text}</button>)}
      </div>
    </div>
    <p role="status" className="cv-note">{mode === "weight" && archival
      ? "历史回放没有当晚已留存的成分权重，不使用事后采集的文件补算。"
      : !archival && !s.online ? "还没有上线当晚保存的记录。新一期分析完成后将自动记录。"
      : "每组只统计完成配对的开盘日。样本少、观察期可能重叠，无法据此判断联播有预测能力。"}</p>
    <span className="cv-scroll-tip">左右滑动表格查看超额收益和回撤 ↔</span>
    <div className="cv-steps" tabIndex={0} role="region" aria-label="同档检验结果">
      <table>
        <thead><tr><th>交易日</th><th>配对</th><th>待观察</th><th>未配对事件</th><th>分组</th><th>超额中位数（百分点）</th><th>正超额比例</th><th>最大回撤中位数</th></tr></thead>
        {results.map((r) => <tbody key={r.horizon}>
          <tr><th scope="rowgroup" rowSpan={2}>{r.horizon} 日</th><td rowSpan={2}>{r.event?.n ?? 0}</td>
            <td rowSpan={2}>{r.pending}</td><td rowSpan={2}>{r.unpaired}</td><td>事件</td><ResultCells m={r.event} /></tr>
          <tr><td>无报道</td><ResultCells m={r.control} /></tr>
        </tbody>)}
      </table>
    </div>
    {!!examples.length && <details>
      <summary>查看最近 {examples.length} 个已满 5 日的事件，含未配对样本 ↓</summary>
      {examples.map((o) => <p key={o.entry}>
        <Link to={broadcastUrl(row.code, o.report, undefined, themed) + "#lb-evidence"}>{o.report} 播出</Link>
        　{o.valuationDate} PB 分位 {pct(o.rank)} · {bands[o.band]}　{o.entry} 开盘至 {o.exit} 收盘　超额 {signed(o.excess, 2)} 个百分点</p>)}
    </details>}
    <details>
      <summary>查看样本选择、行情和收益口径 ↓</summary>
      <p>仅使用当晚自动分析的节目。历史回放使用归档的分析时间，数据可能经过修订。当晚记录锁定首次保存的时间、标签结果和估值分位。权重组要求当时已采集且点名权重大于零。</p>
      <p>按播出前一个可得交易日的日频 PB 分位分档，最长回看十年，样本至少 52 条，超过 12 天未更新则跳过。
        来源为 <a href={"https://www.baijiu-agent.cn/api/valuation/history?code=" + (row.code.startsWith("399") ? "sz." : "") + row.code + "&type=index"} target="_blank" rel="noreferrer">历史 PB 数据 ↗</a>，与最新估值可能不同。</p>
      <p>从分析可用后的下一个交易日开盘起算，合并同一开盘前的多期报道。无报道组取相同指数、相同估值档、开盘日期最近的样本，每组内不重复使用。待观察包含尚无下一开盘、未满期或行情不全的记录。</p>
      <p>采用中证指数价格行情，以期间涨跌幅减去同期中证全指涨跌幅。最大回撤从入场开盘及之后的每日收盘高点计算。未计分红、费用和交易滑点。对照未消除其他市场因素。</p>
    </details>
  </section>;
}

function Board({ page, news, code, seq }: { page: ValuationPage; news: BroadcastPage; code: string; seq: number }) {
  const navigate = useNavigate();
  const [filter, setFilter] = useState(filters[0]);
  const [q, setQ] = useState("");
  const { date, themed, codes } = news;
  const values = page.snapshot?.readings ?? {};
  const rows = page.universe.filter((r) => codes[r.code] && (!themed || pilots.includes(r.code)));
  const selected = rows.find((r) => r.code === code);
  const full = news.recentEpisodes === 7 && news.previousEpisodes === 7;
  const current = date === news.dates[0];
  const path = (index: string) => broadcastUrl(index, current ? undefined : date, undefined, themed);
  const visible = rows.filter((r) => (r.name + r.code).includes(q.trim()) && match(filter, codes[r.code], values[r.code], full))
    .sort((a, b) => codes[b.code].recent - codes[a.code].recent || codes[a.code].previous - codes[b.code].previous);
  const peak = Math.max(1, ...pilots.flatMap((k) => codes[k].daily.map((x) => x ?? 0)));
  if (!selected) return <div className="cv-empty">暂未找到这只指数。</div>;
  return <>
    <div className="cv-between lb-dates">
      <div>
        <label>联播截至　<select value={date} aria-label="联播截止日" onChange={(e) => {
          void navigate(broadcastUrl(code, e.target.value, undefined, themed));
        }}>{news.dates.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
        {!current && <Link to={broadcastUrl(code, undefined, undefined, themed)}> 回最新</Link>}
      </div>
      <div className="cv-switch">
        {["行业全部标签", "只看试点主题"].map((v, i) => <button key={v} type="button" aria-pressed={themed === !!i}
          onClick={() => void navigate(broadcastUrl(i && !pilots.includes(code) ? pilots[0] : code, date, undefined, !!i))}>{v}</button>)}
      </div>
    </div>
    <div className="cv-caption">
      <span className="lb-windows"><span>前 7 天 {short(news.previousFrom)} 至 {short(news.previousEnd)} · {news.previousEpisodes} 期</span>
        <span>近 7 天 {short(news.from)} 至 {short(date)} · {news.recentEpisodes} 期</span></span>
      <span className="lb-meta"><Link to={"/stock/policy?date=" + date + "&index=" + code + "#trail"}>政策兑现进度 →</Link>
        <Link to={"/stock/funds?news=" + date + "#broadcast"}>播后资金表现 →</Link>
        <Link to={"/stock/xwlb?date=" + date}>查看当期新闻联播 →</Link></span>
    </div>
    {!full && <p className="cv-note">两周归档未满 14 期。缺期不算零条，暂停需要完整两周的筛选。</p>}
    {!current && <p className="cv-note">正在回看截至 {date} 的报道。估值及分档筛选仍使用最新数据，历史样本检验请回最新一期。</p>}
    <div className="lb-pilots">
      {pilots.map((k) => {
        const r = rows.find((v) => v.code === k);
        if (!r) return null;
        const p = codes[k], reading = values[k];
        return <Link className="cv-panel lb-card" key={k} aria-current={code === k ? "true" : undefined} to={path(k) + "#lb-evidence"}>
          <span className="cv-between"><b>{r.name}</b><Value row={r} reading={reading} /></span>
          <span className="cv-between">
            <span className="lb-volume"><small>{p.previous} → </small>{p.recent} <small>条{full && "　" + (p.recent === p.previous ? "持平" : signed(p.recent - p.previous))}</small></span>
            <Spark p={p} peak={peak} start={news.previousFrom} />
          </span>
          <small className="lb-proof">{themed && <span>{k === "399808" ? "风电相关" : themes[k][0]} · </span>}
            <span>{p.days} 天提及</span> · <span>新增证据 {p.evidence} 条</span>
          </small>
          {reading && <small>最新估值 {reading.date} · {r.source === "pingan" ? "周频" : "日频"}</small>}
        </Link>;
      })}
    </div>
    <p className="cv-caption">上图逐日统计试点报道，浅色为前 7 天，深色为近 7 天。新闻不改变估值分档和 4% 试算。</p>
    <div className="lb-columns">
      <aside className="cv-panel lb-list" id="lb-list">
        <div className="lb-pick">
          <div className="cv-between"><h2>行业观察</h2><small>{visible.length} / {rows.length} 只</small></div>
          <input type="search" placeholder="搜索指数名称或代码" aria-label="筛选关联指数" value={q} onChange={(e) => setQ(e.target.value)} />
          <select aria-label="观察条件" value={filter} onChange={(e) => setFilter(e.target.value)}>
            {filters.map((f) => <option key={f}>{f}</option>)}
          </select>
        </div>
        <div className="lb-listed"><span>指数 · 最新分位</span><span>前 7 天 → 近 7 天</span></div>
        <div className="lb-scroll">
          {visible.map((r) => <Link className="lb-listed" key={r.code} to={path(r.code) + "#lb-evidence"} aria-current={r.code === code ? "true" : undefined}>
            <span>{r.name} <small>{values[r.code] ? r.metric + " " + pct(values[r.code].rank) : "暂无估值"}</small></span>
            <span>{codes[r.code].previous} → <b>{codes[r.code].recent}</b></span>
          </Link>)}
          {!visible.length && <div className="cv-empty">没有符合条件的指数。<button type="button" onClick={() => { setFilter(filters[0]); setQ(""); }}>重置</button></div>}
        </div>
        <p>筛选只改变列表。选择指数查看原文。未建立明确映射的指数不计入无报道组。</p>
      </aside>
      <div className="lb-right">
        <Evidence key={code + date + themed + seq} row={selected} news={news} quote={values[code]} seq={seq} />
        <div className="cv-caption"><a href="#lb-list">↑ 返回行业观察</a><span>片段按播出日和序号去重</span></div>
      </div>
    </div>
    {news.study && <Experiment study={news.study} row={selected} date={date} themed={themed} />}
    <details className="lb-about">
      <summary>联动方法与局限 ↓</summary>
      <p>根据站内《新闻联播》的细分板块标签匹配指数。试点主题只看旅游概念、文化传媒，以及风电设备、风电、柔性直流输电。行业模式合并更多相关标签。标注可能遗漏或误判，各指数之间可能重复。</p>
      <p>原文逐字匹配后，用关键词识别经营数据和项目进展。7 天内相同摘录只在首次计为新增证据，措辞不同的重复报道仍可能计入。计划预告和分析摘要单列。承压按原有方向标签或风险词识别，和进展可同时出现。</p>
      <p>成分股识别要求公司简称和企业语境同时出现，快讯只检查对应的原文摘录。权重只覆盖可识别公司，不代表实际收入敞口。此前连续 90 天归档齐全时，才显示折算周均报道数。</p>
    </details>
  </>;
}

export function Broadcast(props: { page: ValuationPage; news: BroadcastPage | null; code: string; seq: number }) {
  return props.news ? <Board {...props} news={props.news} key={props.news.date + String(props.news.themed)} /> :
    <div className="cv-panel cv-empty">该期联动暂不可用。<Link to="?view=broadcast">回到最新一期</Link>　<Link to="/stock/xwlb">查看联播归档</Link></div>;
}
