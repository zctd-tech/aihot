import { beijingTime } from "@aihot/contracts/time";
import { Link } from "react-router";
import { Badge } from "@aihot/web/components/ui/Badge";
import type { InsightPick, InsightSelection } from "../../insights";

const signed = (n: number) => (n > 0 ? "+" : "") + n.toFixed(2);

function evidenceLabel(pick: InsightPick) {
  if (pick.headlineRisk) return "电报含风险提示";
  if (pick.confirmation?.confirmed === false) return "播后未确认";
  if (pick.board && (pick.board.mainNetYi < 0 || pick.board.changePct < 0)) return "盘面分歧";
  if (pick.confirmation?.confirmed) return "播后资金确认";
  if (pick.headline) return "公司电报";
  if (pick.hot) return "个股强势";
  return pick.status === "优先研究" ? "板块价涨且净流入" : "缺少交叉验证";
}

function Candidate({ pick }: { pick: InsightPick }) {
  const { policy, confirmation, board, headline, hot } = pick;
  const waiting = pick.status === "待验证";
  return (
    <article className="grid min-w-0 gap-2 px-4 py-4 sm:grid-cols-[minmax(145px,0.85fr)_minmax(0,3fr)] sm:gap-5 sm:px-5">
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-ui-subheading-sm font-semibold text-ink">
          {pick.name}
          <span className="font-mono text-ui-label font-normal text-ink-3">{pick.code}</span>
        </h3>
        <p className="mt-1 text-ui-label text-ink-3">{pick.sector} · 量化第 {pick.rank} 名</p>
      </div>
      <div className="min-w-0 space-y-1.5 text-ui-body-sm leading-relaxed text-ink-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={waiting ? "amber" : "accent"}>{evidenceLabel(pick)}</Badge>
          {headline && <span>财联社 {beijingTime(headline.time * 1000)} · {headline.title}</span>}
          {hot && <span>强势原因 · {hot}</span>}
          {board && <span>板块 {signed(board.changePct)}% · 主力 {signed(board.mainNetYi)} 亿</span>}
          {waiting && !confirmation && !board && <span>等待个股催化或板块资金验证</span>}
        </div>
        <p>
          <Link className="mr-2 font-medium text-accent hover:underline"
            to={`/stock/xwlb?date=${policy.date}&seq=${policy.seq}#segment-${policy.seq}`}>
            {policy.date.slice(5)} 联播原文 ↗
          </Link>
          {policy.excerpt}
          <Link className="ml-2 inline-block font-medium text-accent-ink hover:underline"
            to={`/stock/events?date=${policy.date}&seq=${policy.seq}&sector=${encodeURIComponent(pick.sector)}`}>
            追踪这条新闻 →
          </Link>
        </p>
        {confirmation && (
          <p>
            <Link className="mr-2 font-medium text-accent hover:underline" to="/stock/funds?view=study">播后首日 ↗</Link>
            {confirmation.date.slice(5)} {confirmation.name} · 主力 {signed(confirmation.netYi)} 亿 ·
            相对沪深 300 {signed(confirmation.relative)} 个百分点
          </p>
        )}
        {!!pick.indices?.length && (
          <p className="flex flex-wrap gap-x-3 text-ui-label text-ink-3">
            {pick.indices.map(v => (
              <Link key={v.code} className="hover:text-accent hover:underline" to={`/stock/policy?index=${v.code}&date=${policy.date}`}>
                {v.name}指数 · {v.metric} 分位 {v.rank.toFixed(1)}%（{v.date.slice(5)}）↗
              </Link>
            ))}
          </p>
        )}
      </div>
    </article>
  );
}

export function InsightShortlist({ selection }: { selection: InsightSelection }) {
  const focus = selection.items.filter(p => p.status === "优先研究");
  const waiting = selection.items.filter(p => p.status === "待验证");
  return (
    <section aria-label="选股结果" className="mb-4 rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <h2 className="text-ui-body-lg font-semibold text-ink">优先研究</h2>
          <Badge tone="accent">{focus.length} 只</Badge>
          {selection.replayed && <Badge>历史回放</Badge>}
        </div>
        <span className="text-ui-label text-ink-3">
          {selection.rankDate && <Link to="/stock/quant" className="text-accent hover:underline">{selection.rankDate} 量化前 20 ↗</Link>}
          {selection.rankDate && " · "}证据截至 {beijingTime(selection.cutoff)}
        </span>
      </div>
      {focus.length ? (
        <div className="divide-y divide-line-soft">
          {focus.map(p => <Candidate key={p.code} pick={p} />)}
        </div>
      ) : (
        <p className="px-4 py-4 text-ui-body-sm text-ink-2 sm:px-5">
          {!selection.rankDate ? "该时段没有可用的量化排名。" : waiting.length
            ? "本期候选仍需验证，暂不列入优先研究。" : "本期没有同时满足联播原文和风险筛选条件的标的。"}
        </p>
      )}
      {waiting.length > 0 && (
        <details open={!focus.length} className="border-t border-line-soft">
          <summary className="cursor-pointer px-4 py-3 text-ui-label-lg text-ink-2 hover:text-accent sm:px-5">
            待验证 {waiting.length} 只　{waiting.map(p => p.name).join("、")}
          </summary>
          <div className="divide-y divide-line-soft border-t border-line-soft">
            {waiting.map(p => <Candidate key={p.code} pick={p} />)}
          </div>
        </details>
      )}
      <details className="rounded-b-card border-t border-line-soft bg-bg-sunk px-4 py-2.5 text-ui-label leading-relaxed text-ink-3 sm:px-5">
        <summary className="cursor-pointer hover:text-accent">
          筛选依据　近 7 天联播 × 量化排名 × 个股或板块证据　·　风险雷达{selection.radar}
        </summary>
        <p className="mt-2">
          在量化前 20 名中，仅保留板块匹配联播利好且能核对原文的公司。剔除已知高风险后，优先核对播后首日资金和相对涨幅，再看公司电报、强势股及板块量价。同板块只留一只，最多三只进入优先研究。
        </p>
        <p className="mt-1">
          公司电报仅代表点名。板块资金和指数估值不代表个股表现。{selection.replayed && "旧报告按当时已有的数据库记录回放，不补用后来的雷达、估值和资金回测快照。"}
        </p>
      </details>
    </section>
  );
}
