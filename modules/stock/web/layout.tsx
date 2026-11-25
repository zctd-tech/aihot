import { createContext, useContext, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { fetchAdminSession, type AdminSession } from "./api";

const StockAdminContext = createContext<AdminSession>({ isAdmin: false });

export function useStockAdmin(): AdminSession {
  return useContext(StockAdminContext);
}

const SUB_NAV = [
  { to: "/stock", label: "投资洞察", exact: true },
  { to: "/stock/daily", label: "股市日报", exact: false },
  { to: "/stock/quant", label: "量化回测", exact: false },
  { to: "/stock/trading", label: "开放验证", exact: false },
  { to: "/stock/journal", label: "复盘学习", exact: false },
  { to: "/stock/telegraph", label: "实时电报", exact: false },
  { to: "/stock/sectors", label: "投资板块", exact: false },
  { to: "/stock/xwlb", label: "新闻联播", exact: false },
];

export default function StockLayout() {
  const { pathname } = useLocation();
  const [admin, setAdmin] = useState<AdminSession>({ isAdmin: false });
  const isDailyPaper = pathname === "/stock/daily" || pathname.startsWith("/stock/daily/");

  useEffect(() => {
    let active = true;
    void fetchAdminSession().then((session) => {
      if (active) setAdmin(session);
    });
    return () => { active = false; };
  }, []);

  return (
    <StockAdminContext.Provider value={admin}>
      <div className={isDailyPaper ? "pb-10" : "mx-auto max-w-[var(--page-max-wide)] pb-10"}>
        {/* 窄屏（手机及折叠屏）下的 5 视图顶部切换条 */}
        <nav aria-label="A股情报视图切换" className="mb-4 flex items-center gap-1.5 overflow-x-auto pb-1 wide:hidden">
          {SUB_NAV.map((item) => {
            const active = item.exact ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`);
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

        <Outlet />

        <footer className="mt-8 border-t border-line-soft pt-4 text-center text-ui-caption-sm text-ink-4">
          免责声明：以上内容由 AI 基于财联社电报与央视《新闻联播》公开资讯自动整理生成，仅供信息参考与研究，不构成任何投资建议；股市有风险，投资需谨慎。
        </footer>
      </div>
    </StockAdminContext.Provider>
  );
}
