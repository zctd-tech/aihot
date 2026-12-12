import { createContext, useContext, useEffect, useState } from "react";
import { Link, Outlet, useLocation, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { IconChevronDown } from "@aihot/web/components/icons";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import { activeSidebarItem } from "@aihot/web/components/shell/nav";
import { SectionNav } from "@aihot/web/components/shell/SectionNav";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { ChoiceTick, Sheet, sheetChoice } from "@aihot/web/components/ui/Sheet";
import { fetchAdminSession, type AdminSession } from "./api";
import { stockSections, stockViewLink } from "./navigation";

const StockAdminContext = createContext<AdminSession>({ isAdmin: false });

export function useStockAdmin(): AdminSession {
  return useContext(StockAdminContext);
}

export default function StockLayout() {
  const { pathname } = useLocation();
  const [admin, setAdmin] = useState<AdminSession>({ isAdmin: false });
  const [navSheetOpen, setNavSheetOpen] = useState(false);

  const [params] = useSearchParams();
  const section = activeSidebarItem(stockSections, pathname);
  const isReviewPaper = section?.to === "/stock/daily";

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
                  className="inline-flex h-11 items-center gap-1 px-3 text-ui-body-sm font-semibold text-ink transition-colors active:text-accent"
                >
                  <span className="truncate">{section?.label ?? "投资洞察"}</span>
                  <IconChevronDown size={13} className="shrink-0 text-ink-3" />
                </button>
              }
            />
            <Sheet open={navSheetOpen} onClose={() => setNavSheetOpen(false)} title="A 股情报">
              <ul className="mx-4 divide-y divide-line-soft">
                {stockSections.map((item) => {
                  const on = item === section;
                  return (
                    <li key={item.to}>
                      <IntentLink
                        to={item.to}
                        onClick={() => setNavSheetOpen(false)}
                        aria-current={on ? "page" : undefined}
                        className={`-mx-2 rounded-tile px-2 ${sheetChoice(on)}`}
                      >
                        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
                          <span className="shrink-0">{item.label}</span>
                          <span className="text-ui-caption font-normal text-ink-3">{item.desc}</span>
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

        {!isReviewPaper && (
          <nav aria-label="A 股情报" className="mb-3 hidden flex-wrap gap-1 lg:flex wide:hidden">
            {stockSections.map((item) => (
              <IntentLink
                key={item.to}
                to={item.to}
                aria-current={item === section ? "page" : undefined}
                className={`inline-flex min-h-11 items-center rounded-control px-3 text-ui-label-lg transition-colors ${
                  item === section ? "bg-accent-soft font-semibold text-accent-ink" : "font-medium text-ink-3 hover:bg-bg-sunk hover:text-ink"
                }`}
              >
                {item.label}
              </IntentLink>
            ))}
          </nav>
        )}
        {section?.views && (
          <SectionNav label={section.label} items={section.views.map(view => stockViewLink(view, params))} />
        )}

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
