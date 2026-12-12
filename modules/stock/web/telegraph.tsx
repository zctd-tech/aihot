import { useEffect, useRef, useState } from "react";
import { Link, useLoaderData } from "react-router";
import { beijingStamp } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import {
  streamAnalyzeTelegraphClient,
  type IndexQuoteView,
  type SyncHealthView,
  type TelegraphLevel,
  type TelegraphsResponse,
  type TelegraphView,
} from "./api";
import { IndicesBar } from "./components/IndicesBar";
import { MarkdownContent } from "./components/MarkdownContent";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "实时电报" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const [tele, indices] = await Promise.all([
    loadOr404<TelegraphsResponse>("/api/stock/telegraphs?limit=60", { signal: request.signal }),
    loadOr404<{ items: IndexQuoteView[] }>("/api/stock/indices", { signal: request.signal }).catch(() => ({ items: [] })),
  ]);
  return cachedPage(10, { tele, indices: indices.items });
}

export function meta() {
  return pageMeta({
    title: "财联社实时电报",
    description: "财联社电报秒级 SSE 实时推送，A/B 级重要电报自动预生成 AI 投研解读。",
    path: "/stock/telegraph",
  });
}

export default function StockTelegraphPage() {
  const { tele, indices } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();

  const [items, setItems] = useState<TelegraphView[]>(tele.items);
  const [sync, setSync] = useState<SyncHealthView>(tele.sync);
  const [level, setLevel] = useState<"" | TelegraphLevel>("");
  const [sseState, setSseState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [loadingMore, setLoadingMore] = useState(false);

  // 管理员流式解读弹窗状态
  const [modalItem, setModalItem] = useState<TelegraphView | null>(null);
  const [streamText, setStreamText] = useState("");
  const [streamStatus, setStreamStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [streamErr, setStreamErr] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  const latestCtimeRef = useRef<number>(tele.items[0]?.ctime ?? Math.floor(Date.now() / 1000));

  useEffect(() => {
    latestCtimeRef.current = Math.max(latestCtimeRef.current, ...items.map((i) => i.ctime));
  }, [items]);

  // SSE 实时推送 + 断线自动携带 since 补拉
  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      es = new EventSource(`/api/stock/telegraphs/stream?since=${latestCtimeRef.current}`);
      es.onopen = () => setSseState("live");
      es.addEventListener("telegraphs", (evt) => {
        try {
          const payload = JSON.parse((evt as MessageEvent).data) as { items?: TelegraphView[]; sync?: SyncHealthView };
          if (payload.sync) setSync(payload.sync);
          if (payload.items?.length) {
            setItems((prev) => {
              const map = new Map<number, TelegraphView>();
              for (const n of payload.items!) map.set(n.id, n);
              for (const p of prev) if (!map.has(p.id)) map.set(p.id, p);
              return [...map.values()].sort((a, b) => b.ctime - a.ctime || b.id - a.id).slice(0, 300);
            });
          }
        } catch {
          // ignore malformed SSE event
        }
      });
      es.addEventListener("ping", (evt) => {
        try {
          const payload = JSON.parse((evt as MessageEvent).data) as { sync?: SyncHealthView };
          if (payload.sync) setSync(payload.sync);
        } catch {
          // ignore
        }
      });
      es.onerror = () => {
        setSseState("reconnecting");
        es?.close();
        if (!closed) retryTimer = setTimeout(connect, 5_000);
      };
    };

    connect();
    return () => {
      closed = true;
      es?.close();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  const visibleItems = level ? items.filter((i) => i.level === level) : items;

  const loadMore = async () => {
    const tail = items[items.length - 1];
    if (!tail || loadingMore) return;
    setLoadingMore(true);
    try {
      const qs = new URLSearchParams({ limit: "50", cursor: String(tail.ctime) });
      if (level) qs.set("level", level);
      const res = await fetch(`/api/stock/telegraphs?${qs.toString()}`);
      if (res.ok) {
        const json = (await res.json()) as TelegraphsResponse;
        if (json.items.length > 0) {
          setItems((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...json.items.filter((x) => !seen.has(x.id))];
          });
        }
      }
    } finally {
      setLoadingMore(false);
    }
  };

  const openStreamAnalyze = async (item: TelegraphView) => {
    if (!admin.isAdmin || !admin.csrf) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setModalItem(item);
    setStreamText("");
    setStreamErr(null);
    setStreamStatus("running");

    try {
      await streamAnalyzeTelegraphClient(
        admin.csrf,
        item.id,
        {
          onChunk: (delta) => {
            if (!ac.signal.aborted) setStreamText((prev) => prev + delta);
          },
          onDone: ({ summary, analysis }) => {
            if (ac.signal.aborted) return;
            setStreamStatus("done");
            setItems((prev) => prev.map((t) => (t.id === item.id ? { ...t, aiStatus: "done", aiSummary: summary, aiAnalysis: analysis, aiError: null } : t)));
          },
          onError: (msg) => {
            if (ac.signal.aborted) return;
            setStreamStatus("error");
            setStreamErr(msg);
          },
        },
        ac.signal,
      );
    } catch {
      if (!ac.signal.aborted) {
        setStreamStatus("error");
        setStreamErr("解读连接中断，请重试");
      }
    }
  };

  const closeModal = () => {
    abortRef.current?.abort();
    setModalItem(null);
    setStreamStatus("idle");
  };

  return (
    <div>
      <IndicesBar initial={indices} />

      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">财联社实时电报</h1>
          <p className="mt-1 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">15 秒增量推送 · A/B 级重要电报后台自动预生成 AI 解读
            <Link className="ml-2 inline-block font-medium text-accent-ink hover:underline" to="/stock/events?source=wire">追踪公司电报 →</Link>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={sync.degraded ? "amber" : sseState === "live" ? "ok" : "neutral"} dot>
            {sync.degraded
              ? "行情电报同步延迟"
              : sseState === "live"
                ? "SSE 实时连接中"
                : sseState === "reconnecting"
                  ? "断线重连中…"
                  : "连接中…"}
          </Badge>

          <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
            {([["", "全部"], ["A", "A 级加红"], ["B", "B 级重要"], ["C", "C 级普通"]] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setLevel(val)}
                className={`rounded-mark px-2.5 py-1 text-ui-label font-medium ${
                  level === val ? "bg-surface text-ink shadow-[var(--shadow-thumb)]" : "text-ink-3 hover:text-ink"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </header>

      <section className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
        {visibleItems.length === 0 ? (
          <div className="p-8">
            <EmptyState title="暂无符合条件的电报数据">后台每 15 秒自动同步最新财联社电报。</EmptyState>
          </div>
        ) : (
          <div className="divide-y divide-line-soft">
            {visibleItems.map((item) => {
              const lvlTone = item.level === "A" ? "hot" : item.level === "B" ? "amber" : "neutral";
              const lvlText = item.level === "A" ? "A 级重要" : item.level === "B" ? "B 级关注" : "C 级普通";
              const isOpen = Boolean(expanded[item.id]);
              return (
                <article key={item.id} className="px-4.5 py-4 transition-colors hover:bg-surface-2">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <Badge tone={lvlTone}>{lvlText}</Badge>
                    <span className="font-mono text-ui-caption-lg text-ink-4">{beijingStamp(item.ctime * 1000)}</span>
                    {item.aiStatus === "pending" && <Badge tone="neutral">预解读排队中</Badge>}
                    {item.aiStatus === "running" && <Badge tone="accent">AI 解读中</Badge>}
                    {admin.isAdmin && (
                      <button
                        type="button"
                        disabled={item.aiStatus === "running"}
                        onClick={() => { void openStreamAnalyze(item); }}
                        className="ml-auto rounded-control bg-hot-soft px-2.5 py-1 text-ui-caption font-semibold text-hot transition-colors hover:bg-hot hover:text-accent-contrast disabled:opacity-50"
                      >
                        {item.aiAnalysis ? "重新流式解读" : "AI 深度解读"}
                      </button>
                    )}
                  </div>

                  {item.title && <h2 className="mb-1.5 text-ui-subheading-sm font-[650] leading-[1.5] text-ink">{item.title}</h2>}
                  <p className="text-ui-body-sm-plus leading-[1.7] text-ink-2 lg:text-ui-body lg:leading-[1.75]">{item.content}</p>

                  {item.aiSummary && (
                    <div className="mt-3 rounded-control border border-line-soft bg-well px-3.5 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-body-sm leading-[1.65] text-ink-2">
                        <span>
                          <strong className="font-semibold text-ink">AI 解读：</strong>
                          {item.aiSummary}
                        </span>
                        {item.aiAnalysis && (
                          <button
                            type="button"
                            onClick={() => setExpanded((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                            className="shrink-0 text-ui-label font-semibold text-accent hover:text-accent-ink"
                          >
                            {isOpen ? "收起详情" : "展开完整解读"}
                          </button>
                        )}
                      </div>
                      {isOpen && item.aiAnalysis && (
                        <div className="mt-2.5 border-t border-line-soft pt-2.5">
                          <MarkdownContent text={item.aiAnalysis} density="compact" />
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {items.length >= 20 && (
          <div className="border-t border-line-soft p-3.5 text-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => { void loadMore(); }}
              className="rounded-full border border-line-strong bg-surface px-5 py-2 text-ui-label font-medium text-ink-2 hover:border-ink-4 hover:text-ink disabled:opacity-50"
            >
              {loadingMore ? "加载中…" : "加载更早电报"}
            </button>
          </div>
        )}
      </section>

      {/* 管理员按需流式 AI 解读弹窗 */}
      {modalItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/45 p-4">
          <div className="max-h-[82dvh] w-full max-w-2xl overflow-y-auto rounded-panel border border-line bg-surface shadow-[var(--shadow-pop)]">
            <div className="flex items-center justify-between border-b border-line-soft px-4 py-3">
              <h2 className="text-ui-body-lg font-semibold text-ink">
                单条电报 AI 深度解读
                {streamStatus === "running" && <span className="ml-2 text-ui-label font-normal text-accent">生成中…</span>}
              </h2>
              <button type="button" onClick={closeModal} className="rounded-control border border-line px-2.5 py-1 text-ui-label text-ink-3 hover:text-ink">
                关闭
              </button>
            </div>
            <div className="space-y-3 p-4">
              <div className="rounded-control bg-well p-3.5 text-ui-body-sm leading-[1.65] text-ink-3">
                {modalItem.title ? `【${modalItem.title}】` : ""}
                {modalItem.content}
              </div>
              {streamErr && (
                <div className="rounded-control border border-hot bg-hot-soft px-3 py-2 text-ui-label text-hot">{streamErr}</div>
              )}
              <div className="min-h-28">
                {streamText ? (
                  <MarkdownContent text={streamText} density="comfortable" />
                ) : (
                  <p className="text-ui-body leading-[1.75] text-ink-3">
                    {streamStatus === "running" ? "正在连接模型流式输出…" : ""}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
