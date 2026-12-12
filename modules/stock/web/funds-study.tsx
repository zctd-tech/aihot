import { useState } from "react";
import { Link } from "react-router";
import { evaluate, horizons, type Horizon, type Study, type StudyEvent } from "../funds-study";

const signed = (n: number | null) => n == null ? "—" : n !== 0 && Math.abs(n) < 0.005
  ? (n < 0 ? "−" : "+") + Math.abs(n).toPrecision(2) : (n > 0 ? "+" : "") + n.toFixed(2);
const rate = (n: number | null) => n == null ? "—" : n.toFixed(1) + "%";
const move = (n: number | null) => n == null || !n ? "" : n > 0 ? "up" : "down";
const titles = ["政策方向", "方向＋环境", "方向＋环境＋资金", "环境符合，资金未确认"];

function Sample({ row, horizon }: { row: StudyEvent; horizon: Horizon }) {
  const { dates, code, labels, name, direction, environment: env, confirmed, confirmation, entry, flow, relative } = row;
  const end = row.outcomes[horizon];
  const result = typeof end === "object" ? end : null;
  return <details className="ft-line ft-sample">
    <summary>
      <span>{name} · {direction}</span>
      <strong data-move={move(result?.excess ?? null)}>{result ? signed(result.excess) + " 个百分点" : end === "pending" ? "未到期" : "缺数据"}</strong>
      <span>{!env ? "缺环境" : env.aligned ? "环境符合" : "环境不符"} · {confirmed == null
        ? confirmation ? "缺确认数据" : "待确认" : confirmed ? "资金确认" : "资金未确认"}</span>
      <time>{confirmation ?? "待收盘"}</time>
    </summary>
    <div className="ft-method">
      <p>联播标签为{labels.join("、")}。{dates.map(d => <Link to={"/stock/funds?news=" + d + "#broadcast"} key={d}> {d} ↗ </Link>)}</p>
      {env && <p>{env.date} 股债利差 {env.spread.toFixed(3)} 个百分点，此前 250 日中位数 {env.median.toFixed(3)} 个百分点。</p>}
      {confirmation && <p>{confirmation} 主力净额 {signed(flow)} 亿元，板块相对沪深 300 为 {signed(relative)} 个百分点。</p>}
      {result ? <p>{entry} 收盘至 {result.date} 收盘，板块涨跌 {signed(result.board)}%，沪深 300 涨跌 {signed(result.index)}%。</p> :
        <p>{end === "pending" ? (entry ? "从 " + entry + " 收盘起算，观察期尚未结束。" : "尚未到达起算日。") : "行情或环境数据缺失，已从三组统计中排除。"}</p>}
      <a href={"https://data.eastmoney.com/bkzj/" + code + ".html"} target="_blank" rel="noreferrer">查看东方财富 {code} ↗</a>
    </div>
  </details>;
}

function Methods({ study }: { study: Study }) {
  return <details className="ft-surface ft-rules">
    <summary>计算规则、数据来源与排除记录</summary>
    <div className="ft-method">
      <p><b>政策方向</b>　取近 180 个自然日已完成的节目，只纳入北京时间播出当晚 19 点后自动完成的解读。按播出后首个交易日和板块代码合并。周末重复内容只计一次。标签是本站解读。</p>
      <p><b>市场环境</b>　以播出当日或之前最近一次收盘为基准，再回退一个交易日，减少数据发布滞后的影响。用 100 除以沪深 300 市盈率，再减中国十年期国债收益率。利好时要求利差不低于之前 250 个交易日的中位数，承压时要求不高于中位数。这里用沪深 300 代替市场体检中的全市场样本。</p>
      <p><b>资金确认</b>　播后首个交易日，利好板块须同时跑赢沪深 300 且主力净流入，承压板块须跑输且净流出。其余有完整数据的归入未确认组。历史行情统一取东方财富，板块定义与单期验证可能有差异。</p>
      <p><b>比较方式</b>　三组都从确认日的下一交易日收盘起算。板块涨跌幅减沪深 300 涨跌幅，承压方向取反，严格大于零记为命中。逐样本等权，缺一日行情即排除。承压只衡量相对弱势。未计交易成本、滑点和分红，板块指数不等同于可交易产品。</p>
      <p>数据来自 <a href="https://www.csindex.com.cn/#/indices/family/detail?indexCode=000300" target="_blank" rel="noreferrer">中证指数 ↗</a>、
        <a href="https://data.eastmoney.com/cjsj/zmgzsyl.html" target="_blank" rel="noreferrer">国债收益率 ↗</a> 和
        <a href="https://data.eastmoney.com/bkzj/" target="_blank" rel="noreferrer">板块资金流向 ↗</a>。历史数据可能修订。板块成分和观察期存在重叠，无法据此推断因果或实盘表现。</p>
      <p>去重合并 {study.merged} 条。排除中性或方向不一致的 {study.ambiguous} 组。{study.unmappedCount} 条标签未能唯一匹配（{study.unmatched.length} 种）。</p>
      {study.unmatched.length > 0 && <p>未匹配板块包括{study.unmatched.join("、")}。</p>}
      {study.excluded.length > 0 && <p>不符合当晚自动分析条件的节目有 {study.excluded.join("、")}。</p>}
    </div>
  </details>;
}

