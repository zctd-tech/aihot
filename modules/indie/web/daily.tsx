import { useLoaderData, useNavigate } from "react-router";
import { beijingStamp } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { IconChevronDown, IconExternal } from "@aihot/web/components/icons";
import { safeHttpUrl } from "../backend/types.ts";
import type { IndieReportKind, IndieReportsResponse } from "./api";

export const handle: Screen = { tab: "indie", name: "独立开发日报" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

function parseKind(raw: string | null): IndieReportKind {
  if (raw === "weekly" || raw === "monthly") return raw;
  return "daily";
}

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const kind = parseKind(url.searchParams.get("kind"));
  const key = url.searchParams.get("key") ?? "";
  const qs = new URLSearchParams({ kind });
  if (key) qs.set("key", key);

  const data = await loadOr404<IndieReportsResponse>(`/api/indie/reports?${qs.toString()}`, {
    signal: request.signal,
  });
  return cachedPage(60, { data });
}

export function meta() {
  return pageMeta({
    title: "独立开发日报 · 独立开发者观察",
    description: "每日 08:00 精编独立开发领域值得关注的新产品、开源工程、技术实践与商业化机会，附周报与月报。",
    path: "/indie/daily",
  });
}

const KIND_TABS: Array<{ kind: IndieReportKind; label: string }> = [
  { kind: "daily", label: "日报" },
  { kind: "weekly", label: "周报" },
  { kind: "monthly", label: "月报" },
];

export default function IndieDailyPage() {
  const { data } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const report = data.report;

  const handleKeyChange = (nextKey: string) => {
    const qs = new URLSearchParams({ kind: data.kind });
    if (nextKey) qs.set("key", nextKey);
    void navigate(`/indie/daily?${qs.toString()}`);
  };

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-ui-caption font-semibold text-accent">INDIE EDITION</div>
          <h1 data-page-title="" className="mt-1 text-ui-title-5 font-bold leading-tight text-ink lg:text-ui-heading-lg-sm">
            独立开发{data.kind === "daily" ? "日报" : data.kind === "weekly" ? "周报" : "月报"}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-full border border-line bg-bg-sunk p-0.5">
            {KIND_TABS.map((t) => {
              const on = data.kind === t.kind;
              return (
                <IntentLink
                  key={t.kind}
                  to={t.kind === "daily" ? "/indie/daily" : `/indie/daily?kind=${t.kind}`}
                  aria-current={on ? "page" : undefined}
                  className={`rounded-full px-3.5 py-1 text-ui-caption-lg font-medium transition-colors ${
                    on ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink"
                  }`}
                >
                  {t.label}
                </IntentLink>
              );
            })}
          </div>

          {data.availableKeys.length > 0 && (
            <span className="relative inline-flex shrink-0 items-center">
              <select
                aria-label="选择期数"
                value={report?.periodKey ?? data.availableKeys[0]}
                onChange={(e) => handleKeyChange(e.target.value)}
                className="h-9 lg:h-8 cursor-pointer appearance-none rounded-full border border-line-strong bg-surface py-0 pl-3.5 pr-8 text-ui-caption-lg font-medium text-ink-2 outline-none focus:border-accent"
              >
                {data.availableKeys.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
              <IconChevronDown size={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-4" />
            </span>
          )}
        </div>
      </header>

      {!report ? (
        <div className="card">
          <EmptyState title="暂无该期报告数据">
            后台定时同步完成后将自动展示最新一期报告。
          </EmptyState>
        </div>
      ) : (
        <div className="space-y-6">
          {/* 头条导语卡片 */}
          <section className="card p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-caption text-ink-3">
              <div className="flex items-center gap-2">
                <Badge tone="accent">
                  {report.periodKey}
                  {report.payload.periodStart && report.payload.periodEnd
                    ? `（${report.payload.periodStart} ~ ${report.payload.periodEnd}）`
                    : ""}
                </Badge>
                <span className="text-ink-4">出刊于 {beijingStamp(report.generatedAt)}</span>
              </div>
              {safeHttpUrl(report.remoteUrl) && (
                <a
                  href={safeHttpUrl(report.remoteUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-accent hover:text-accent-ink"
                >
                  原刊页面
                  <IconExternal size={12} />
                </a>
              )}
            </div>

            <h2 className="mt-3 text-ui-body-lg font-bold leading-snug text-ink sm:text-ui-title-5 break-words">
              {report.leadTitle}
            </h2>

            {report.leadParagraph && (
              <p className="mt-2.5 text-ui-body leading-relaxed text-ink-2 break-words">
                {report.leadParagraph}
              </p>
            )}

            {report.overview && (
              <div className="mt-3 rounded-control border border-line-soft bg-bg-sunk px-4 py-3 text-ui-body-sm leading-relaxed text-ink-2 break-words">
                {report.overview}
              </div>
            )}
          </section>

          {/* 分栏目要闻 */}
          {report.payload.sections.map((sec) => (
            <section key={sec.label} className="space-y-3">
              <div className="px-1">
                <h3 className="text-ui-body-lg font-bold text-ink">{sec.label}</h3>
                {sec.summary && (
                  <p className="mt-1 text-ui-body-sm text-ink-3 break-words">{sec.summary}</p>
                )}
              </div>

              <div className="space-y-2.5">
                {sec.items.map((item, idx) => {
                  const originalUrl = safeHttpUrl(item.originalUrl);
                  return (
                  <article key={`${sec.label}-${idx}-${item.originalUrl}`} className="card p-4 sm:p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-ui-caption-sm text-ink-3">
                      <Badge tone="neutral">{item.sourceName}</Badge>
                      {item.publishedAt && (
                        <span className="text-ink-4 num">{beijingStamp(item.publishedAt)}</span>
                      )}
                    </div>
                    <h4 className="mt-2 text-ui-body font-semibold leading-snug text-ink break-words">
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
                    </h4>
                    {item.summary && (
                      <p className="mt-1.5 text-ui-body-sm leading-relaxed text-ink-2 break-words">
                        {item.summary}
                      </p>
                    )}
                    {originalUrl && (
                      <div className="mt-2.5 flex items-center gap-3 text-ui-caption">
                        <a
                          href={originalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-accent hover:text-accent-ink"
                        >
                          阅读原文
                          <IconExternal size={13} />
                        </a>
                      </div>
                    )}
                  </article>
                  );
                })}
              </div>
            </section>
          ))}

          {/* 快讯速览 */}
          {report.payload.flashes.length > 0 && (
            <section className="card p-5">
              <h3 className="text-ui-body font-bold text-ink">快讯速览</h3>
              <ul className="mt-3 divide-y divide-line-soft">
                {report.payload.flashes.map((f, idx) => {
                  const flashUrl = safeHttpUrl(f.originalUrl);
                  return (
                  <li key={`flash-${idx}-${f.originalUrl}`} className="flex flex-wrap items-baseline justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                    {flashUrl ? (
                      <a
                        href={flashUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-w-0 flex-1 text-ui-body-sm font-medium text-ink hover:text-accent break-words"
                      >
                        {f.title}
                      </a>
                    ) : (
                      <span className="min-w-0 flex-1 text-ui-body-sm font-medium text-ink break-words">
                        {f.title}
                      </span>
                    )}
                    <span className="shrink-0 text-ui-caption-sm text-ink-4">{f.sourceName}</span>
                  </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
