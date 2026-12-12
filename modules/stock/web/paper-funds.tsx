import { Link } from "react-router";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { Badge } from "@aihot/web/components/ui/Badge";
import type { PaperFunds, PaperReview } from "../paper-funds";

const number = (value: number | null, unit = "", signed = false) => value == null ? "—"
  : (signed && value > 0 ? "+" : "") + (value !== 0 && Math.abs(value) < .005 ? value.toPrecision(2) : value.toFixed(2)) + unit;
const observed = (row: PaperFunds["boards"][number]) => row.aligned != null && row.confirmed != null;
const qualifies = (row: PaperFunds["boards"][number]) => row.aligned && row.confirmed;
const follow = (value: number | "pending" | "missing") => typeof value === "number" ? number(value,"",true)
  : value === "pending" ? "未到期" : "缺数据";

function Breakdown({ data, results }: { data: PaperFunds; results?: PaperReview["followUp"] }) {
  const m = data.market, env = data.environment;
  const rows = [...data.boards].sort((a,b) => b.instruments.length-a.instruments.length || Number(qualifies(b))-Number(qualifies(a)));
  return <div className="mt-3 space-y-3 text-ui-label leading-relaxed">
    <div className="space-y-1 text-ink-3">
      <p>确认日 {data.date} · 快照更新于 {beijingDate(data.checked)} {beijingTime(data.checked)}</p>
      {env && <p>环境观察日 {env.date} · 股债利差 <span className="whitespace-nowrap">{number(env.spread)} 个百分点</span>，此前 250 日中位数 <span className="whitespace-nowrap">{number(env.median)} 个百分点</span>。</p>}
      {m && <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>市场广度 {number(m.breadth,"%")}</span><span>宽基 ETF 份额变化 {number(m.etfRate,"%",true)}</span>
        <span>期权 PCR {number(m.pcr)}</span><span>DR007 {number(m.dr007,"%")}</span>
      </div>}
    </div>
    {rows.length > 0 && <div className="grid gap-2 lg:grid-cols-2">
      {rows.map(row => {
        const later = results?.[row.code];
        const tag = !observed(row) ? "缺数据" : !row.aligned ? "环境不符" : row.confirmed ? "三项符合" : "资金未确认";
        return <article key={row.code} className="min-w-0 rounded-control border border-line-soft bg-bg-sunk/60 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <b className="text-ink">{row.name}</b>
            <span className="text-ink-3">{row.direction}</span>
            <Badge tone={qualifies(row) ? "accent" : "neutral"}>{tag}</Badge>
            {row.dates.map(day => <Link className="text-accent-ink hover:underline" key={day} to={"/stock/funds?news=" + day + "#broadcast"}>{day} 联播 ↗</Link>)}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-ink-2">
            <span>主力净额 {number(row.netYi," 亿元",true)}</span>
            <span>相对沪深 300 <span className="whitespace-nowrap">{number(row.relative," 个百分点",true)}</span></span>
          </div>
          {results && <div className="mt-2 space-y-1 border-t border-line-soft pt-2 text-ui-caption-lg text-ink-3">
            <p>{row.instruments.length ? "匹配标的　" + row.instruments.join("、") : "持仓和前 12 名候选均未匹配"}</p>
            {later ? <p>{later.entry ? later.entry + " 收盘起算" : "待起算"}　1 日 {follow(later.excess[1])}　3 日 {follow(later.excess[3])}　5 日 {follow(later.excess[5])}</p> : <p>暂无同一事件的后续数据</p>}
          </div>}
        </article>;
      })}
    </div>}
    <p className="text-ui-caption-lg text-ink-3">利好需环境符合、首日资金净流入且跑赢沪深 300。承压方向反向核对。
      {results && " 随后从下一交易日收盘计算板块方向超额，单位为百分点。模拟盘的成交时间和盈亏另计。"}</p>
  </div>;
}

export function PaperFundsPanel({ data }: { data?: PaperFunds | null }) {
  const matched = data?.boards.filter(qualifies) ?? [];
  const missing = data?.boards.filter(b => !observed(b)).length ?? 0;
  return <section id="funds" className="scroll-mt-24 rounded-card border border-line bg-surface p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-ui-heading-sm font-semibold text-ink">联播资金验证</h2>
        <Badge tone="accent">模拟盘 · 收盘对照</Badge>
        {data && <span className="text-ui-label text-ink-3">确认日 {data.date}</span>}
      </div>
      <Link className="text-ui-label font-medium text-accent-ink hover:underline" to="/stock/funds?view=study">查看历史回测 →</Link>
    </div>
    {data && data.boards.length > 0 ? <>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-ui-body-sm">
        <strong className="text-ink">三项符合 {matched.length} / {data.boards.length} 个板块</strong>
        {matched.map(b => <span key={b.code} className="rounded-control bg-bg-sunk px-2.5 py-1 text-ui-label text-ink-2">{b.name} · {b.direction}</span>)}
        {missing > 0 && <span className="text-ui-label text-ink-3">含 {missing} 个缺数据板块</span>}
      </div>
      <p className="mt-2 text-ui-label text-ink-3">最近收盘的独立对照。模拟计划生成时按当时可见数据单独留档，匹配结果不额外加分，也不直接触发买卖。</p>
      <details className="mt-2">
        <summary className="cursor-pointer text-ui-label font-medium text-accent-ink">核对全部板块、资金与节目</summary>
        <Breakdown data={data} />
      </details>
    </> : <p className="mt-2 text-ui-label text-ink-3">{data ? "该交易日没有可核对的联播板块。" : "等待后台发布完整收盘快照。"}</p>}
  </section>;
}

export function PlanFundsReview({ review }: { review: PaperReview }) {
  const { snapshot, followUp } = review;
  const count = snapshot.boards.reduce((n,b) => n + b.instruments.length,0);
  return <details className="mt-3 rounded-control border border-line-soft p-3">
    <summary className="cursor-pointer text-ui-label font-medium text-ink-2">
      联播资金证据 · {snapshot.date} 已冻结　匹配 {count} 只标的　查看后续 1 / 3 / 5 日表现
    </summary>
    <Breakdown data={snapshot} results={followUp} />
  </details>;
}