function Samples({ study, horizon }: { study: Study; horizon: Horizon }) {
  const [filter, choose] = useState("三项符合");
  const [size, more] = useState(10);
  const rows = study.events.filter(row => {
    const end = row.outcomes[horizon];
    if (filter === "未到期") return end === "pending";
    if (filter === "缺数据") return end === "missing";
    if (typeof end !== "object") return false;
    if (filter === "全部到期") return true;
    return row.environment?.aligned && row.confirmed === (filter === "三项符合");
  });
  return <section className="ft-section">
    <div className="ft-between"><h2>逐条复核</h2><small>按确认日倒序 · 展开查看起止日涨跌和对应节目</small></div>
    <div className="ft-filters" aria-label="筛选回测样本">
      {["三项符合", "资金未确认", "全部到期", "未到期", "缺数据"].map(f =>
        <button type="button" key={f} aria-pressed={filter === f} onClick={() => { choose(f); more(10); }}>{f}</button>)}
    </div>
    <div className="ft-surface">
      {rows.slice(0, size).map(row => <Sample key={row.code + row.base} row={row} horizon={horizon} />)}
      {!rows.length && <p className="ft-context">当前条件下暂无样本。</p>}
    </div>
    <div className="ft-between ft-filters">
      <small>已显示 {Math.min(size,rows.length)} / {rows.length} 条</small>
      {size < rows.length && <button type="button" onClick={() => more(size + 20)}>查看更多</button>}
    </div>
  </section>;
}

