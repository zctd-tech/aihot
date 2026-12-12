import { createContext, useContext, useEffect, useState } from "react";
import { Link, Outlet, useLocation, useRevalidator, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { IconExternal, IconRss } from "@aihot/web/components/icons";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import { SectionNav } from "@aihot/web/components/shell/SectionNav";
import { buildFeedHref, fetchIndieAdminSession, triggerIndieSyncClient, type IndieAdminSession } from "./api";

const IndieAdminContext = createContext<IndieAdminSession>({ isAdmin: false });

export function useIndieAdmin(): IndieAdminSession {
  return useContext(IndieAdminContext);
}

function IndieNav() {
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const feed = pathname === "/indie";
  const all = params.get("mode") === "all";
  const filters = feed ? {
    category: params.get("category"),
    q: params.get("q"),
    minScore: Number(params.get("minScore")) || null,
  } : {};
  return (
    <SectionNav label="独立开发者观察" items={[
      { to: buildFeedHref({ ...filters, mode: "selected" }), label: "精选观察", current: feed && !all },
      { to: buildFeedHref({ ...filters, mode: "all" }), label: "全部动态", current: feed && all },
      { to: "/indie/hot", label: "热门创造" },
      { to: "/indie/daily", label: "开发日报" },
    ]} />
  );
}

export default function IndieLayout() {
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
        <PhoneBar
          leading={
            <Link to="/" aria-label={`${SITE.name} 首页`} className="flex h-11 items-center pl-2.5 pr-2 text-ink">
              <Wordmark size={18} />
            </Link>
          }
        />
        <IndieNav />

        {admin.isAdmin && (
          <div className="mb-3 flex flex-wrap items-center justify-end gap-2.5">
            {syncMsg && <span className="text-ui-caption text-ink-3">{syncMsg}</span>}
            <button
              type="button"
              disabled={syncing}
              onClick={() => { void handleManualSync(); }}
              className="min-h-11 shrink-0 lg:min-h-8 rounded-full border border-line-strong bg-surface px-3.5 text-ui-caption font-medium text-ink-2 transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {syncing ? "同步中…" : "立即同步最新数据"}
            </button>
          </div>
        )}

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
