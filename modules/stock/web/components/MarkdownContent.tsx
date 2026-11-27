import type { ReactNode } from "react";

/** 渲染行内 Markdown：**加粗**、`行内代码`，无 dangerouslySetInnerHTML，彻底避免 XSS 与星号裸露。 */
export function InlineMarkdown({ text }: { text: string }) {
  if (!text) return null;
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*(.+?)\*\*|`([^`]+?)`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    if (match[2] !== undefined) {
      nodes.push(
        <strong key={key++} className="font-semibold text-ink">
          {match[2]}
        </strong>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(
        <code key={key++} className="rounded bg-well px-1 py-0.5 font-mono text-[0.92em] text-ink">
          {match[3]}
        </code>,
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return <>{nodes}</>;
}

interface MarkdownContentProps {
  text: string;
  /** compact: 卡片内多维跟踪/决策理由/电报解读；comfortable: 复盘/联播大段正文 */
  density?: "compact" | "comfortable";
  className?: string;
}

/**
 * 股票模块统一 Markdown 块级渲染器：
 * - 支持 ## / ### / #### 标题、无序列表（- / * / •）、有序列表（1. / 1) / **1) 标题**:）与段落；
 * - 行内支持 **加粗** 与 `行内代码`，保持观澜字阶与行距一致。
 */
export function MarkdownContent({ text, density = "compact", className = "" }: MarkdownContentProps) {
  const lines = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd());
  const baseClass =
    density === "comfortable"
      ? "space-y-2.5 text-ui-body-sm-plus leading-[1.8] text-ink-2 lg:text-ui-body"
      : "space-y-1.5 text-ui-body-sm leading-[1.75] text-ink-2";

  return (
    <div className={`${baseClass} ${className}`.trim()}>
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return null;

        if (trimmed.startsWith("#### ")) {
          return (
            <h5 key={idx} className="pt-1.5 text-ui-body-sm font-semibold text-ink">
              <InlineMarkdown text={trimmed.slice(5)} />
            </h5>
          );
        }
        if (trimmed.startsWith("### ")) {
          return (
            <h4 key={idx} className="pt-2 text-ui-body font-semibold text-ink">
              <InlineMarkdown text={trimmed.slice(4)} />
            </h4>
          );
        }
        if (trimmed.startsWith("## ")) {
          return (
            <h3 key={idx} className="pt-2 text-ui-body-lg font-bold text-ink">
              <InlineMarkdown text={trimmed.slice(3)} />
            </h3>
          );
        }

        // 无序列表：- / * / •
        if (/^[-*•]\s+/.test(trimmed)) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-0.5">
              <span className="mt-[0.1em] shrink-0 text-accent">•</span>
              <span className="min-w-0 flex-1">
                <InlineMarkdown text={trimmed.replace(/^[-*•]\s+/, "")} />
              </span>
            </div>
          );
        }

        // 有序条目：如 `1. ...`、`1) ...`、`**1) 原逻辑验证**: ...`、`**1. 原逻辑验证：**...`
        const boldOrdered = trimmed.match(/^\*\*(\d+[.)、])\s*([^*]+?)\*\*\s*([:：]?)\s*(.*)$/);
        if (boldOrdered) {
          const [, num, title, colon, rest] = boldOrdered;
          const cleanTitle = title!.replace(/[:：]\s*$/, "");
          const hasColon = Boolean(colon) || /[:：]\s*$/.test(title!) || Boolean(rest);
          return (
            <div key={idx} className="flex items-start gap-1.5">
              <span className="font-mono text-ui-caption-lg font-semibold leading-[1.85] text-accent shrink-0">
                {num}
              </span>
              <span className="min-w-0 flex-1">
                <strong className="font-semibold text-ink">{cleanTitle}</strong>
                {hasColon && rest ? (
                  <>
                    <span className="text-ink-3">：</span>
                    <InlineMarkdown text={rest} />
                  </>
                ) : null}
              </span>
            </div>
          );
        }

        const plainOrdered = trimmed.match(/^(\d+[.)、])\s+(.*)$/);
        if (plainOrdered) {
          const [, num, rest] = plainOrdered;
          return (
            <div key={idx} className="flex items-start gap-1.5">
              <span className="font-mono text-ui-caption-lg font-semibold leading-[1.85] text-accent shrink-0">
                {num}
              </span>
              <span className="min-w-0 flex-1">
                <InlineMarkdown text={rest!} />
              </span>
            </div>
          );
        }

        return (
          <p key={idx}>
            <InlineMarkdown text={trimmed} />
          </p>
        );
      })}
    </div>
  );
}