export function FundsStudy({ study, latest }: { study?: Study | null; latest?: string }) {
  const [horizon, select] = useState<Horizon>(3);
  if (!study) return <p className="ft-note">暂无回测快照，待后台完成首次采集后更新。</p>;
  const { groups, daily, pairs, paired, excludingOne, pending, missing } = evaluate(study.events, horizon);
  const [all, aligned, confirmed] = groups;
  const signs = new Set(study.events.filter(e => typeof e.outcomes[horizon] === "object").map(e => e.direction));
  const period = study.dates.length ? study.dates[0] + " 至 " + study.dates.at(-1) : "暂无符合条件的节目";
  const scale = Math.max(0.01, ...pairs.map(p => Math.abs(p.diff)));
  return <section className="ft-study">
    <div className="ft-between">
      <div><h2>资金确认后，板块还能跑赢吗？</h2>
        <small>节目 {period}　行情截至 {study.through}</small></div>
      <div className="ft-filters" aria-label="确认后观察期">
        {horizons.map(d => <button type="button" key={d} aria-pressed={horizon === d} onClick={() => select(d)}>{d} 日</button>)}
      </div>
    </div>
    {((latest && study.through < latest) || study.missed > 0) && <p role="status" className="ft-wait">
      {latest && study.through < latest && "行情日期落后于市场体检。"}{study.missed > 0 && study.missed + " 个板块存在行情缺口。"}缺失数据不按零收益计算。</p>}
    <div className="ft-surface ft-overview" aria-live="polite">
      <div className="ft-lead">
        <small>三项均符合 · {horizon} 日方向胜率</small>
        <div className="ft-stat">{rate(confirmed.rate)}<span>{confirmed.wins} / {confirmed.n} 次命中</span></div>
        <p>平均方向超额 <b>{signed(confirmed.mean)}</b> 个百分点，覆盖 <b>{confirmed.days}</b> 个确认日。</p>
        <p>从确认日的下一交易日收盘起算，排除用于确认的涨跌。胜率按相对沪深 300 的方向判断。</p>
      </div>
      <div className="ft-context">
        <div className="ft-between"><b>样本覆盖</b><small>共 {study.dates.length + study.excluded.length} 期联播</small></div>
        <div className="ft-between"><span>当晚完成解读</span><strong>{study.dates.length} 期</strong></div>
        <div className="ft-between"><span>到期且数据完整</span><strong>{all.n} 条 · {all.days} 个确认日</strong></div>
        <div className="ft-between"><span>未到期 {pending} 条</span><span>缺数据 {missing} 条</span></div>
      </div>
    </div>
    <section className="ft-section">
      <div className="ft-between"><h2>逐层比较</h2><small>超额单位为百分点 · 第四组用作对照</small></div>
      <div className="ft-surface ft-comparison">
        <div className="ft-cohort ft-head"><span>筛选条件</span><span>命中 / 样本</span><span>确认日</span><span>方向胜率</span><span>平均超额</span><span>中位超额</span></div>
        {groups.map((group,i) => <div className="ft-cohort" key={titles[i]} data-emphasis={i === 2}>
          <b>{titles[i]}</b><span data-label="命中 / 样本">{group.wins} / {group.n}</span><span data-label="确认日">{group.days} 天</span>
          <strong data-label="方向胜率">{rate(group.rate)}</strong>
          <span data-label="平均超额" data-move={move(group.mean)}>{signed(group.mean)}</span>
          <span data-label="中位超额" data-move={move(group.median)}>{signed(group.median)}</span>
        </div>)}
      </div>
      <p className="ft-wait">
        {signs.size === 1 && "本窗口有效样本全部为" + [...signs][0] + "。"}
        {all.n > 0 && aligned.n === all.n && "环境条件没有剔除样本，暂时无法判断它的独立作用。"}
        {all.n === 0 ? "此窗口尚无完整样本。" : "同日多个板块可能持有相同股票，样本数不能当作独立验证次数。"}
      </p>
    </section>
    <section className="ft-surface ft-match">
      <div>
        <h2>只比同一天的板块</h2>
        <p>资金确认组减去未确认组，按日等权的平均差为</p>
        <div className="ft-stat">{signed(paired.mean)}<span>个百分点</span></div>
        <p>{paired.n ? "共有 " + paired.n + " 个可比日，确认组在其中 " + paired.wins + " 天领先。" : "暂无可比日。"}</p>
        <small>只比较同日、同方向且环境符合的两组。缺少任一组的日期不计入。</small>
        {excludingOne.length > 0 && <small>每次去掉一个可比日重算，平均差在 {signed(Math.min(...excludingOne))} 至 {signed(Math.max(...excludingOne))} 个百分点之间。</small>}
      </div>
      {pairs.length > 0 && <div className="ft-pairs">
        <small>左侧为确认组落后，右侧为领先 · 单位为百分点</small>
        {pairs.map(p => <div key={p.date}><time>{p.date}</time>
          <div><i style={{ width: (Math.abs(p.diff) * 50 / scale) + "%", [p.diff < 0 ? "right" : "left"]: "50%" }} /></div>
          <b>{signed(p.diff)}</b></div>)}
      </div>}
    </section>
    {daily.length > 0 && <details className="ft-surface ft-rules">
      <summary>按确认日核对两组样本 · {pairs.length} / {daily.length} 天可比</summary>
      <div className="ft-method">
        <p>每组先列样本数，再列平均方向超额，单位为百分点。逐条比较时，板块更多的日期权重更大。按日比较时，只保留两组都有的方向，同一天的多个方向先等权合并。</p>
        <div className="ft-daily">{daily.map(day => day.detail.map(d =>
          <div key={day.date + d.direction}>
            <b>{day.date} · {d.direction}</b>
            <span>确认　{d.yes.n} 条　{signed(d.yes.mean)}</span>
            <span>未确认　{d.no.n} 条　{signed(d.no.mean)}</span>
            <strong>{d.diff == null ? "未配对" : "差值 " + signed(d.diff)}</strong>
          </div>))}
        </div>
      </div>
    </details>}
    <Methods study={study} />
    <p className="ft-note"><Link to="/stock/trading#funds">前往开放验证，查看模拟计划的联播资金证据 →</Link></p>
    <Samples key={horizon} study={study} horizon={horizon} />
    <p className="ft-note">以上为本站对视频思路的历史检验。确认标准和观察期由本站设定。历史结果不代表未来收益。</p>
  </section>;
}
