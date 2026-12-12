import { useEffect, useState } from "react";
import { Link, useLoaderData, useNavigate, useNavigation, useSearchParams } from "react-router";
import { beijingDate } from "@aihot/contracts/time";
import { apiGet, cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import {
  fetchStockQuotesClient,
  submitManualXwlbClient,
  type StockQuoteView,
  type XwlbDetailResponse,
  type XwlbListResponse,
} from "./api";
import { MarkdownContent } from "./components/MarkdownContent";
import { StockCard } from "./components/StockCard";
import type { ValuationPage } from "../valuation";
import { broadcastUrl, relatedCodes, themes } from "../broadcast";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock-xwlb", name: "新闻联播" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const dateParam = url.searchParams.get("date");
  const list = await loadOr404<XwlbListResponse>("/api/stock/xwlb?limit=30&page=1", { signal: request.signal });
  const activeDate = dateParam || list.items[0]?.date || null;
  let detail: XwlbDetailResponse | null = null;
  let detailError: string | null = null;
  if (activeDate) {
    try {
      detail = await apiGet<XwlbDetailResponse>(`/api/stock/xwlb/${encodeURIComponent(activeDate)}`, { signal: request.signal });
    } catch (error) {
      if (request.signal.aborted) throw error;
      detailError = (error as { status?: number }).status === 404 ? "暂无该项详情" : "新闻联播详情加载失败，请重试";
    }
  }
  const indices: Record<number, { code: string; text: string }[]> = {};
  if (detail?.status === "done") {
    const quotes = await apiGet<ValuationPage>("/api/stock/valuation", { signal: request.signal }).catch((error) => {
      if (request.signal.aborted) throw error;
      return null;
    });
    if (quotes) {
      for (const seg of detail.segments) {
        const codes = relatedCodes(seg.mentions.map((m) => m.sectorName));
        indices[seg.seq] = quotes.universe.filter((r) => codes.includes(r.code)).map((r) => {
          const v = quotes.snapshot?.readings[r.code];
          return { code: r.code, text: r.name + (v ? " · " + r.metric + " 分位 " + v.rank.toFixed(1) + "%（" + v.date + "）" : "") };
        });
      }
    }
  }
  return cachedPage(detailError ? 0 : 60, { list, detail, detailError, activeDate, indices });
}

export function meta() {
  return pageMeta({
    title: "每日《新闻联播》政策汇总",
    description: "每日自动抓取央视《新闻联播》逐条完整文字稿，结构化标注受益细分板块并产出政策洞察与个股关注清单。",
    path: "/stock/xwlb",
  });
}

