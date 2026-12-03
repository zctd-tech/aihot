// Site navigation in one place: the desktop sidebar's sections and the phone tab bar's tabs, the engine's
// and the site's modules'.
import type { ReactNode } from "react";
import { NAV, subjectAfter, withSubject } from "@aihot/site";
import { webModules } from "../../site-modules";
import {
  IconBolt, IconBookmark, IconDoc, IconFlame, IconGrid, IconHeart, IconList, IconPlug, IconUser,
} from "../icons";

export interface NavItem {
  to: string;
  label: string;
  icon: (p: { size?: number }) => ReactNode;
  /** Match the path exactly (the home page). */
  end?: boolean;
  /** Other pages the entry stands for: they and the pages under them light it too. */
  covers?: string[];
  /** Shows the unread dot while the changelog has news. */
  changelog?: boolean;
}

const SECTIONS: Array<{ key: string; title: string; items: NavItem[] }> = [
  {
    key: "content",
    title: "AI 行业观察",
    items: [
      { to: "/featured", label: "精选", icon: IconBolt, end: true },
      { to: "/all", label: subjectAfter("全部", "动态"), icon: IconList },
      { to: "/hot", label: "热点榜", icon: IconFlame },
      { to: "/daily", label: withSubject("日报"), icon: IconDoc, covers: ["/weekly", "/monthly"] },
      { to: "/topics", label: "主题", icon: IconGrid },
      { to: "/starred", label: "收藏", icon: IconBookmark },
    ],
  },
  {
    key: "more",
    title: "更多",
    items: [
      { to: "/agent", label: "Agent 接入", icon: IconPlug },
      { to: "/about", label: "关于", icon: IconHeart },
    ],
  },
];

/** Whether an engine page is a way in from the navigation (site.ts NAV.hidden); a hidden page still opens. */
const inNav = (to: string) => !(NAV.hidden as readonly string[]).includes(to);
export const topicsInNav = inNav("/topics");
export const hotInNav = inNav("/hot");

const UP = {
  "/hot": { name: "热点榜", back: "热点", tab: "hot" },
  "/topics": { name: "主题", back: "全部主题", tab: "me" },
} as const;

/**
 * Where pages under a navigation entry lead back up to: the entry, or 精选 in its place while the site hides
 * it. `name` is for breadcrumbs and desktop back links (热点榜), `back` for the phone bar (热点), `tab` the
 * phone tab it sits under, `crumbs` its breadcrumb after the site's home.
 */
export function navUp(entry: keyof typeof UP): { to: string; name: string; back: string; tab: TabKey; crumbs: Array<{ name: string; path: string }> } {
  if (!inNav(entry)) return { to: "/featured", name: "精选", back: "精选", tab: "featured", crumbs: [] };
  return { to: entry, ...UP[entry], crumbs: [{ name: UP[entry].name, path: entry }] };
}

/**
 * The sidebar: A 股情报 on top, AI 行业观察 in the middle, other modules below it, and 更多 at the bottom;
 * a module naming a section that is already there adds to it.
 */
export function sidebar(): Array<{ key: string; title: string; items: NavItem[] }> {
  const [content, ...rest] = SECTIONS;
  const more = rest.pop()!;
  const engineSections = [content!, ...rest].map((s) => ({ ...s, items: s.items.filter((i) => inNav(i.to)) }));
  const leadingModules: Array<{ key: string; title: string; items: NavItem[] }> = [];
  const trailingModules: Array<{ key: string; title: string; items: NavItem[] }> = [];
  for (const m of webModules()) {
    if (!m.sidebar) continue;
    const sectionKey = m.sidebar.sectionKey ?? m.sidebar.section;
    const existing = [...leadingModules, ...engineSections, ...trailingModules].find(
      (s) => s.key === sectionKey || s.title === m.sidebar!.section,
    );
    if (existing) {
      existing.items.push(...m.sidebar.items);
    } else {
      const target = sectionKey === "stock" ? leadingModules : trailingModules;
      target.push({ key: sectionKey, title: m.sidebar.section, items: [...m.sidebar.items] });
    }
  }
  return [...leadingModules, ...engineSections, ...trailingModules, more];
}

