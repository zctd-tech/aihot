import { useState } from "react";
import { Badge } from "@aihot/web/components/ui/Badge";
import type { MacroRadarResponse, RiskRadarResponse } from "../api";

type DrawerTab = "none" | "calendar" | "lhb" | "alerts" | "events";

export function MacroRiskBar({
  macro,
  riskRadar,
}: {
  macro: MacroRadarResponse | null;
  riskRadar: RiskRadarResponse | null;
}) {
  const [tab, setTab] = useState<DrawerTab>("none");

  const hasMacro = Boolean(
    macro && (macro.a50 || macro.yieldCurve || macro.lpr || macro.csiValuations.length > 0 || macro.macroCalendar.length > 0),
  );
  const hasRisk = Boolean(
    riskRadar && !riskRadar.degraded && (
      riskRadar.monitorPool.length > 0 ||
      riskRadar.anomalyPool.length > 0 ||
      riskRadar.dragonTigerTopBuy.length > 0 ||
      riskRadar.upcomingLockups.length > 0
    ),
  );

  if (!hasMacro && !hasRisk) return null;

  const a50 = macro?.a50 ?? null;
  const y10 = macro?.yieldCurve?.y10 ?? null;
  const y10Bp = macro?.yieldCurve?.y10ChangeBp ?? null;
  const hs300 = macro?.csiValuations.find((v) => v.code === "000300") ?? null;
  const erp = macro?.equityRiskPremiumPct ?? null;

  const toggleTab = (next: DrawerTab) => setTab((cur) => (cur === next ? "none" : next));

  return (
    <section className="mb-4 rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
      {/* 宏观与风控紧凑锚条 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-ui-label">
          {a50 && (
            <span className="inline-flex items-baseline gap-1.5" title={`富时中国A50连续合约 · ${a50.datetime}`}>
              <span className="font-sans text-ui-caption font-medium text-ink-4">富时A50</span>
              <strong className="text-ink">{a50.last.toLocaleString("zh-CN", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</strong>
              <span className={a50.changePct > 0 ? "font-semibold text-hot" : a50.changePct < 0 ? "font-semibold text-ok" : "text-ink-4"}>
                {a50.changePct >= 0 ? "+" : ""}{a50.changePct.toFixed(2)}%
              </span>
            </span>
          )}
          {y10 !== null && (
            <span className="inline-flex items-baseline gap-1.5" title={`中债国债收益率 (${macro?.yieldCurve?.date ?? ""})`}>
              <span className="font-sans text-ui-caption font-medium text-ink-4">10Y国债</span>
              <strong className="text-ink">{y10.toFixed(2)}%</strong>
              {y10Bp !== null && (
                <span className={`text-ui-caption ${y10Bp > 0 ? "text-hot" : y10Bp < 0 ? "text-ok" : "text-ink-4"}`}>
                  {y10Bp >= 0 ? "+" : ""}{y10Bp.toFixed(1)}bp
                </span>
              )}
            </span>
          )}
          {macro?.lpr && (
            <span className="inline-flex items-baseline gap-1" title={`LPR (${macro.lpr.date})`}>
              <span className="font-sans text-ui-caption font-medium text-ink-4">LPR</span>
              <span className="text-ink-2">{macro.lpr.lpr1y}%/{macro.lpr.lpr5y ?? "--"}%</span>
            </span>
          )}
          {hs300 && hs300.peTotal !== null && (
            <span className="inline-flex items-baseline gap-1.5" title={`中证官方估值 (${hs300.date})`}>
              <span className="font-sans text-ui-caption font-medium text-ink-4">沪深300 PE</span>
              <strong className="text-ink">{hs300.peTotal.toFixed(1)}x</strong>
              {hs300.dividendYieldPct !== null && (
                <span className="text-ui-caption text-ink-3">股息 {hs300.dividendYieldPct.toFixed(2)}%</span>
              )}
            </span>
          )}
          {erp !== null && (
            <span className="inline-flex items-baseline gap-1" title="沪深300盈利收益率(1/PE) - 10Y国债收益率，越高股票性价比越突出">
              <span className="font-sans text-ui-caption font-medium text-ink-4">股债ERP</span>
              <strong className={erp >= 5 ? "text-hot" : "text-ink"}>{erp.toFixed(2)}%</strong>
            </span>
          )}
        </div>

        {/* 可展开雷达切换胶囊 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {macro && macro.macroCalendar.length > 0 && (
            <button
              type="button"
              onClick={() => toggleTab("calendar")}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                tab === "calendar"
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              宏观日历 ({macro.macroCalendar.length})
            </button>
          )}
          {riskRadar && riskRadar.dragonTigerTopBuy.length > 0 && (
            <button
              type="button"
              onClick={() => toggleTab("lhb")}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                tab === "lhb"
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              龙虎榜 ({riskRadar.dragonTigerTopBuy.length})
            </button>
          )}
          {riskRadar && (riskRadar.monitorPool.length > 0 || riskRadar.anomalyPool.length > 0) && (
            <button
              type="button"
              onClick={() => toggleTab("alerts")}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                tab === "alerts"
                  ? "border-hot bg-hot-soft text-hot"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              监控/异动 ({riskRadar.monitorPool.length}/{riskRadar.anomalyPool.length})
            </button>
          )}
          {riskRadar && (riskRadar.upcomingLockups.length > 0 || riskRadar.recentReductions.length > 0) && (
            <button
              type="button"
              onClick={() => toggleTab("events")}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                tab === "events"
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              解禁/减持/质押
            </button>
          )}
        </div>
      </div>

      {/* 展开面板 1: 中国宏观日历 + 中证宽基估值 */}
      {tab === "calendar" && macro && (
        <div className="border-t border-line-soft bg-bg-sunk px-4 py-3">
          {macro.csiValuations.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-ui-caption-lg">
              <span className="font-medium text-ink-3">中证宽基估值</span>
              {macro.csiValuations.map((v) => (
                <Badge key={v.code} tone="neutral">
                  {v.name} PE {v.peTotal?.toFixed(1) ?? "--"}
                  {v.dividendYieldPct !== null ? ` · 股息 ${v.dividendYieldPct.toFixed(2)}%` : ""}
                </Badge>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {macro.macroCalendar.slice(0, 10).map((ev) => (
              <div
                key={ev.id}
                className="flex items-start justify-between gap-2 rounded-control border border-line-soft bg-surface px-3 py-2 text-ui-caption-lg"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-ui-caption text-ink-4">{ev.time.slice(5)}</span>
                    <Badge tone={ev.importance >= 4 ? "hot" : "amber"}>{ev.country || "中国"}</Badge>
                  </div>
                  <div className="mt-0.5 truncate font-medium text-ink" title={ev.title}>{ev.title}</div>
                </div>
                {(ev.actual !== null || ev.forecast !== null || ev.previous !== null) && (
                  <div className="shrink-0 text-right font-mono text-ui-caption text-ink-3">
                    {ev.actual !== null && <div className="font-semibold text-ink">今值 {ev.actual}{ev.unit ?? ""}</div>}
                    <div>预期 {ev.forecast ?? "--"} / 前值 {ev.previous ?? "--"}</div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 展开面板 2: 全市场龙虎榜 */}
      {tab === "lhb" && riskRadar && (
        <div className="grid grid-cols-1 divide-y divide-line-soft border-t border-line-soft bg-bg-sunk side:grid-cols-2 side:divide-x side:divide-y-0">
          <div className="p-3.5">
            <div className="mb-2 flex items-center justify-between text-ui-caption-lg">
              <span className="font-semibold text-ink-2">龙虎榜净买前排</span>
              <span className="font-mono text-ui-caption text-ink-4">{riskRadar.dragonTigerDate}</span>
            </div>
            <div className="space-y-1.5">
              {riskRadar.dragonTigerTopBuy.slice(0, 6).map((s) => (
                <div key={s.code} className="flex items-center justify-between gap-2 rounded-control bg-surface px-3 py-1.5 text-ui-caption-lg">
                  <div className="min-w-0 truncate">
                    <span className="font-semibold text-ink">{s.name}</span>
                    <span className="ml-1.5 font-mono text-ui-caption text-ink-4">{s.code}</span>
                    <span className="ml-2 text-ui-caption text-ink-3">{s.reason.slice(0, 22)}</span>
                  </div>
                  <div className="shrink-0 font-mono">
                    <span className="font-semibold text-hot">+{(s.netBuyWan / 10000).toFixed(2)}亿</span>
                    <span className={`ml-2 ${s.changePct >= 0 ? "text-hot" : "text-ok"}`}>
                      {s.changePct >= 0 ? "+" : ""}{s.changePct.toFixed(1)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="p-3.5">
            <div className="mb-2 flex items-center justify-between text-ui-caption-lg">
              <span className="font-semibold text-ink-2">龙虎榜净卖前排</span>
              <span className="text-ui-caption text-ink-4">注意筹码派发风险</span>
            </div>
            <div className="space-y-1.5">
              {riskRadar.dragonTigerTopSell.slice(0, 6).map((s) => (
                <div key={s.code} className="flex items-center justify-between gap-2 rounded-control bg-surface px-3 py-1.5 text-ui-caption-lg">
                  <div className="min-w-0 truncate">
                    <span className="font-semibold text-ink">{s.name}</span>
                    <span className="ml-1.5 font-mono text-ui-caption text-ink-4">{s.code}</span>
                    <span className="ml-2 text-ui-caption text-ink-3">{s.reason.slice(0, 22)}</span>
                  </div>
                  <div className="shrink-0 font-mono">
                    <span className="font-semibold text-ok">{(s.netBuyWan / 10000).toFixed(2)}亿</span>
                    <span className={`ml-2 ${s.changePct >= 0 ? "text-hot" : "text-ok"}`}>
                      {s.changePct >= 0 ? "+" : ""}{s.changePct.toFixed(1)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 展开面板 3: 重点监控池 & 严重异常波动 */}
      {tab === "alerts" && riskRadar && (
        <div className="border-t border-line-soft bg-bg-sunk px-4 py-3 text-ui-caption-lg">
          {riskRadar.crossAlerts.length > 0 && (
            <div className="mb-3 rounded-control border border-hot/40 bg-hot-soft px-3 py-2 text-hot">
              <strong>最高危（重点监控 ∩ 严重异动）：</strong>
              {riskRadar.crossAlerts.map((a) => `${a.name}(${a.code})`).join("、")}
            </div>
          )}
          <div className="grid grid-cols-1 gap-3 side:grid-cols-2">
            <div>
              <div className="mb-1.5 font-semibold text-ink-2">交易所重点监控池（{riskRadar.monitorPool.length} 只，L2 风控自动拦截）</div>
              <div className="flex flex-wrap gap-1.5">
                {riskRadar.monitorPool.slice(0, 16).map((m) => (
                  <Badge key={m.code} tone="hot">
                    {m.name} {m.code} ({m.endDate.slice(5)}止)
                  </Badge>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1.5 font-semibold text-ink-2">严重异常波动异动池（{riskRadar.anomalyDate} · {riskRadar.anomalyPool.length} 只）</div>
              <div className="space-y-1">
                {riskRadar.anomalyPool.slice(0, 8).map((a) => (
                  <div key={`${a.code}-${a.ruleCode}`} className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1">
                    <span className="truncate font-medium text-ink">
                      {a.name} <span className="font-mono text-ui-caption text-ink-4">{a.code}</span>
                    </span>
                    <span className="shrink-0 font-mono text-ui-caption text-ink-3">
                      偏离 {a.deviationPct >= 0 ? "+" : ""}{a.deviationPct}%/{a.days}日
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 展开面板 4: 未来解禁 / 股东减持 / 高质押排雷 */}
      {tab === "events" && riskRadar && (
        <div className="grid grid-cols-1 gap-3 border-t border-line-soft bg-bg-sunk px-4 py-3 text-ui-caption-lg side:grid-cols-3">
          <div>
            <div className="mb-1.5 font-semibold text-ink-2">未来 30 天大额解禁 Top</div>
            <div className="space-y-1">
              {riskRadar.upcomingLockups.slice(0, 6).map((l) => (
                <div key={`${l.code}-${l.freeDate}`} className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1">
                  <span className="truncate text-ink">{l.name} <span className="font-mono text-ui-caption text-ink-4">{l.code}</span></span>
                  <span className="shrink-0 font-mono text-ui-caption text-hot">{l.freeDate.slice(5)} · {l.ratioPct}%</span>
                </div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 font-semibold text-ink-2">近 14 日重要股东减持 Top</div>
            <div className="space-y-1">
              {riskRadar.recentReductions.slice(0, 6).map((r, i) => (
                <div key={`${r.code}-${i}`} className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1">
                  <span className="truncate text-ink">{r.name} <span className="font-mono text-ui-caption text-ink-4">{r.code}</span></span>
                  <span className="shrink-0 font-mono text-ui-caption text-ok">-{Math.abs(r.changePctTotal).toFixed(2)}%</span>
                </div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 font-semibold text-ink-2">高股权质押警示（{riskRadar.pledgeStatDate}）</div>
            <div className="space-y-1">
              {riskRadar.highPledges.slice(0, 6).map((p) => (
                <div key={p.code} className="flex items-center justify-between gap-2 rounded-control bg-surface px-2.5 py-1">
                  <span className="truncate text-ink">{p.name} <span className="font-mono text-ui-caption text-ink-4">{p.code}</span></span>
                  <span className="shrink-0 font-mono text-ui-caption text-hot">质押 {p.pledgeRatioPct.toFixed(1)}%</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
