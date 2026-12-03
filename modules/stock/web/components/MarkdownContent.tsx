import type { ReactNode } from "react";
import { parseMarkdownBlocks, visibleCellLength, type TableAlignment } from "./markdown-parser.ts";

function isSafeHref(href: string): boolean {
  return /^https?:\/\//i.test(href) || (href.startsWith("/") && !href.startsWith("//"));
}

/** 渲染行内 Markdown：**加粗**、`行内代码`、~~删除线~~、[链接](url)，无 dangerouslySetInnerHTML，彻底避免 XSS 与星号裸露。 */
export function InlineMarkdown({ text }: { text: string }) {
  if (!text) return null;
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*(.+?)\*\*|`([^`]+?)`|~~(.+?)~~|\[([^\]]+)\]\(([^)\s]+)\))/g;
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
        <code key={key++} className="rounded-mark bg-well px-1 py-0.5 font-mono text-[0.92em] text-ink">
          {match[3]}
        </code>,
      );
    } else if (match[4] !== undefined) {
      nodes.push(
        <del key={key++} className="text-ink-4">
          {match[4]}
        </del>,
      );
    } else if (match[5] !== undefined && match[6] !== undefined) {
      const label = match[5];
      const href = match[6];
      if (isSafeHref(href)) {
        const external = /^https?:\/\//i.test(href);
        nodes.push(
          <a
            key={key++}
            href={href}
            {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(match[0]);
      }
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return <>{nodes}</>;
}

const ALIGN_CLASS: Record<TableAlignment, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function cellWidthClass(cell: string): string {
  const len = visibleCellLength(cell);
  if (len <= 12) return "whitespace-nowrap";
  if (len > 24) return "min-w-[14rem]";
  return "min-w-[4.5rem]";
}

interface MarkdownContentProps {
  text: string;
  /** compact: 卡片内多维跟踪/决策理由/电报解读；comfortable: 复盘/联播大段正文 */
  density?: "compact" | "comfortable";
  className?: string;
}

/**
 * 股票模块统一 Markdown 块级渲染器：
 * - 支持 # ~ #### 标题、GFM 表格、无序列表（- / * / •）、有序列表（1. / 1) / **1) 标题**:）、引用块、代码块、分隔线与段落；
 * - 行内支持 **加粗**、`行内代码`、~~删除线~~ 与安全链接，保持观澜字阶与行距一致。
 */
export function MarkdownContent({ text, density = "compact", className = "" }: MarkdownContentProps) {
  const blocks = parseMarkdownBlocks(text);
  const baseClass =
    density === "comfortable"
      ? "space-y-2.5 text-ui-body-sm-plus leading-[1.8] text-ink-2 lg:text-ui-body"
      : "space-y-1.5 text-ui-body-sm leading-[1.75] text-ink-2";

  return (
    <div className={`${baseClass} ${className}`.trim()}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            if (block.level === 4) {
              return (
                <h5 key={idx} className="pt-1.5 text-ui-body-sm font-semibold text-ink">
                  <InlineMarkdown text={block.text} />
                </h5>
              );
            }
            if (block.level === 3) {
              return (
                <h4 key={idx} className="pt-2 text-ui-body font-semibold text-ink">
                  <InlineMarkdown text={block.text} />
                </h4>
              );
            }
            if (block.level === 2) {
              return (
                <h3 key={idx} className="pt-2 text-ui-body-lg font-bold text-ink">
                  <InlineMarkdown text={block.text} />
                </h3>
              );
            }
            return (
              <h2 key={idx} className="pt-2 text-ui-heading-sm font-bold text-ink">
                <InlineMarkdown text={block.text} />
              </h2>
            );
          }

          case "table": {
            return (
              <div key={idx} className="my-2 overflow-x-auto rounded-control border border-line-soft">
                <table className="w-full border-collapse text-left text-ui-label leading-[1.6]">
                  <thead>
                    <tr className="border-b border-line bg-bg-sunk text-ui-caption font-semibold text-ink-3">
                      {block.headers.map((header, ci) => (
                        <th
                          key={ci}
                          className={`whitespace-nowrap px-3 py-2 ${ALIGN_CLASS[block.alignments[ci] ?? "left"]}`}
                        >
                          <InlineMarkdown text={header} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri} className="border-b border-line-soft last:border-0">
                        {block.headers.map((_, ci) => {
                          const cell = row[ci] ?? "";
                          return (
                            <td
                              key={ci}
                              className={`px-3 py-2 align-top text-ink-2 ${cellWidthClass(cell)} ${ALIGN_CLASS[block.alignments[ci] ?? "left"]}`}
                            >
                              <InlineMarkdown text={cell} />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          case "blockquote": {
            return (
              <blockquote key={idx} className="space-y-1 border-l-2 border-accent/40 pl-3 text-ink-3">
                {block.lines.map((line, li) => (
                  <p key={li}>
                    <InlineMarkdown text={line} />
                  </p>
                ))}
              </blockquote>
            );
          }

          case "code": {
            return (
              <pre
                key={idx}
                className="overflow-x-auto rounded-control border border-line-soft bg-well px-3 py-2 font-mono text-ui-caption leading-[1.6] text-ink"
              >
                <code>{block.code}</code>
              </pre>
            );
          }

          case "hr": {
            return <hr key={idx} className="my-2 border-0 border-t border-line-soft" />;
          }

          case "unordered-item": {
            const nested = block.indent >= 2;
            return (
              <div key={idx} className={`flex items-start gap-2 ${nested ? "pl-5" : "pl-0.5"}`}>
                <span className="mt-[0.1em] shrink-0 text-accent">{nested ? "◦" : "•"}</span>
                <span className="min-w-0 flex-1">
                  <InlineMarkdown text={block.text} />
                </span>
              </div>
            );
          }

          case "bold-ordered-item": {
            const nested = block.indent >= 2;
            return (
              <div key={idx} className={`flex items-start gap-1.5 ${nested ? "pl-5" : ""}`}>
                <span className="shrink-0 font-mono text-ui-caption-lg font-semibold leading-[1.85] text-accent">
                  {block.num}
                </span>
                <span className="min-w-0 flex-1">
                  <strong className="font-semibold text-ink">{block.title}</strong>
                  {block.hasColon && block.rest ? (
                    <>
                      <span className="text-ink-3">：</span>
                      <InlineMarkdown text={block.rest} />
                    </>
                  ) : null}
                </span>
              </div>
            );
          }

          case "ordered-item": {
            const nested = block.indent >= 2;
            return (
              <div key={idx} className={`flex items-start gap-1.5 ${nested ? "pl-5" : ""}`}>
                <span className="shrink-0 font-mono text-ui-caption-lg font-semibold leading-[1.85] text-accent">
                  {block.num}
                </span>
                <span className="min-w-0 flex-1">
                  <InlineMarkdown text={block.text} />
                </span>
              </div>
            );
          }

          case "paragraph": {
            return (
              <p key={idx}>
                <InlineMarkdown text={block.text} />
              </p>
            );
          }
        }
      })}
    </div>
  );
}
