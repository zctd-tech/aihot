import { createContext, useContext, useEffect, useState } from "react";
import { Outlet, useLocation, useRevalidator } from "react-router";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { IconExternal, IconRss } from "@aihot/web/components/icons";
import { fetchIndieAdminSession, triggerIndieSyncClient, type IndieAdminSession } from "./api";

const IndieAdminContext = createContext<IndieAdminSession>({ isAdmin: false });

export function useIndieAdmin(): IndieAdminSession {
  return useContext(IndieAdminContext);
}

const SUB_NAV = [
  { to: "/indie", label: "精选观察", exact: true },
  { to: "/indie/hot", label: "热门创造", exact: false },
  { to: "/indie/daily", label: "独立开发日报", exact: false },
];

export default function IndieLayout() {
  const { pathname } = useLocation();
  const revalidator = useRevalidator();
  const [admin, setAdmin] = useState<IndieAdminSession>({ isAdmin: false });
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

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

  return (
    <IndieAdminContext.Provider value={admin}>
      <div className="mx-auto max-w-[var(--page-max-wide)] pb-10">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 wide:hidden">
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

        <Outlet />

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
