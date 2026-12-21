import { useLoaderData } from "react-router";
import { beijingStamp } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { IconExternal, IconFlame } from "@aihot/web/components/icons";
import { safeHttpUrl } from "../backend/types.ts";
import type { IndieHotResponse } from "./api";

export const handle: Screen = { tab: "indie", name: "热门创造" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const hot = await loadOr404<IndieHotResponse>("/api/indie/hot", { signal: request.signal });
  return cachedPage(60, { hot });
}

export function meta() {
  return pageMeta({
    title: "热门创造 · 独立开发者观察",
    description: "过去 48 小时在 Show HN、V2EX 分享创造、Product Hunt、小众软件等多个社区被共同讨论的独立开发项目与话题。",
    path: "/indie/hot",
  });
}

const RANK_COLOR = ["text-rank-1", "text-rank-2", "text-rank-3"];

export default function IndieHotPage() {
  const { hot } = useLoaderData<typeof loader>();

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="inline-flex items-center gap-1.5 text-ui-caption font-semibold text-hot">
            <IconFlame size={15} />
            48H CROSS-COMMUNITY HOT
          </div>
          <h1 data-page-title="" className="mt-1 text-ui-title-5 font-bold leading-tight text-ink lg:text-ui-heading-lg-sm">
            热门创造榜
          </h1>
          <p className="mt-1 text-ui-body-sm text-ink-3">
            按过去 48 小时内独立社区与媒体的交叉讨论数排序，筛掉单点自嗨，看真正引起共鸣的作品
          </p>
        </div>
        {hot.syncedAt && (
          <span className="text-ui-caption-sm text-ink-4">
            更新于 {beijingStamp(hot.syncedAt)}
          </span>
        )}
      </header>

      {hot.items.length === 0 ? (
        <div className="card">
          <EmptyState title="当前暂无跨源热议榜单">
            当同一款独立开发作品在多个社区或媒体同时被报道讨论时会自动上榜。
          </EmptyState>
        </div>
      ) : (
        <div className="space-y-3">
          {hot.items.map((item, idx) => {
            const originalUrl = safeHttpUrl(item.originalUrl);
            const remoteStoryUrl = safeHttpUrl(item.remoteStoryUrl);
            return (
            <article key={item.id} className="card p-4 sm:p-5">
              <div className="flex items-start gap-3.5">
                <div
                  className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-control bg-bg-sunk text-ui-body font-bold num ${
                    RANK_COLOR[idx] ?? "text-ink-3"
                  }`}
                >
                  {item.rank}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-ui-caption-sm">
                    <Badge tone="hot">{item.sourceCount} 个来源共议</Badge>
                    {item.categoryLabel && <Badge tone="accent">{item.categoryLabel}</Badge>}
                    {item.score !== null && (
                      <Badge tone={item.score >= 85 ? "hot" : item.score >= 80 ? "amber" : "neutral"}>
                        {Number.isInteger(item.score) ? item.score : item.score.toFixed(1)} 分
                      </Badge>
                    )}
                    <span className="ml-auto text-ink-4 num">{beijingStamp(item.latestAt)}</span>
                  </div>

                  <h2 className="mt-2 text-ui-body-lg font-semibold leading-snug text-ink break-words">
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

                  {item.summary && (
                    <p className="mt-2 text-ui-body-sm leading-relaxed text-ink-2 break-words">
                      {item.summary}
                    </p>
                  )}

                  {item.reason && (
                    <div className="mt-2.5 rounded-control border border-line-soft bg-bg-sunk px-3 py-2 text-ui-caption text-ink-2 break-words">
                      <span className="font-semibold text-accent">观察理由：</span>
                      {item.reason}
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-ui-caption">
                    <div className="flex flex-wrap items-center gap-1.5 text-ink-3">
                      <span className="text-ink-4">报道来源：</span>
                      {(item.sourceNames.length > 0 ? item.sourceNames : [item.sourceName]).map((s) => (
                        <Badge key={s} tone="neutral">{s}</Badge>
                      ))}
                    </div>

                    {(originalUrl || remoteStoryUrl) && (
                      <div className="flex items-center gap-3">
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
                        {remoteStoryUrl && (
                          <a
                            href={remoteStoryUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-ink-4 hover:text-ink-2"
                          >
                            事件时间线
                            <IconExternal size={12} />
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
