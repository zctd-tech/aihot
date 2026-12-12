import { createContext, useContext, useEffect, useState } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { IconChevronDown } from "@aihot/web/components/icons";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { ChoiceTick, Sheet, sheetChoice } from "@aihot/web/components/ui/Sheet";
import { fetchAdminSession, type AdminSession } from "./api";

const StockAdminContext = createContext<AdminSession>({ isAdmin: false });

export function useStockAdmin(): AdminSession {
  return useContext(StockAdminContext);
}

const SUB_NAV: Array<{ to: string; label: string; desc: string; exact: boolean; aliases?: string[] }> = [
  { to: "/", label: "投资洞察", desc: "优先研究 · 时段研报", exact: true, aliases: ["/stock", "/stock/guide"] },
  { to: "/stock/events", label: "事件追踪", desc: "影响评分 · 资金与表现", exact: false },
  { to: "/stock/policy", label: "政策风向", desc: "产业热度 · 兑现进度", exact: false },
  { to: "/stock/funds", label: "资金追踪", desc: "市场体检 · 联播验证", exact: false },
  { to: "/stock/valuation", label: "核心估值", desc: "全球指数 · 历史分位", exact: false },
  { to: "/stock/daily", label: "每日复盘", desc: "日报 · 周报 · 月报", exact: false, aliases: ["/stock/weekly", "/stock/monthly"] },
  { to: "/stock/quant", label: "量化回测", desc: "多模型融合 · 策略回测", exact: false },
  { to: "/stock/trading", label: "开放验证", desc: "交易计划 · 模拟盘", exact: false },
  { to: "/stock/journal", label: "投资心得", desc: "决策档案 · 交易复盘", exact: false },
  { to: "/stock/telegraph", label: "实时电报", desc: "财联社快讯 · AI 解读", exact: false },
  { to: "/stock/sectors", label: "投资板块", desc: "同花顺 451 板块热度", exact: false },
  { to: "/stock/xwlb", label: "新闻联播", desc: "政策主线 · 板块映射", exact: false },
];

export default function StockLayout() {
  const { pathname } = useLocation();
  const [admin, setAdmin] = useState<AdminSession>({ isAdmin: false });
  const [navSheetOpen, setNavSheetOpen] = useState(false);

  const isReviewPaper =
    pathname === "/stock/daily" ||
    pathname.startsWith("/stock/daily/") ||
    pathname === "/stock/weekly" ||
    pathname.startsWith("/stock/weekly/") ||
    pathname === "/stock/monthly" ||
    pathname.startsWith("/stock/monthly/");

  const activeNav = SUB_NAV.find((item) => {
    const targets = [item.to, ...(item.aliases ?? [])];
    return item.exact
      ? targets.includes(pathname)
      : targets.some((t) => pathname === t || pathname.startsWith(`${t}/`));
  });

  useEffect(() => {
    setNavSheetOpen(false);
  }, [pathname]);

  useEffect(() => {
    let active = true;
    void fetchAdminSession().then((session) => {
      if (active) setAdmin(session);
    });
    return () => { active = false; };
  }, []);

  return (
    <StockAdminContext.Provider value={admin}>
      <div className={isReviewPaper ? "pb-10" : "mx-auto max-w-[var(--page-max-wide)] pb-10"}>
        {!isReviewPaper && (
          <>
            <PhoneBar
              leading={
                <Link to="/" aria-label={`${SITE.name} 首页`} className="flex h-11 items-center pl-2.5 pr-2 text-ink">
                  <Wordmark size={18} />
                </Link>
              }
              actions={
                <button
                  type="button"
                  onClick={() => setNavSheetOpen(true)}
                  aria-label="切换 A 股情报栏目"
                  aria-expanded={navSheetOpen}
                  className="mr-1.5 inline-flex h-8 max-w-[148px] items-center gap-1 rounded-full border border-line-strong bg-surface px-3 text-ui-caption-lg font-semibold text-ink shadow-[var(--shadow-card)] transition-colors active:bg-bg-sunk"
                >
                  <span className="truncate">{activeNav?.label ?? "投资洞察"}</span>
                  <IconChevronDown size={13} className="shrink-0 text-ink-3" />
                </button>
              }
            />
            <Sheet open={navSheetOpen} onClose={() => setNavSheetOpen(false)} title="A 股情报">
              <ul className="mx-4 divide-y divide-line-soft">
                {SUB_NAV.map((item) => {
                  const on = item.to === activeNav?.to;
                  return (
                    <li key={item.to}>
                      <IntentLink
                        to={item.to}
                        onClick={() => setNavSheetOpen(false)}
                        aria-current={on ? "page" : undefined}
                        className={`-mx-2 rounded-tile px-2 ${sheetChoice(on)}`}
                      >
                        <span className="flex min-w-0 items-baseline gap-2.5">
                          <span className="shrink-0">{item.label}</span>
                          <span className="truncate text-ui-caption font-normal text-ink-4">{item.desc}</span>
                        </span>
                        {on && <ChoiceTick />}
                      </IntentLink>
                    </li>
                  );
                })}
              </ul>
            </Sheet>
          </>
        )}

        {/* 平板/折叠屏（lg ~ wide）保留顶部横向切换条；手机端（< lg）已折叠进顶栏与底部 Sheet */}
        <nav aria-label="A股情报视图切换" className="mb-4 hidden items-center gap-1.5 overflow-x-auto pb-1 lg:flex wide:hidden">
          {SUB_NAV.map((item) => {
            const targets = [item.to, ...(item.aliases ?? [])];
            const active = item.exact
              ? targets.includes(pathname)
              : targets.some((t) => pathname === t || pathname.startsWith(`${t}/`));
            return (
              <IntentLink
                key={item.to}
                to={item.to}
                aria-current={active ? "page" : undefined}
                className={`shrink-0 rounded-control px-3 py-1.5 text-ui-label font-medium transition-colors ${
                  active ? "bg-accent text-accent-contrast" : "border border-line bg-surface text-ink-3 hover:text-ink"
                }`}
              >
                {item.label}
              </IntentLink>
            );
          })}
        </nav>

        <div className={isReviewPaper ? undefined : "pt-2 lg:pt-0"}>
          <Outlet />
        </div>

        <footer className="mt-8 border-t border-line-soft pt-4 text-center text-ui-caption text-ink-4">
          {pathname === "/stock/guide"
            ? "AI 解读、历史回测和模拟交易记录仅供研究，不构成投资建议。"
            : pathname === "/stock/valuation"
              ? "公开数据仅供研究。历史分位不预测涨跌，也不构成投资建议。"
              : "免责声明：以上内容由 AI 基于财联社电报与央视《新闻联播》公开资讯自动整理生成，仅供信息参考与研究，不构成任何投资建议；股市有风险，投资需谨慎。"}
        </footer>
      </div>
    </StockAdminContext.Provider>
  );
}
