export type TableAlignment = "left" | "center" | "right";

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "hr" }
  | { type: "code"; lang: string; code: string }
  | { type: "blockquote"; lines: string[] }
  | {
      type: "table";
      headers: string[];
      alignments: TableAlignment[];
      rows: string[][];
    }
  | { type: "unordered-item"; indent: number; text: string }
  | {
      type: "bold-ordered-item";
      indent: number;
      num: string;
      title: string;
      hasColon: boolean;
      rest: string;
    }
  | { type: "ordered-item"; indent: number; num: string; text: string }
  | { type: "paragraph"; text: string };

/** 将 Markdown 表格行按未转义的 `|` 拆分为单元格，去除首尾可选的 `|` 与两端空白。 */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && i + 1 < s.length && s[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** 解析 GFM 表格分隔行（如 `|---|:---:|---:|`），不合法则返回 null。 */
export function parseTableSeparator(line: string, expectedCols: number): TableAlignment[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length !== expectedCols || cells.length === 0) return null;

  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) {
      alignments.push("center");
    } else if (cell.endsWith(":")) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function measureIndent(rawLine: string): number {
  let spaces = 0;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (ch === " ") spaces += 1;
    else if (ch === "\t") spaces += 2;
    else break;
  }
  return spaces;
}

function isBlockStarter(trimmed: string): boolean {
  return /^(?:#{1,4}\s|>\s?|```|[-*•]\s+|\d+[.)、]\s+|(?:[-*_]\s*){3,}$)/.test(trimmed);
}

/** 将股票模块 Markdown 文本解析为块级 AST（支持标题、列表、引用、代码块、分隔线与 GFM 表格）。 */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd());
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && lines[i]!.trim().startsWith("```")) i++;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // 标题 # ~ ####
    if (trimmed.startsWith("#### ")) {
      blocks.push({ type: "heading", level: 4, text: trimmed.slice(5) });
      i++;
      continue;
    }
    if (trimmed.startsWith("### ")) {
      blocks.push({ type: "heading", level: 3, text: trimmed.slice(4) });
      i++;
      continue;
    }
    if (trimmed.startsWith("## ")) {
      blocks.push({ type: "heading", level: 2, text: trimmed.slice(3) });
      i++;
      continue;
    }
    if (trimmed.startsWith("# ")) {
      blocks.push({ type: "heading", level: 1, text: trimmed.slice(2) });
      i++;
      continue;
    }

    // GFM 表格（优先于水平分隔线判断）
    if (trimmed.includes("|") && !trimmed.startsWith(">") && i + 1 < lines.length) {
      const headers = splitTableRow(trimmed);
      const alignments = headers.length > 0 ? parseTableSeparator(lines[i + 1]!, headers.length) : null;
      if (alignments) {
        const rows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowTrimmed = lines[j]!.trim();
          if (!rowTrimmed || !rowTrimmed.includes("|") || isBlockStarter(rowTrimmed)) break;
          const cells = splitTableRow(rowTrimmed);
          const normalized = headers.map((_, colIdx) => cells[colIdx] ?? "");
          rows.push(normalized);
          j++;
        }
        blocks.push({ type: "table", headers, alignments, rows });
        i = j;
        continue;
      }
    }

    // 引用块 >
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // 分隔线 --- / *** / ___
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const indent = measureIndent(rawLine);

    // 无序列表：- / * / •
    if (/^[-*•]\s+/.test(trimmed)) {
      blocks.push({
        type: "unordered-item",
        indent,
        text: trimmed.replace(/^[-*•]\s+/, ""),
      });
      i++;
      continue;
    }

    // 有序条目：`**1) 标题**: ...` / `**1. 标题：**...`
    const boldOrdered = trimmed.match(/^\*\*(\d+[.)、])\s*([^*]+?)\*\*\s*([:：]?)\s*(.*)$/);
    if (boldOrdered) {
      const [, num, title, colon, rest] = boldOrdered;
      const cleanTitle = title!.replace(/[:：]\s*$/, "");
      const hasColon = Boolean(colon) || /[:：]\s*$/.test(title!) || Boolean(rest);
      blocks.push({
        type: "bold-ordered-item",
        indent,
        num: num!,
        title: cleanTitle,
        hasColon,
        rest: rest!,
      });
      i++;
      continue;
    }

    const plainOrdered = trimmed.match(/^(\d+[.)、])\s+(.*)$/);
    if (plainOrdered) {
      const [, num, rest] = plainOrdered;
      blocks.push({
        type: "ordered-item",
        indent,
        num: num!,
        text: rest!,
      });
      i++;
      continue;
    }

    blocks.push({ type: "paragraph", text: trimmed });
    i++;
  }

  return blocks;
}

/** 估算去除行内 Markdown 标记后的可见字符长度，用于表格列宽排版提示。 */
export function visibleCellLength(text: string): number {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+?)`/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .trim().length;
}
