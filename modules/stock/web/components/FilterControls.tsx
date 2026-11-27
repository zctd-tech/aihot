import type { ReactNode, SelectHTMLAttributes } from "react";
import { IconCheck, IconChevronDown } from "@aihot/web/components/icons";

const PILL_BASE =
  "h-9 lg:h-8 rounded-full border font-medium transition-colors duration-150";
const PILL_IDLE =
  "border-line-strong bg-surface text-ink-2 hover:border-ink-4 hover:text-ink";
const PILL_ACTIVE =
  "border-accent/40 bg-accent-soft text-accent";

/**
 * 统一胶囊下拉筛选器：关闭 iOS/macOS 原生外观（appearance-none），
 * 与 FilterToggle 保持完全一致的高度、圆角、描边、字号与选中高亮。
 */
export function FilterSelect({
  active = false,
  className = "",
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { active?: boolean }) {
  return (
    <span className={`relative inline-flex shrink-0 items-center ${className}`}>
      <select
        className={`${PILL_BASE} ${active ? PILL_ACTIVE : PILL_IDLE} w-full cursor-pointer appearance-none py-0 pl-3.5 pr-8 text-ui-body-lg outline-none focus:border-accent lg:text-ui-label`}
        {...rest}
      >
        {children}
      </select>
      <IconChevronDown
        size={13}
        className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 ${active ? "text-accent" : "text-ink-4"}`}
      />
    </span>
  );
}

/**
 * 统一胶囊开关筛选器：与 FilterSelect 同高同圆角同字重，带勾选圆点。
 */
export function FilterToggle({
  on,
  onToggle,
  children,
}: {
  on: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      className={`${PILL_BASE} ${on ? PILL_ACTIVE : PILL_IDLE} inline-flex shrink-0 select-none items-center gap-1.5 whitespace-nowrap pl-2.5 pr-3.5 text-ui-label active:scale-[0.98]`}
    >
      <span
        aria-hidden="true"
        className={`inline-flex size-4 items-center justify-center rounded-full border transition-colors duration-150 ${
          on ? "border-accent bg-accent text-accent-contrast" : "border-line-strong"
        }`}
      >
        {on && <IconCheck size={11} strokeWidth={3} />}
      </span>
      {children}
    </button>
  );
}
