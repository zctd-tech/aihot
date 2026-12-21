import { useState, type FormEvent } from "react";
import { useLoaderData, useNavigate } from "react-router";
import { beijingStamp } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { IconCheck, IconClose, IconExternal, IconSearch } from "@aihot/web/components/icons";
import { safeHttpUrl } from "../backend/types.ts";
import {
  INDIE_CATEGORIES,
  buildFeedHref,
  type IndieItemView,
  type IndieItemsResponse,
} from "./api";

export const handle: Screen = { tab: "indie", name: "独立开发者观察" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") === "all" ? "all" : "selected";
  const category = url.searchParams.get("category") ?? "";
  const q = url.searchParams.get("q") ?? "";
  const minScore = url.searchParams.get("minScore") ?? "";
  const page = url.searchParams.get("page") ?? "1";

  const qs = new URLSearchParams({ mode, page });
  if (category) qs.set("category", category);
  if (q) qs.set("q", q);
  if (minScore) qs.set("minScore", minScore);

  const feed = await loadOr404<IndieItemsResponse>(`/api/indie/items?${qs}`, { signal: request.signal });
  return cachedPage(30, { feed });
}

export function meta() {
  return pageMeta({
    title: "独立开发者观察",
    description: "聚合独立开发领域的需求机会、产品发布、设计体验、开发运维、上线渠道与增长运营精选动态。",
    path: "/indie",
  });
}

function ScoreBadge({ score }: { score: number | null }) {
  if (score === null) return null;
  const scoreLabel = Number.isInteger(score) ? String(score) : score.toFixed(1);
  if (score >= 85) return <Badge tone="hot">{scoreLabel} 分</Badge>;
  if (score >= 80) return <Badge tone="amber">{scoreLabel} 分</Badge>;
  return <Badge tone="neutral">{scoreLabel} 分</Badge>;
}

