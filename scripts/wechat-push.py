#!/usr/bin/env python3
"""Fetch latest AIHOT daily report + hot topics (or 24h selected picks) and push to WeChat Bridge."""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DEFAULT_PUBLIC_URL = "https://aihot.yofoon.com"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "0.0.0.0", "::1"}


def is_local_url(url: str) -> bool:
    if not url:
        return True
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except ValueError:
        return True
    return not host or host in LOCAL_HOSTS or host.endswith(".localhost")


def read_env_file(path: Path) -> dict[str, str]:
    data: dict[str, str] = {}
    if not path.is_file():
        return data
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        data[k] = v
    return data


def resolve_public_url(explicit: str = "", aihot_url: str = "") -> str:
    pa_env = read_env_file(Path.home() / "Documents/code/personal-agent/.env")
    aihot_env = read_env_file(Path(__file__).resolve().parent.parent / ".env")
    candidates = [
        explicit,
        os.environ.get("AIHOT_PUBLIC_URL", ""),
        pa_env.get("AIHOT_PUBLIC_URL", ""),
        aihot_env.get("SITE_URL", ""),
        aihot_url,
        DEFAULT_PUBLIC_URL,
    ]
    for raw in candidates:
        cand = (raw or "").strip().rstrip("/")
        if cand and not is_local_url(cand):
            return cand
    return DEFAULT_PUBLIC_URL


def load_wechat_config() -> tuple[str, str, str]:
    pa_env = read_env_file(Path.home() / "Documents/code/personal-agent/.env")
    env_bridge_dir = os.environ.get("WECHAT_BRIDGE_DIR")
    if env_bridge_dir:
        bridge_dir = Path(env_bridge_dir)
    else:
        preferred = Path.home() / "Documents/code/WeChat-Bridge"
        bridge_dir = preferred if (preferred / ".env").is_file() else (Path.home() / ".local/share/wechat-bridge")
    bridge_env = read_env_file(bridge_dir / ".env")

    url = (
        os.environ.get("WECHAT_BRIDGE_URL")
        or pa_env.get("WECHAT_BRIDGE_URL")
        or f"http://127.0.0.1:{bridge_env.get('PORT', '5200')}"
    ).rstrip("/")
    token = (
        os.environ.get("WECHAT_BRIDGE_TOKEN")
        or pa_env.get("WECHAT_BRIDGE_TOKEN")
        or bridge_env.get("API_TOKEN")
        or ""
    )
    default_to = os.environ.get("WECHAT_DEFAULT_TO") or pa_env.get("WECHAT_DEFAULT_TO") or ""
    return url, token, default_to


def fetch_json(url: str, timeout: float = 10.0) -> dict | None:
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "aihot-wechat-push/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise


def clip(text: str | None, limit: int = 120) -> str:
    if not text:
        return ""
    s = " ".join(text.split())
    return s if len(s) <= limit else s[: limit - 1] + "…"


def build_digest(aihot_url: str, public_url: str = "", max_hot: int = 10, max_picks: int = 8) -> str | None:
    base = aihot_url.rstrip("/")
    public_base = resolve_public_url(public_url, aihot_url)
    daily = fetch_json(f"{base}/api/v1/dailies/latest")
    hot = fetch_json(f"{base}/api/v1/hot-topics") or {"items": []}
    selected = fetch_json(f"{base}/api/v1/items?mode=selected&window=24h&limit={max_picks}") or {"items": []}

    report = (daily or {}).get("report")
    hot_items = (hot.get("items") or [])[:max_hot]
    pick_items = (selected.get("items") or [])[:max_picks]

    if not report and not hot_items and not pick_items:
        return None

    lines: list[str] = []
    if report:
        date_str = report.get("date", "")
        lines.append(f"## AIHOT 每日汇总（{date_str}）")
        lead = report.get("lead")
        if lead and lead.get("title"):
            lines.append("")
            lines.append(f"**今日头条**：{lead['title']}")
            if lead.get("leadParagraph"):
                lines.append(clip(lead["leadParagraph"], 180))

        highlights = report.get("highlights") or []
        if highlights:
            lines.append("")
            lines.append("### 今日看点")
            for idx, item in enumerate(highlights[:5], 1):
                src = (item.get("source") or {}).get("name") or ""
                suffix = f"（{src}）" if src else ""
                lines.append(f"{idx}. **{item.get('title', '').strip()}**{suffix}")
                summary = clip(item.get("summary"), 110)
                if summary:
                    lines.append(f"   {summary}")
        else:
            sec_items = [
                it
                for sec in (report.get("sections") or [])
                for it in (sec.get("items") or [])
            ]
            if sec_items:
                lines.append("")
                lines.append("### 日报要闻")
                for idx, item in enumerate(sec_items[:6], 1):
                    src = (item.get("source") or {}).get("name") or ""
                    suffix = f"（{src}）" if src else ""
                    lines.append(f"{idx}. **{item.get('title', '').strip()}**{suffix}")
    else:
        lines.append("## AIHOT 热点与精选汇总")

    if hot_items:
        lines.append("")
        lines.append(f"### 当前热点 Top {len(hot_items)}")
        for item in hot_items:
            rank = item.get("rank", "")
            title = (item.get("title") or "").strip()
            src_cnt = item.get("sourceCount")
            meta = f"（{src_cnt} 个信源）" if src_cnt else ""
            lines.append(f"{rank}. {title}{meta}")

    if not report and pick_items:
        lines.append("")
        lines.append(f"### 近 24 小时精选（{len(pick_items)} 条）")
        for idx, item in enumerate(pick_items, 1):
            src = (item.get("source") or {}).get("name") or ""
            suffix = f"（{src}）" if src else ""
            lines.append(f"{idx}. **{item.get('title', '').strip()}**{suffix}")
            summary = clip(item.get("summary"), 100)
            if summary:
                lines.append(f"   {summary}")

    lines.append("")
    lines.append(f"完整站点：{public_base}")
    return "\n".join(lines).strip()


def send_wechat(message: str, to_user: str = "") -> dict:
    bridge_url, token, default_to = load_wechat_config()
    target = to_user or default_to
    payload: dict[str, object] = {"text": message, "markdown": True}
    if target:
        payload["to"] = target
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{bridge_url}/api/send", data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Push AIHOT daily report & hot topics to WeChat Bridge.")
    parser.add_argument("--aihot-url", default=os.environ.get("AIHOT_URL", "http://127.0.0.1:3000"))
    parser.add_argument(
        "--public-url",
        default=os.environ.get("AIHOT_PUBLIC_URL", ""),
        help="Public site URL shown in WeChat message (defaults to SITE_URL / https://aihot.yofoon.com)",
    )
    parser.add_argument("--to", default="", help="Override WeChat recipient user_id")
    parser.add_argument("--dry-run", action="store_true", help="Print formatted message without sending")
    args = parser.parse_args()

    digest = build_digest(args.aihot_url, public_url=args.public_url)
    if not digest:
        print("AIHOT 暂无可推送的日报、热点或 24h 精选内容。", file=sys.stderr)
        return 2

    if args.dry_run:
        print(digest)
        return 0

    result = send_wechat(digest, to_user=args.to)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
