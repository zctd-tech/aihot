import { useSearchParams } from "react-router";
import { IconArrowLeft, IconArrowRight, IconChevronRight } from "@aihot/web/components/icons";
import type { Screen } from "@aihot/web/components/shell/screens";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { pageMeta } from "@aihot/web/lib/seo";
import { reportQuery } from "./api";

export const handle: Screen = { tab: "stock", name: "使用指南" };

export function meta() {
  return pageMeta({
    title: "A 股情报使用指南",
    description: "从投资洞察筛选个股，用一条风电报道练习核对联播原文和播后资金表现，再查估值、回测和模拟成交。",
    path: "/stock/guide",
  });
}

const firstSteps = [
  {
    title: "先看优先研究",
    text: "在「投资洞察」选择日期和时段。先看公司、代码和量化名次，再点「联播原文」核对行业依据。历史回放按当时能取得的资料重建。",
  },
  {
    title: "看还缺什么证据",
    text: "「待验证」列出缺少公司线索、资金未确认或板块分歧的标的。「筛选依据」会说明选股规则。公司被电报点名不代表消息利好。",
  },
  {
    title: "核对依据和风险",
    text: "在「研报提及标的」中按市场、周期和驱动来源筛选个股，核对风险提示。在「最新市场行情」查看盘面和联播板块排行。点击栏目标题可以收起内容。",
  },
];

const example = [
  {
    title: "政策风向",
    to: "/stock/policy?date=2026-12-11&index=399808&q=风电#directory",
    text: "在「查阅全年联播目录」搜“风电”，记下播出日期。点标题看央视视频，再用「政策兑现进度」查相关项目的进展。",
  },
  {
    title: "新闻联播",
    to: "/stock/xwlb?date=2026-12-11&seq=11#segment-11",
    text: "读当期第 11 条正文，核对站内标出的「风电」「风电设备」分别对应哪段原文。回到当期摘要，点「查看播后资金表现」。",
  },
  {
    title: "事件追踪",
    to: "/stock/events?date=2026-12-11&seq=11",
    text: "在「风电设备」核对联播摘录和明阳智能。查看影响分的依据，再分开看板块和个股的主力净额、1 日、3 日和 5 日表现。",
  },
  {
    title: "资金追踪",
    to: "/stock/funds?news=2026-12-11#broadcast",
    text: "在「联播验证」找到风电，看播出后首个交易日的「首日净额」和「1 日超额」。若显示「待开市」，等下一个交易日收盘后再查。",
  },
];

const sections = [
  { title: "实时电报", to: "/stock/telegraph", text: "盘中有新消息？筛选 A 级或 B 级，先读电报，再展开 AI 解读。" },
  { title: "投资板块", to: "/stock/sectors", text: "切换今日、近 7 天和近 30 天，点板块名查联播提及次数和原文摘录。" },
  { title: "核心估值", to: "/stock/valuation", text: "搜指数名称或基金代码，展开看数据日和历史分位。切到「联播联动」查相关报道。" },
  { title: "股市复盘", to: "/stock/daily", text: "收盘后看日报里的「股市风向」，切到周报、月报，找连续出现的主线。" },
  { title: "量化回测", to: "/stock/quant", text: "先看胜率对应多少笔交易，再比较同一测试区间内的净收益和最大回撤。选股榜默认显示全部，可切换为只看前 5 名。" },
  { title: "开放验证", to: "/stock/trading", text: "按股票代码对照模拟计划和委托流水，查哪些委托已成交，哪些被拒绝。" },
  { title: "投资心得", to: "/stock/journal", text: "在「复盘归档」选日期，再用股票名或代码查决策档案，核对当时的理由和后续结果。" },
];

export default function StockGuidePage() {
  const [params] = useSearchParams();
  const search = reportQuery(params.get("date"), params.get("slot"));
  return (
    <article className="mx-auto max-w-[var(--page-max-reading)]">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 data-page-title="" className="text-ui-heading-lg font-semibold text-ink">A 股情报使用指南</h1>
        <IntentLink to={{ pathname: "/", search }} className="inline-flex items-center gap-1 py-2 text-ui-label font-medium text-accent-ink hover:underline">
          <IconArrowLeft size={16} />
          返回投资洞察
        </IntentLink>
      </header>

      <p className="mb-5 text-ui-body-sm leading-relaxed text-ink-2">
        在「新闻追踪」查事件、电报、联播和政策，在「市场分析」看资金、板块和估值。看完「股市复盘」，可以到「策略验证」对照回测、模拟交易和心得。手机上点右上角的栏目名切换。
      </p>

      <ol aria-label="第一次使用投资洞察" className="grid gap-5 rounded-card border border-accent/20 bg-accent-softer p-5 lg:grid-cols-3 lg:gap-6">
        {firstSteps.map((step, i) => (
          <li key={step.title}>
            <h2 className="flex items-center gap-2 text-ui-body-lg font-semibold text-ink">
              <span className="font-mono text-ui-body text-accent">0{i + 1}</span>
              {step.title}
            </h2>
            <p className="mt-1.5 text-ui-body-sm leading-relaxed text-ink-2">{step.text}</p>
          </li>
        ))}
      </ol>

      <div className="mt-6 grid items-start gap-6 side:grid-cols-2">
        <section>
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">联播提到风电，资金跟上了吗？</h2>
          <div className="rounded-card border border-line bg-surface p-5 shadow-[var(--shadow-card)]">
            <p className="text-ui-body-sm leading-relaxed text-ink-3">
              以 2026 年 12 月 11 日的《我国风电产业加快向深远海挺进》为例，点下面的栏目名就能跟着查。
            </p>
            <ol className="my-5">
              {example.map((step) => (
                <li key={step.to} className="relative ml-1 border-l border-line-strong pb-5 pl-5 last:border-transparent last:pb-0">
                  <span className="absolute -left-1 top-2 size-2 rounded-full bg-accent" />
                  <h3>
                    <IntentLink to={step.to} className="inline-flex items-center gap-1 text-ui-body font-semibold text-accent-ink hover:underline">
                      {step.title}
                      <IconArrowRight size={16} />
                    </IntentLink>
                  </h3>
                  <p className="mt-1 text-ui-body-sm leading-relaxed text-ink-2">{step.text}</p>
                </li>
              ))}
            </ol>
            <div className="rounded-tile bg-bg-sunk p-3.5 text-ui-body-sm leading-relaxed text-ink-2">
              <h3 className="mb-1 font-semibold text-ink">怎样读「超额」？</h3>
              假设板块首日涨了 1%，沪深 300 涨了 1.5%，板块就跑输了 0.5 个百分点。如果当天资金净流入，首日对照会显示「分化」。
            </div>
            <p className="mt-4 text-ui-body-sm leading-relaxed text-ink-3">
              想看全市场的资金分布，切到「市场体检」。想比较多期联播后的板块表现，切到「历史回测」。
            </p>
          </div>
        </section>

        <section>
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">其他栏目怎么用</h2>
          <ul className="divide-y divide-line-soft overflow-hidden rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
            {sections.map((section) => (
              <li key={section.to}>
                <IntentLink to={section.to} className="flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-bg-sunk focus-visible:outline-offset-[-3px]">
                  <span className="shrink-0 text-ui-body-sm font-semibold text-accent-ink">{section.title}</span>
                  <span className="grow text-ui-body-sm leading-relaxed text-ink-2">{section.text}</span>
                  <IconChevronRight size={16} className="shrink-0 text-ink-4" />
                </IntentLink>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </article>
  );
}
