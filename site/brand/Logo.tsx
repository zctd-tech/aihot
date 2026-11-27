// 站点的字标和叠澜标记：页面用 Wordmark 画站名（size 是高度，单位像素），RingMark 是小标记，转起来就是加载动画。
import { SITE } from "../site.ts";

/** 观澜 · 叠澜聚势几何徽标：双层叠浪呼应市场与 AI 浪潮，顶部弧线与信标圆点取观澜视野之意。 */
function TidalMark({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="82 88 348 336" fill="none" className={className} aria-hidden="true">
      <path d="M96 364C144 364 176 312 224 312C272 312 296 356 344 356C378 356 400 338 418 318C406 362 374 396 326 396C276 396 254 356 212 356C174 356 144 388 96 388Z" fill="currentColor" fillOpacity="0.52" />
      <path d="M96 296C148 296 178 214 238 214C286 214 312 268 356 268C384 268 406 244 418 206C414 276 376 316 324 316C272 316 250 264 214 264C178 264 152 326 96 326Z" fill="currentColor" />
      <path d="M124 196C166 144 218 118 276 118C312 118 344 128 370 148" stroke="currentColor" strokeOpacity="0.65" strokeWidth="22" strokeLinecap="round" />
      <circle cx="390" cy="144" r="25" fill="currentColor" />
    </svg>
  );
}

export function Wordmark({ size = 24, className = "", title = SITE.name }: { size?: number; className?: string; title?: string }) {
  const iconSize = Math.round(size * 1.1);
  return (
    <span className={`inline-flex items-center gap-[0.34em] font-black leading-none tracking-[0.04em] ${className}`} style={{ fontSize: Math.round(size * 0.9) }} aria-label={title} role="img">
      <span className="inline-flex shrink-0 text-accent" style={{ width: iconSize, height: iconSize }}>
        <TidalMark className="size-full" />
      </span>
      <span aria-hidden="true">{SITE.name}</span>
    </span>
  );
}

/** Brand mark (static) & loader (spinning ring + beacon). */
export function RingMark({ className = "", spinning = false }: { className?: string; spinning?: boolean }) {
  if (!spinning) return <TidalMark className={className} />;
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <g style={{ transformOrigin: "12px 12px", animation: "spin-slow 1.1s linear infinite" }}>
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeDasharray="40 16" />
        <circle cx="18.4" cy="5.6" r="1.8" fill="currentColor" />
      </g>
      <path d="M7.5 13C9.2 13 10.2 10.6 12 10.6C13.8 10.6 14.8 13 16.5 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
