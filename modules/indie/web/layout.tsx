import { createContext, useContext, useEffect, useState } from "react";
import { Link, Outlet, useLocation, useRevalidator } from "react-router";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { IconChevronDown, IconExternal, IconRss } from "@aihot/web/components/icons";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { ChoiceTick, Sheet, sheetChoice } from "@aihot/web/components/ui/Sheet";
import { fetchIndieAdminSession, triggerIndieSyncClient, type IndieAdminSession } from "./api";

const IndieAdminContext = createContext<IndieAdminSession>({ isAdmin: false });

export function useIndieAdmin(): IndieAdminSession {
  return useContext(IndieAdminContext);
}

const SUB_NAV = [
  { to: "/indie", label: "精选观察", desc: "高分独立开发精选", exact: true },
  { to: "/indie/hot", label: "热门创造", desc: "48h 热门产品榜", exact: false },
  { to: "/indie/daily", label: "独立开发日报", desc: "日报 · 周报 · 月报", exact: false },
];

export default function IndieLayout() {
  const { pathname } = useLocation();
  const revalidator = useRevalidator();
  const [admin, setAdmin] = useState<IndieAdminSession>({ isAdmin: false });
  const [navSheetOpen, setNavSheetOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  useEffect(() => {
    setNavSheetOpen(false);
  }, [pathname]);

  useEffect(() => {
    let active = true;
    void fetchIndieAdminSession().then((session) => {
      if (active) setAdmin(session);
    });
    return () => { active = false; };
  }, []);

  const handleManualSync = async () => {
    if (!admin.isAdmin || !admin.csrf || syncing) return;
    setSyncing(true);
    setSyncMsg(null);
    try {
      const res = await triggerIndieSyncClient(admin.csrf);
      setSyncMsg(`已同步 ${res.upsertedItems} 条动态 · ${res.syncedReports} 期报告`);
      void revalidator.revalidate();
    } catch (error) {
      setSyncMsg(error instanceof Error ? error.message : "同步失败");
    } finally {
      setSyncing(false);
    }
  };

  const activeSub = SUB_NAV.find((item) =>
    item.exact ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`),
  );

  return (
    <IndieAdminContext.Provider value={admin}>
      <div className="mx-auto max-w-[var(--page-max-wide)] pb-10">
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
              aria-label="切换独立开发者观察栏目"
              aria-expanded={navSheetOpen}
              className="mr-1.5 inline-flex h-8 max-w-[148px] items-center gap-1 rounded-full border border-line-strong bg-surface px-3 text-ui-caption-lg font-semibold text-ink shadow-[var(--shadow-card)] transition-colors active:bg-bg-sunk"
            >
              <span className="truncate">{activeSub?.label ?? "精选观察"}</span>
              <IconChevronDown size={13} className="shrink-0 text-ink-3" />
            </button>
          }
        />

        <Sheet open={navSheetOpen} onClose={() => setNavSheetOpen(false)} title="独立开发者观察">
          <ul className="mx-4 divide-y divide-line-soft">
            {SUB_NAV.map((item) => {
              const on = item.to === activeSub?.to;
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
          {admin.isAdmin && (
            <div className="mx-4 mt-4 border-t border-line-soft pt-3">
              <button
                type="button"
                disabled={syncing}
                onClick={() => {
                  setNavSheetOpen(false);
                  void handleManualSync();
                }}
                className="w-full rounded-control border border-line-strong bg-surface py-2.5 text-ui-label font-medium text-ink-2 transition-colors active:bg-bg-sunk disabled:opacity-50"
              >
                {syncing ? "同步中…" : "立即同步最新数据"}
              </button>
            </div>
          )}
        </Sheet>

        {/* 平板/折叠屏（lg ~ wide）保留横向切换条；手机端（< lg）已折叠进顶栏与底部 Sheet */}
        <div className="mb-4 hidden flex-wrap items-center justify-between gap-2 lg:flex wide:hidden">
          <nav aria-label="独立开发者观察视图切换" className="flex items-center gap-1.5 overflow-x-auto pb-1">
            {SUB_NAV.map((item) => {
              const active = item.exact
                ? pathname === item.to
                : pathname === item.to || pathname.startsWith(`${item.to}/`);
              return (
                <IntentLink
                  key={item.to}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className={`shrink-0 rounded-control px-3 py-1.5 text-ui-label font-medium transition-colors ${
                    active
                      ? "bg-accent text-accent-contrast"
                      : "border border-line bg-surface text-ink-3 hover:text-ink"
                  }`}
                >
                  {item.label}
                </IntentLink>
              );
            })}
          </nav>

          {admin.isAdmin && (
            <button
              type="button"
              disabled={syncing}
              onClick={() => { void handleManualSync(); }}
              className="h-8 shrink-0 rounded-full border border-line-strong bg-surface px-3 text-ui-caption font-medium text-ink-2 transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {syncing ? "同步中…" : "立即同步"}
            </button>
          )}
        </div>

        {admin.isAdmin && (
          <div className="mb-3 hidden items-center justify-end gap-2.5 wide:flex">
            {syncMsg && <span className="text-ui-caption text-ink-3">{syncMsg}</span>}
            <button
              type="button"
              disabled={syncing}
              onClick={() => { void handleManualSync(); }}
              className="h-8 shrink-0 rounded-full border border-line-strong bg-surface px-3.5 text-ui-caption font-medium text-ink-2 transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {syncing ? "同步中…" : "立即同步最新数据"}
            </button>
          </div>
        )}

        {syncMsg && <p className="mb-3 text-ui-caption text-ink-3 wide:hidden">{syncMsg}</p>}

        <div className="pt-2 lg:pt-0">
          <Outlet />
        </div>

        <footer className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-4 text-ui-caption-sm text-ink-4">
          <span>
            数据源：同步自「独立开发雷达」（每 10 分钟增量拉取，评分 ≥ 85 分实时推送微信），原文版权归各原始社区与作者所有。
          </span>
          <span className="inline-flex items-center gap-3">
            <a
              href="https://newshub.mindmesh.site/feed.xml"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 hover:text-ink-2"
            >
              <IconRss size={12} />
              原始 RSS
            </a>
            <a
              href="https://newshub.mindmesh.site"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 hover:text-ink-2"
            >
              独立开发雷达
              <IconExternal size={12} />
            </a>
          </span>
        </footer>
      </div>
    </IndieAdminContext.Provider>
  );
}
