import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import type {
  SectorLiveSignalView,
  StockFundamentalView,
  StockPickView,
  StockQuoteView,
  StockRiskBadgeView,
} from "../api";

export function StockCard({
  stock,
  quote,
  sectorSlug,
  sectorSignal,
  hotStockReason,
  riskBadge,
  fundamental,
}: {
  stock: StockPickView;
  quote?: StockQuoteView;
  sectorSlug?: string | null;
  sectorSignal?: SectorLiveSignalView | null;
  hotStockReason?: string | null;
  riskBadge?: StockRiskBadgeView | null;
  fundamental?: StockFundamentalView | null;
}) {
  const signalTone = stock.signal_source === "双信号共振"
    ? "hot"
    : stock.signal_source === "新闻联播政策"
      ? "accent"
      : "amber";
  const strengthTone = stock.strength === "强" ? "hot" : stock.strength === "中" ? "amber" : "neutral";

  const hasQuote = Boolean(quote && quote.price > 0);
  const up = (quote?.changePct ?? 0) > 0;
  const down = (quote?.changePct ?? 0) < 0;
  const hitLimitUp = Boolean(quote && quote.limitUp > 0 && quote.price >= quote.limitUp - 0.01);
  const hitLimitDown = Boolean(quote && quote.limitDown > 0 && quote.price <= quote.limitDown + 0.01);

  const hasCrossVerify = Boolean(
    hotStockReason ||
    (sectorSignal && (
      sectorSignal.xwlb7dCount > 0 ||
      sectorSignal.mainNetYi !== null ||
      sectorSignal.hotStockCount > 0
    )),
  );

  const sectorBadge = (
    <Badge tone="accent" className="max-w-full !h-auto !whitespace-normal py-0.5">
      {stock.sector}
      {stock.sub_concept ? ` · ${stock.sub_concept}` : ""}
      {sectorSlug ? " ↗" : ""}
    </Badge>
  );

  return (
    <article className="rounded-tile border border-line bg-surface-2 px-4 py-3.5 transition-colors hover:border-line-strong">
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <span className="text-ui-subheading-sm font-[650] leading-[1.45] text-ink">{stock.name}</span>
        <span className="font-mono text-ui-caption-lg text-ink-3">{stock.code}</span>
        <Badge tone="neutral">{stock.market}</Badge>
        {sectorSlug ? (
          <IntentLink className="max-w-full" to={`/stock/sectors?window=7d&slug=${encodeURIComponent(sectorSlug)}`}>
            {sectorBadge}
          </IntentLink>
        ) : (
          sectorBadge
        )}
        <Badge tone={signalTone}>{stock.signal_source}</Badge>
        <Badge tone={strengthTone}>确定性：{stock.strength}</Badge>
        <Badge tone="neutral">{stock.horizon}</Badge>
        {hitLimitUp && <Badge tone="hot">涨停</Badge>}
        {hitLimitDown && <Badge tone="ok">跌停</Badge>}
        {hotStockReason && !hitLimitUp && <Badge tone="hot">今日强势榜</Badge>}
        {riskBadge && riskBadge.tags.slice(0, 2).map((tag) => (
          <Badge key={tag} tone={riskBadge.level === "CRITICAL" || riskBadge.level === "HIGH" ? "hot" : "amber"}>
            ⚠ {tag}
          </Badge>
        ))}
        {riskBadge && riskBadge.lhbNetBuyWan !== null && Math.abs(riskBadge.lhbNetBuyWan) >= 2000 && (
          <Badge tone={riskBadge.lhbNetBuyWan > 0 ? "accent" : "neutral"}>
            龙虎榜 {riskBadge.lhbNetBuyWan > 0 ? "+" : ""}{(riskBadge.lhbNetBuyWan / 10000).toFixed(2)}亿
          </Badge>
        )}
        {hasQuote && quote ? (
          <span className="ml-auto flex items-baseline gap-1.5 font-mono">
            <span className="text-ui-body-lg font-semibold text-ink">¥{quote.price.toFixed(2)}</span>
            <span className={`text-ui-body-sm font-semibold ${up ? "text-hot" : down ? "text-ok" : "text-ink-3"}`}>
              {up ? "+" : ""}
              {quote.changePct.toFixed(2)}%
            </span>
          </span>
        ) : (
          <span className="ml-auto text-ui-caption text-ink-4">暂无报价</span>
        )}
      </div>

      {hasQuote && quote && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-ui-caption-lg text-ink-3">
          {quote.peTtm > 0 && <span>PE(TTM) {quote.peTtm.toFixed(1)}</span>}
          {quote.pb > 0 && <span>PB {quote.pb.toFixed(2)}</span>}
          {quote.mcapYi > 0 && <span>总市值 {quote.mcapYi.toFixed(0)}亿</span>}
          {quote.turnoverPct > 0 && <span>换手 {quote.turnoverPct.toFixed(2)}%</span>}
          {stock.gain_range && <span className="text-ink-4">模型预估 {stock.gain_range}</span>}
          {quote.isStale && (
            <Badge tone="amber">{quote.staleReason ?? "无当日成交"}</Badge>
          )}
        </div>
      )}

      {/* 基本面（新浪三表）× 一致预期（同花顺EPS）× 筹码分布 CYQ */}
      {fundamental && (fundamental.financials || fundamental.forwardPe !== null || fundamental.cyq) && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-mark border border-line-soft bg-surface px-3 py-1.5 font-mono text-ui-caption text-ink-3">
          {fundamental.financials && (fundamental.financials.revenueYoyPct !== null || fundamental.financials.netProfitYoyPct !== null) && (
            <span title={`财报期 ${fundamental.financials.reportPeriod}`}>
              <span className="font-sans text-ink-4">财报({fundamental.financials.reportPeriod.slice(2, 7)}) </span>
              {fundamental.financials.revenueYoyPct !== null && (
                <span>
                  营收
                  <strong className={fundamental.financials.revenueYoyPct >= 0 ? "text-hot" : "text-ok"}>
                    {fundamental.financials.revenueYoyPct >= 0 ? "+" : ""}{fundamental.financials.revenueYoyPct}%
                  </strong>
                </span>
              )}
              {fundamental.financials.netProfitYoyPct !== null && (
                <span className="ml-2">
                  净利
                  <strong className={fundamental.financials.netProfitYoyPct >= 0 ? "text-hot" : "text-ok"}>
                    {fundamental.financials.netProfitYoyPct >= 0 ? "+" : ""}{fundamental.financials.netProfitYoyPct}%
                  </strong>
                </span>
              )}
            </span>
          )}
          {fundamental.forwardPe !== null && (
            <span>
              <span className="font-sans text-ink-4">前向PE </span>
              <strong className="text-ink">{fundamental.forwardPe.toFixed(1)}x</strong>
              {fundamental.peg !== null && <span className="ml-1.5 text-ink-4">PEG {fundamental.peg.toFixed(2)}</span>}
            </span>
          )}
          {fundamental.cyq && (
            <span title={`90%成本区间 ¥${fundamental.cyq.cost90Low}~¥${fundamental.cyq.cost90High} · 筹码峰 ¥${fundamental.cyq.peakPrice}`}>
              <span className="font-sans text-ink-4">筹码 </span>
              获利<strong className={fundamental.cyq.profitRatioPct >= 60 ? "text-hot" : "text-ink"}>{fundamental.cyq.profitRatioPct}%</strong>
              <span className="ml-1.5">均本¥{fundamental.cyq.avgCost.toFixed(2)}</span>
              <span className="ml-1.5 text-ink-4">集中度{fundamental.cyq.concentration90Pct}%</span>
            </span>
          )}
        </div>
      )}

      {/* 政策 × 盘面资金交叉验证条 */}
      {hasCrossVerify && (
        <div className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-mark bg-well px-3 py-1.5 text-ui-caption-lg">
          {sectorSignal?.resonanceLevel && (
            <Badge tone={sectorSignal.resonanceLevel === "三振强共振" ? "hot" : "accent"}>
              {sectorSignal.resonanceLevel}
            </Badge>
          )}
          {(sectorSignal?.xwlb7dCount ?? 0) > 0 && sectorSlug && (
            <IntentLink
              to={`/stock/sectors?window=7d&slug=${encodeURIComponent(sectorSlug)}`}
              className="font-medium text-accent hover:text-accent-ink"
            >
              新闻联播7d·{sectorSignal!.xwlb7dCount}次
            </IntentLink>
          )}
          {sectorSignal && sectorSignal.mainNetYi !== null && (
            <span className="font-mono text-ink-3">
              板块今日{" "}
              {sectorSignal.changePct !== null && (
                <span className={sectorSignal.changePct >= 0 ? "text-hot" : "text-ok"}>
                  {sectorSignal.changePct >= 0 ? "+" : ""}
                  {sectorSignal.changePct.toFixed(2)}%{" · "}
                </span>
              )}
              <span className={sectorSignal.mainNetYi >= 0 ? "font-semibold text-hot" : "text-ok"}>
                主力{sectorSignal.mainNetYi >= 0 ? "+" : ""}
                {sectorSignal.mainNetYi.toFixed(2)}亿
              </span>
            </span>
          )}
          {(sectorSignal?.hotStockCount ?? 0) > 0 && (
            <span className="text-ink-3">
              板块强势/涨停 <strong className="font-mono text-hot">{sectorSignal!.hotStockCount}</strong> 只
              {sectorSignal!.hotSamples[0] ? `（含${sectorSignal!.hotSamples.slice(0, 2).join("、")}）` : ""}
            </span>
          )}
          {hotStockReason && (
            <span className="font-medium text-hot">个股实盘：{hotStockReason}</span>
          )}
        </div>
      )}

      <p className="text-ui-body-sm-plus leading-[1.7] text-ink-2 lg:text-ui-body lg:leading-[1.75]">{stock.logic}</p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-2 text-ui-label leading-[1.65] text-ink-4">
        <span>风险提示：{stock.risk}</span>
        {stock.strength_reason && <span>依据：{stock.strength_reason}</span>}
      </div>
    </article>
  );
}