function IndieItemCard({ item }: { item: IndieItemView }) {
  const showOriginalTitle = Boolean(
    item.originalTitle && item.originalTitle.toLowerCase() !== item.title.toLowerCase(),
  );
  const originalUrl = safeHttpUrl(item.originalUrl);
  const remoteItemUrl = safeHttpUrl(item.remoteItemUrl);
  return (
    <article className="card p-4 transition-colors sm:p-5">
      <div className="flex flex-wrap items-center gap-1.5 text-ui-caption-sm text-ink-3">
        <Badge tone="accent">{item.categoryLabel}</Badge>
        <span className="font-medium text-ink-2">{item.sourceName}</span>
        {item.selected && <Badge tone="selected" dot>精选</Badge>}
        <ScoreBadge score={item.score} />
        <span className="ml-auto shrink-0 text-ink-4 num">{beijingStamp(item.publishedAt)}</span>
      </div>

      <h2 className="mt-2.5 text-ui-body-lg font-semibold leading-snug text-ink break-words">
        {originalUrl ? (
          <a
            href={originalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-accent"
          >
            {item.title}
          </a>
        ) : (
          item.title
        )}
      </h2>

      {showOriginalTitle && (
        <p className="mt-1 text-ui-caption text-ink-4 break-words">{item.originalTitle}</p>
      )}

      {item.summary && (
        <p className="mt-2 text-ui-body-sm leading-relaxed text-ink-2 break-words">{item.summary}</p>
      )}

      {item.reason && (
        <div className="mt-3 rounded-control border border-line-soft bg-bg-sunk px-3 py-2 text-ui-caption leading-relaxed text-ink-2 break-words">
          <span className="font-semibold text-accent">观察理由：</span>
          {item.reason}
        </div>
      )}

      {(originalUrl || (remoteItemUrl && remoteItemUrl !== originalUrl)) && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-ui-caption text-ink-3">
          {originalUrl && (
            <a
              href={originalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-accent hover:text-accent-ink"
            >
              阅读原文
              <IconExternal size={13} />
            </a>
          )}
          {remoteItemUrl && remoteItemUrl !== originalUrl && (
            <a
              href={remoteItemUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-ink-4 hover:text-ink-2"
            >
              雷达详情页
              <IconExternal size={12} />
            </a>
          )}
        </div>
      )}
    </article>
  );
}

export default function IndieFeedPage() {
  const { feed } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const [searchInput, setSearchInput] = useState(feed.q ?? "");

  const categories = feed.categories?.length ? feed.categories : INDIE_CATEGORIES;
  const highOnly = (feed.minScore ?? 0) >= 80;

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void navigate(buildFeedHref({
      mode: feed.mode,
      category: feed.category,
      q: searchInput.trim() || null,
      minScore: feed.minScore,
      page: 1,
    }));
  };

  const clearSearch = () => {
    setSearchInput("");
    void navigate(buildFeedHref({
      mode: feed.mode,
      category: feed.category,
      q: null,
      minScore: feed.minScore,
      page: 1,
    }));
  };

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-ui-caption font-semibold text-accent">
            <span>INDIE RADAR</span>
            {feed.sync.degraded && <Badge tone="hot">同步异常</Badge>}
          </div>
          <h1 data-page-title="" className="mt-1 text-ui-title-5 font-bold leading-tight text-ink lg:text-ui-heading-lg-sm">
            独立开发者观察
          </h1>
          <p className="mt-1 text-ui-body-sm text-ink-3">
            追踪独立开发产品机会、Show HN、V2EX 分享创造、Product Hunt 与增长变现实践
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-ui-caption text-ink-3">
          <Badge tone="neutral">收录 {feed.total} 条</Badge>
          <Badge tone="ok">今日 {feed.todayCount} 条</Badge>
          {feed.sync.lastSuccessAt && (
            <span className="text-ui-caption-sm text-ink-4">
              同步于 {beijingStamp(feed.sync.lastSuccessAt)}
            </span>
          )}
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <IntentLink
          to={buildFeedHref({
            mode: feed.mode,
            category: feed.category,
            q: feed.q,
            minScore: highOnly ? null : 80,
            page: 1,
          })}
          className={`inline-flex h-9 lg:h-8 shrink-0 items-center gap-1.5 rounded-full border pl-2.5 pr-3.5 text-ui-caption-lg font-medium transition-colors ${
            highOnly
              ? "border-accent/40 bg-accent-soft text-accent"
              : "border-line-strong bg-surface text-ink-2 hover:border-ink-4 hover:text-ink"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-flex size-4 items-center justify-center rounded-full border ${
              highOnly ? "border-accent bg-accent text-accent-contrast" : "border-line-strong"
            }`}
          >
            {highOnly && <IconCheck size={11} strokeWidth={3} />}
          </span>
          ≥ 80 分高分 ({feed.highScoreCount})
        </IntentLink>

        <form onSubmit={handleSearchSubmit} className="relative flex min-w-0 flex-1 basis-52 items-center sm:max-w-[320px]">
          <IconSearch size={15} className="pointer-events-none absolute left-3 text-ink-4" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="搜产品、开源库、V2EX / HN…"
            aria-label="搜索独立开发动态"
            className="h-11 min-w-0 lg:h-9 w-full rounded-full border border-line-strong bg-surface pl-8 pr-8 text-ui-caption-lg text-ink placeholder:text-ink-4 outline-none focus:border-accent"
          />
          {(searchInput || feed.q) && (
            <button
              type="button"
              onClick={clearSearch}
              aria-label="清空搜索"
              className="absolute right-2.5 text-ink-4 hover:text-ink"
            >
              <IconClose size={14} />
            </button>
          )}
        </form>
      </div>

      {/* 6 大独立开发分类胶囊栏 */}
      <nav aria-label="独立开发分类筛选" className="flex items-center gap-1.5 overflow-x-auto pb-1">
        <IntentLink
          to={buildFeedHref({ mode: feed.mode, category: null, q: feed.q, minScore: feed.minScore, page: 1 })}
          aria-current={!feed.category ? "page" : undefined}
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-ui-caption-lg font-medium transition-colors ${
            !feed.category
              ? "border-accent/40 bg-accent-soft text-accent"
              : "border-line bg-surface text-ink-3 hover:text-ink"
          }`}
        >
          全部
        </IntentLink>
        {categories.map((cat) => {
          const on = feed.category === cat.key;
          const cnt = feed.categoryCounts?.[cat.key] ?? 0;
          return (
            <IntentLink
              key={cat.key}
              to={buildFeedHref({ mode: feed.mode, category: cat.key, q: feed.q, minScore: feed.minScore, page: 1 })}
              aria-current={on ? "page" : undefined}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-ui-caption-lg font-medium transition-colors ${
                on
                  ? "border-accent/40 bg-accent-soft text-accent"
                  : "border-line bg-surface text-ink-3 hover:text-ink"
              }`}
            >
              <span>{cat.label}</span>
              <span className={`text-ui-caption-sm num ${on ? "text-accent" : "text-ink-4"}`}>{cnt}</span>
            </IntentLink>
          );
        })}
      </nav>

      <div className="min-w-0 space-y-3">
        {feed.items.length === 0 ? (
          <div className="card">
            <EmptyState title="暂无匹配的独立开发动态">
              {feed.q || feed.category || feed.minScore
                ? "可以尝试切换分类、取消高分筛选或清空搜索词。"
                : "后台正在首次拉取独立开发雷达数据，稍后刷新即可查看。"}
            </EmptyState>
          </div>
        ) : (
          feed.items.map((item) => <IndieItemCard key={item.id} item={item} />)
        )}

        {feed.pageCount > 1 && (
          <div className="flex items-center justify-between pt-3 text-ui-label">
            {feed.page > 1 ? (
              <IntentLink
                to={buildFeedHref({
                  mode: feed.mode,
                  category: feed.category,
                  q: feed.q,
                  minScore: feed.minScore,
                  page: feed.page - 1,
                })}
                className="rounded-control border border-line bg-surface px-3.5 py-1.5 font-medium text-ink-2 hover:text-ink"
              >
                ← 上一页
              </IntentLink>
            ) : (
              <span />
            )}
            <span className="text-ui-caption text-ink-3 num">
              第 {feed.page} / {feed.pageCount} 页
            </span>
            {feed.page < feed.pageCount ? (
              <IntentLink
                to={buildFeedHref({
                  mode: feed.mode,
                  category: feed.category,
                  q: feed.q,
                  minScore: feed.minScore,
                  page: feed.page + 1,
                })}
                className="rounded-control border border-line bg-surface px-3.5 py-1.5 font-medium text-ink-2 hover:text-ink"
              >
                下一页 →
              </IntentLink>
            ) : (
              <span />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
