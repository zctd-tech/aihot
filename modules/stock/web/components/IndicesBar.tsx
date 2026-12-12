import { useEffect, useState } from "react";
import { Badge } from "@aihot/web/components/ui/Badge";
import { fetchIndicesClient, type IndexQuoteView } from "../api";

export function IndicesBar({ initial = [] }: { initial?: IndexQuoteView[] }) {
  const [items, setItems] = useState<IndexQuoteView[]>(initial);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const next = await fetchIndicesClient();
      if (active && next.length > 0) setItems(next);
    };
    if (initial.length === 0) void load();
    const timer = setInterval(() => { void load(); }, 20_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [initial.length]);

  if (!items.length) return null;
  const closed = items[0]?.closed ?? false;

  return (
    <div className="mb-4">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-ui-caption font-medium text-ink-4">A 股核心指数</span>
        {closed && <Badge tone="neutral">休市</Badge>}
      </div>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {items.map((idx) => {
          const up = idx.change > 0;
          const down = idx.change < 0;
          const sign = up ? "+" : "";
          return (
            <div
              key={idx.key}
              className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 rounded-tile border border-line bg-surface px-3.5 py-2.5 shadow-[var(--shadow-card)]"
            >
              <div className="max-w-full">
                <div className="truncate text-ui-caption-lg font-medium text-ink-3">{idx.name}</div>
                <div className="font-mono text-ui-body-lg font-semibold text-ink">{idx.value}</div>
              </div>
              <div className={`shrink-0 font-mono text-ui-label font-semibold ${up ? "text-hot" : down ? "text-ok" : "text-ink-4"}`}>
                {sign}{idx.change.toFixed(2)}%
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
