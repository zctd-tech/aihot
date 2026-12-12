import { useLocation } from "react-router";
import { IntentLink } from "../ui/IntentLink";

export interface SectionLink {
  to: string;
  label: string;
  /** Keep a selected filter when switching views, without making it part of the active path. */
  href?: string;
  rel?: string;
  current?: boolean;
  compactOnly?: boolean;
}

/** Only the views of the current section. Each is an ordinary, bookmarkable page. */
export function SectionNav({ label, items }: { label: string; items: readonly SectionLink[] }) {
  const { pathname } = useLocation();
  return (
    <nav aria-label={label} className="mb-4 flex flex-wrap border-b border-line lg:gap-x-6">
      {items.map((item) => {
        const active = item.current ?? (pathname === item.to);
        return (
          <IntentLink
            key={item.to}
            to={item.href ?? item.to}
            rel={item.rel}
            aria-current={active ? "page" : undefined}
            className={`-mb-px inline-flex min-h-11 min-w-11 flex-auto items-center justify-center whitespace-nowrap border-b-2 text-ui-label-lg transition-colors active:bg-bg-sunk lg:flex-none lg:text-ui-body ${item.compactOnly ? "wide:hidden" : ""} ${
              active ? "border-accent font-semibold text-accent-ink" : "border-transparent font-medium text-ink-3 hover:text-ink"
            }`}
          >
            {item.label}
          </IntentLink>
        );
      })}
    </nav>
  );
}