/** A sidebar entry is lit on its pages and the ones it covers (日报 also covers weekly and monthly reports). */
export function sidebarIsActive(item: Pick<NavItem, "to" | "end" | "covers">, pathname: string): boolean {
  if (item.end) return [item.to, ...(item.covers ?? [])].includes(pathname);
  return [item.to, ...(item.covers ?? [])].some((to) => pathname === to || pathname.startsWith(`${to}/`));
}

/**
 * The deepest entry a path belongs to: a page can sit under more than one entry of its section (a module's
 * list and a detail page under it), and only the most specific one is lit.
 */
export function activeSidebarItem(items: readonly NavItem[], pathname: string): NavItem | null {
  let lit: NavItem | null = null;
  for (const item of items) {
    if (sidebarIsActive(item, pathname) && (!lit || item.to.length > lit.to.length)) lit = item;
  }
  return lit;
}

/**
 * The phone tab bar: 全部 lives beside 精选 as a switch, 热点 and 日报 are tabs, and "我的" at /more holds
 * 收藏, 外观, the tools and the site's own pages. Which tab a page sits under is declared by the page
 * itself (components/shell/screens.ts).
 */
export type TabKey =
  | "featured"
  | "hot"
  | "daily"
  | "me"
  // A module's tab.
  | (string & {});

export interface Tab {
  key: TabKey;
  to: string;
  label: string;
  icon: (p: { size?: number }) => ReactNode;
  /** As NavItem.covers. */
  covers?: string[];
  changelog?: boolean;
}

const ENGINE_TABS: Tab[] = [
  { key: "featured", to: "/featured", label: "精选", icon: IconBolt },
  { key: "hot", to: "/hot", label: "热点", icon: IconFlame },
  { key: "daily", to: "/daily", label: "日报", icon: IconDoc, covers: ["/weekly", "/monthly"] },
  { key: "me", to: "/more", label: "我的", icon: IconUser },
];

/** The phone H5 tab bar: strictly A股, 复盘, 新闻联播, AI, 独开. */
export function tabs(): Tab[] {
  const moduleTabs = webModules().flatMap((m) => m.tabs ?? []);
  const stockTab = moduleTabs.find((t) => t.key === "stock");
  const reviewTab = moduleTabs.find((t) => t.key === "stock-review");
  const xwlbTab = moduleTabs.find((t) => t.key === "stock-xwlb");
  const featuredTab: Tab = {
    ...ENGINE_TABS[0]!,
    label: "AI",
    covers: ["/all", "/hot", "/daily", "/weekly", "/monthly", "/topics", "/starred"],
  };
  const indieTab = moduleTabs.find((t) => t.key === "indie");
  return [stockTab, reviewTab, xwlbTab, featuredTab, indieTab].filter((t): t is Tab => Boolean(t));
}

/**
 * The rail that stands in for the sidebar on narrow desktops (unfolded foldables, tablets upright):
 * keeps the full set of sections with 全部 after 精选 and 我的 at the end.
 */
export function rail(): Tab[] {
  const moduleTabs = webModules().flatMap((m) => m.tabs ?? []);
  const stockKeys = new Set(["stock", "stock-review", "stock-xwlb"]);
  const leadingTabs = moduleTabs.filter((t) => stockKeys.has(t.key));
  const trailingTabs = moduleTabs.filter((t) => !stockKeys.has(t.key));
  const all = [...leadingTabs, ...ENGINE_TABS.slice(0, -1).filter((t) => inNav(t.to)), ...trailingTabs, ENGINE_TABS.at(-1)!];
  if (!inNav("/all")) return all;
  const at = all.findIndex((t) => t.key === "featured") + 1;
  return [...all.slice(0, at), { key: "all", to: "/all", label: "全部", icon: IconList }, ...all.slice(at)];
}

/** A rail entry is lit on its pages; 我的 also on the pages that sit under it on phones. */
export function railIsActive(tab: Tab, pathname: string, screenTab: TabKey | undefined): boolean {
  if (tab.key === "me") return pathname === tab.to || screenTab === "me";
  if (tab.to === "/") {
    return pathname === "/" || (tab.covers ?? []).some((to) => pathname === to || pathname.startsWith(`${to}/`));
  }
  return sidebarIsActive({ to: tab.to, covers: tab.covers }, pathname);
}