function Transcript({ body, focused }: { body: string; focused: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const foldable = body.length > 150 && !focused;
  return <>
    <p className={"whitespace-pre-wrap text-ui-body-sm-plus leading-[1.7] text-ink-3 lg:text-ui-body lg:leading-[1.75]" +
      (foldable && !expanded ? " line-clamp-3" : "")}>{body}</p>
    {foldable && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="mt-1 text-ui-label text-accent">{expanded ? "收起原文" : "展开原文"}</button>}
  </>;
}

export default function StockXwlbPage() {
  const { list, detail, activeDate, detailError, indices } = useLoaderData<typeof loader>();
  const [search] = useSearchParams();
  const focus = Number(search.get("seq"));
  const admin = useStockAdmin();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const loadingDetail = navigation.location?.pathname === "/stock/xwlb";

  const [quotes, setQuotes] = useState<Record<string, StockQuoteView>>({});

  useEffect(() => {
    const codes = (detail?.stocks ?? []).map((s) => s.code);
    if (codes.length === 0) return;
    let active = true;
    void fetchStockQuotesClient(codes).then((next) => {
      if (active && Object.keys(next).length > 0) setQuotes((prev) => ({ ...prev, ...next }));
    });
    return () => { active = false; };
  }, [detail?.date, detail?.stocks.length]);

  // 管理员手动补录弹窗
  const [modalOpen, setModalOpen] = useState(false);
  const [inDate, setInDate] = useState(() => beijingDate(Date.now()));
  const [inContent, setInContent] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [modalErr, setModalErr] = useState<string | null>(null);
  const [needOverwriteConfirm, setNeedOverwriteConfirm] = useState(false);

  const pickDate = (date: string) => {
    void navigate(`/stock/xwlb?date=${encodeURIComponent(date)}`, { preventScrollReset: true });
  };

  const handleSubmitManual = async (overwrite: boolean) => {
    if (!admin.isAdmin || !admin.csrf || submitting) return;
    setSubmitting(true);
    setModalErr(null);
    try {
      const result = await submitManualXwlbClient(admin.csrf, {
        date: inDate,
        content: inContent,
        overwrite,
      });
      setModalOpen(false);
      setInContent("");
      setNeedOverwriteConfirm(false);
      void navigate(`/stock/xwlb?date=${result.date}`);
    } catch (error) {
      const status = (error as Error & { status?: number }).status;
      if (status === 409) {
        setNeedOverwriteConfirm(true);
        setModalErr(error instanceof Error ? error.message : "该日期已有记录，请确认是否覆盖重跑");
      } else {
        setModalErr(error instanceof Error ? error.message : "补录分析失败");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">每日《新闻联播》汇总</h1>
          <p className="mt-1 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">
            每晚自动抓取央视官网逐条文字稿 · 标注细分板块并推送微信晚报
          </p>
        </div>

        <div className="flex flex-wrap gap-4 text-ui-label font-semibold text-accent">
          <Link to={"/stock/policy" + (detail?.status === "done" ? "?date=" + detail.date : "")}>政策风向 →</Link>
          <Link to="/stock/valuation?view=broadcast">查看指数联动 →</Link>
        </div>
        {admin.isAdmin && (
          <button
            type="button"
            onClick={() => { setModalOpen(true); setModalErr(null); setNeedOverwriteConfirm(false); }}
            className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-semibold text-accent-contrast hover:bg-accent-ink"
          >
            ＋ 手动补录 / 覆盖重跑
          </button>
        )}
      </header>

      {list.items.length === 0 ? (
        <div className="rounded-card border border-line bg-surface p-8 shadow-[var(--shadow-card)]">
          <EmptyState title="暂无《新闻联播》归档记录">
            系统会在每晚 19:45–22:30 自动探测抓全央视官网当日文字稿并解析。
          </EmptyState>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 side:grid-cols-[232px_minmax(0,1fr)]">
          {/* 左：历史期次列表 */}
          <aside className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
            <div className="flex items-center justify-between border-b border-line-soft px-3.5 py-3">
              <span className="text-ui-body-sm font-semibold text-ink">历史期次</span>
              <Badge tone="neutral">{list.total} 期</Badge>
            </div>
            <div className="max-h-[70dvh] divide-y divide-line-soft overflow-y-auto">
              {list.items.map((item) => {
                const active = item.date === activeDate;
                return (
                  <button
                    key={item.date}
                    type="button"
                    onClick={() => { void pickDate(item.date); }}
                    className={`w-full px-3.5 py-3 text-left transition-colors ${
                      active ? "border-l-2 border-accent bg-accent-soft" : "hover:bg-bg-sunk"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono text-ui-body-sm font-semibold text-ink">{item.date}</span>
                      <Badge tone={item.status === "done" ? "ok" : item.status === "failed" ? "hot" : "amber"}>
                        {item.status === "done" ? "已分析" : item.status === "failed" ? "失败" : "处理中"}
                      </Badge>
                    </div>
                    {item.summary && (
                      <p className="mt-1 line-clamp-2 text-ui-caption leading-relaxed text-ink-3">{item.summary}</p>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>

          {/* 右：当日逐条正文、板块标注与政策精选 */}
          <section className="space-y-4">
            {loadingDetail ? (
              <p role="status" className="p-4 text-ui-label text-ink-3">正在加载详情…</p>
            ) : detailError ? (
              <p role="alert" className="p-4 text-ui-label text-ink">{detailError}</p>
            ) : !detail ? (
              <div className="rounded-card border border-line bg-surface p-8 shadow-[var(--shadow-card)]">
                <EmptyState title="请从左侧选择一期《新闻联播》" />
              </div>
            ) : (
              <>
                <div className="rounded-card border border-line bg-surface p-4.5 shadow-[var(--shadow-card)]">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-ui-heading-sm font-semibold text-ink">{detail.date}《新闻联播》政策洞察</h2>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {detail.status === "done" && (
                        <Link className="text-ui-label font-semibold text-accent-ink hover:underline"
                          to={"/stock/funds?news=" + detail.date + "#broadcast"}>查看播后资金表现 →</Link>
                      )}
                      {detail.marketMood && (
                        <Badge tone={detail.marketMood === "偏多" ? "hot" : detail.marketMood === "偏空" ? "ok" : "amber"}>
                          情绪：{detail.marketMood}
                        </Badge>
                      )}
                      <Badge tone={detail.status === "done" ? "ok" : detail.status === "failed" ? "hot" : "amber"}>
                        {detail.status === "done" ? "已完成" : detail.status === "failed" ? "抓取/分析失败" : "分析中"} · {detail.sourceMode === "manual" ? "手动补录" : "央视自动抓取"}
                      </Badge>
                    </div>
                  </div>
                  {detail.errorMessage && (
                    <div className="mb-2 rounded-control border border-hot bg-hot-soft px-3 py-2 text-ui-label text-hot">
                      {detail.errorMessage}
                    </div>
                  )}
                  {detail.summary && (
                    <p className="mb-2.5 text-ui-subheading-sm font-[650] leading-[1.55] text-ink">{detail.summary}</p>
                  )}
                  {detail.insightMd && (
                    <div className="rounded-control bg-accent-softer px-4 py-3">
                      <MarkdownContent text={detail.insightMd} density="comfortable" />
                    </div>
                  )}
                </div>

                {/* 逐条新闻正文与标准板块映射 */}
                <div className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between border-b border-line-soft px-4 py-3">
                    <h3 className="text-ui-body-lg font-semibold text-ink">逐条正文与细分板块标注</h3>
                    <span className="text-ui-caption text-ink-4">共 {detail.segments.length} 条独立新闻</span>
                  </div>
                  <div className="divide-y divide-line-soft">
                    {detail.segments.map((seg) => (
                      <article key={seg.id} id={"segment-" + seg.seq} className="scroll-mt-32 px-4.5 py-4 target:bg-accent-softer">
                        <div className="mb-2 flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-ui-body-sm text-ink-4">{seg.seq}.</span>
                          {seg.sourceUrl ? (
                            <a href={seg.sourceUrl} target="_blank" rel="noreferrer" className="text-ui-body-lg font-[650] leading-[1.5] text-ink hover:text-accent">
                              {seg.title}
                            </a>
                          ) : (
                            <span className="text-ui-body-lg font-[650] leading-[1.5] text-ink">{seg.title}</span>
                          )}
                          {seg.mentions.length > 0 && (
                            <Link to={`/stock/events?date=${detail.date}&seq=${seg.seq}`}
                              className="text-ui-label font-medium text-accent-ink hover:underline">影响评分与后续表现 →</Link>
                          )}
                          {seg.mentions.length > 0 ? (
                            seg.mentions.map((m) => (
                              <Badge key={m.sectorSlug} tone={m.direction === "利好" ? "accent" : "neutral"}>
                                {m.sectorName}
                              </Badge>
                            ))
                          ) : (
                            <Badge tone="neutral">无投资板块关联</Badge>
                          )}
                        </div>
                        {seg.mentions.length > 0 && (
                          <div className="mb-2 space-y-1.5">
                            {seg.mentions.map((m) => (
                              <div key={m.sectorSlug} className="rounded-mark bg-well px-3 py-1.5 text-ui-label leading-[1.65] text-ink-2">
                                <span className="font-semibold text-accent">{m.sectorName}</span>
                                {m.subConcepts.length > 0 && <span className="text-ink-4">（{m.subConcepts.join(" / ")}）</span>}
                                ：{m.excerpt}
                              </div>
                            ))}
                          </div>
                        )}
                        {!!indices[seg.seq]?.length && <div className="my-3 flex flex-wrap items-center gap-2 text-ui-label">
                          <span className="text-ink-3">相关指数 · 最新估值</span>
                          {indices[seg.seq].map((r) => <Link key={r.code} className="rounded-mark bg-accent-soft px-2 py-1 font-semibold text-accent-ink"
                            to={broadcastUrl(r.code, detail.date, seg.seq, search.get("scope") === "theme" &&
                              seg.mentions.some((m) => themes[r.code]?.includes(m.sectorName))) + "#lb-story-" + seg.seq}>{r.text} →</Link>)}
                        </div>}
                        <Transcript body={seg.body} focused={seg.seq === focus} />
                      </article>
                    ))}
                  </div>
                </div>

                {/* 当日新闻联播精选标的 */}
                {detail.stocks.length > 0 && (
                  <div className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
                    <div className="flex items-center justify-between border-b border-line-soft px-4 py-3">
                      <h3 className="text-ui-body-lg font-semibold text-ink">当期新闻联播政策标的</h3>
                      <Badge tone="neutral">{detail.stocks.length} 只</Badge>
                    </div>
                    <div className="space-y-3 p-4">
                      {detail.stocks.map((st) => <StockCard key={st.code} stock={st} quote={quotes[st.code]} />)}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {/* 管理员手动补录 / 覆盖重跑弹窗 */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/45 p-4">
          <div className="w-full max-w-xl rounded-panel border border-line bg-surface shadow-[var(--shadow-pop)]">
            <div className="flex items-center justify-between border-b border-line-soft px-4 py-3">
              <h2 className="text-ui-body-lg font-semibold text-ink">手动补录 / 覆盖《新闻联播》全文</h2>
              <button type="button" onClick={() => setModalOpen(false)} className="rounded-control border border-line px-2.5 py-1 text-ui-label text-ink-3 hover:text-ink">
                关闭
              </button>
            </div>
            <div className="space-y-3 p-4">
              <div className="flex items-center gap-3">
                <label htmlFor="xwlb-date" className="text-ui-label font-semibold text-ink-2">日期</label>
                <input
                  id="xwlb-date"
                  type="date"
                  value={inDate}
                  onChange={(e) => { setInDate(e.target.value); setNeedOverwriteConfirm(false); }}
                  className="rounded-control border border-line bg-surface px-2.5 py-1 text-ui-label text-ink"
                />
              </div>
              <textarea
                rows={7}
                value={inContent}
                onChange={(e) => setInContent(e.target.value)}
                placeholder="粘贴《新闻联播》完整文字稿，保存后将重新切分条目、映射细分标准板块并刷新排行榜（已发过的当日微信晚报不会重复推送）…"
                className="w-full rounded-control border border-line bg-surface p-3 text-ui-body-sm leading-relaxed text-ink"
              />
              {modalErr && (
                <div className="rounded-control border border-hot bg-hot-soft px-3 py-2 text-ui-label text-hot">{modalErr}</div>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setModalOpen(false)} className="rounded-control border border-line px-3.5 py-1.5 text-ui-label text-ink-3">
                  取消
                </button>
                {needOverwriteConfirm ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => { void handleSubmitManual(true); }}
                    className="rounded-control bg-hot px-3.5 py-1.5 text-ui-label font-semibold text-accent-contrast disabled:opacity-50"
                  >
                    {submitting ? "覆盖分析中…" : "确认覆盖并重新分析"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => { void handleSubmitManual(false); }}
                    className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-semibold text-accent-contrast disabled:opacity-50"
                  >
                    {submitting ? "保存分析中…" : "保存并分析"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
