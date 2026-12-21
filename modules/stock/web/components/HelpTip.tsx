import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface HelpTipProps {
  /** 术语中文标题 */
  title: string;
  /** 可选：原始英文术语，展示在标题右侧供进阶参考 */
  term?: string;
  /** 通俗易懂的大白话解释 */
  desc: ReactNode;
  /** 可选：怎么看指标好坏的快速参考 */
  guide?: string;
  /** 按钮无障碍标签（默认使用 title） */
  ariaLabel?: string;
  /** 额外样式 */
  className?: string;
}

/**
 * 轻量级「小问号」术语解释浮层：
 * - 桌面端支持鼠标悬停即看，也支持点击固定；
 * - 移动端支持点击展开、点外部或滚动关闭；
 * - 使用 Portal + fixed 智能防溢出定位，避免被表格或卡片的 overflow 裁切。
 */
export function HelpTip({ title, term, desc, guide, ariaLabel, className = "" }: HelpTipProps) {
  const [pos, setPos] = useState<{ top: number; left: number; placement: "bottom" | "top" } | null>(null);
  const [pinned, setPinned] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const id = useId();
  const open = pos !== null;

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const computePos = () => {
    const el = btnRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const popW = Math.min(288, window.innerWidth - 16);
    const estH = 160;
    const below = window.innerHeight - r.bottom > estH || r.top < estH;
    const rawLeft = r.left + r.width / 2 - popW / 2;
    const left = Math.min(Math.max(8, rawLeft), window.innerWidth - popW - 8);
    const top = below ? r.bottom + 8 : Math.max(8, r.top - 8);
    return { top, left, placement: (below ? "bottom" : "top") as "bottom" | "top" };
  };

  const openTip = () => {
    clearCloseTimer();
    const next = computePos();
    if (next) setPos(next);
  };

  const scheduleClose = () => {
    if (pinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setPos(null);
    }, 120);
  };

  const closeAll = () => {
    clearCloseTimer();
    setPinned(false);
    setPos(null);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!btnRef.current?.contains(target) && !popRef.current?.contains(target)) {
        closeAll();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeAll();
    };
    const onScrollOrResize = () => closeAll();

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open]);

  useEffect(() => () => clearCloseTimer(), []);

  return (
    <span className={`inline-flex items-center align-middle ${className}`}>
      <button
        ref={btnRef}
        type="button"
        aria-label={ariaLabel ?? `解释：${title}`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onMouseEnter={openTip}
        onMouseLeave={scheduleClose}
        onFocus={openTip}
        onBlur={scheduleClose}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (pinned) {
            closeAll();
          } else {
            setPinned(true);
            openTip();
          }
        }}
        className={`ml-1 inline-flex size-[15px] shrink-0 cursor-help items-center justify-center rounded-full border text-ui-micro-7 font-semibold leading-none transition-colors ${
          open
            ? "border-accent bg-accent-soft text-accent"
            : "border-line-strong bg-bg-sunk text-ink-4 hover:border-accent hover:text-accent"
        }`}
      >
        ?
      </button>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popRef}
            id={id}
            role="tooltip"
            onMouseEnter={clearCloseTimer}
            onMouseLeave={scheduleClose}
            style={{
              top: pos.top,
              left: pos.left,
              transform: pos.placement === "top" ? "translateY(-100%)" : undefined,
            }}
            className="fixed z-50 w-[300px] max-w-[calc(100vw-16px)] rounded-control border border-line bg-raised p-3.5 text-left text-ui-label leading-[1.65] text-ink-2 shadow-[var(--shadow-pop)]"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-1.5 border-b border-line-soft pb-1.5">
              <span className="font-semibold text-ink">{title}</span>
              {term && <span className="font-mono text-ui-caption text-ink-4">{term}</span>}
            </div>
            <div className="mt-1.5 text-ink-2">{desc}</div>
            {guide && (
              <div className="mt-2 rounded-mark bg-bg-sunk px-2.5 py-1.5 text-ui-caption leading-relaxed text-ink-3">
                <span className="font-medium text-ink-2">怎么看：</span>
                {guide}
              </div>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
