from __future__ import annotations

import logging
import random
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

import numpy as np
import pandas as pd
import requests
from requests.adapters import HTTPAdapter

from aihot_quant.config import (
    QuantConfig,
    SHANGHAI_TZ,
    limit_rate_for,
    normalize_instrument,
    to_baostock_code,
    to_six_digit,
    to_tencent_code,
)

LOGGER = logging.getLogger(__name__)

# Curated high-liquidity A-share core universe spanning major THS industries & concepts
# (supplemented dynamically with all AIHOT report picks & active market leaders)
CORE_A_SHARE_UNIVERSE: tuple[tuple[str, str, str], ...] = (
    ("SH600519", "贵州茅台", "白酒"),
    ("SH601318", "中国平安", "保险"),
    ("SH600036", "招商银行", "银行"),
    ("SH601899", "紫金矿业", "工业金属"),
    ("SH600900", "长江电力", "电力"),
    ("SH600030", "中信证券", "证券"),
    ("SH600276", "恒瑞医药", "化学制药"),
    ("SH601012", "隆基绿能", "光伏设备"),
    ("SH600309", "万华化学", "化学制品"),
    ("SH600887", "伊利股份", "食品加工制造"),
    ("SH601088", "中国神华", "煤炭开采加工"),
    ("SH601857", "中国石油", "油气开采及服务"),
    ("SH600028", "中国石化", "油气开采及服务"),
    ("SH601166", "兴业银行", "银行"),
    ("SH600000", "浦发银行", "银行"),
    ("SH601398", "工商银行", "银行"),
    ("SH600050", "中国联通", "通信服务"),
    ("SH600941", "中国移动", "通信服务"),
    ("SH601728", "中国电信", "通信服务"),
    ("SH603019", "中科曙光", "计算机设备"),
    ("SH601138", "工业富联", "消费电子"),
    ("SH600588", "用友网络", "软件开发"),
    ("SH600570", "恒生电子", "软件开发"),
    ("SH603501", "韦尔股份", "半导体"),
    ("SH600703", "三安光电", "光学光电子"),
    ("SH600460", "士兰微", "半导体"),
    ("SH603986", "兆易创新", "半导体"),
    ("SH600150", "中国船舶", "军工装备"),
    ("SH600893", "航发动力", "军工装备"),
    ("SH600760", "中航沈飞", "军工装备"),
    ("SH601766", "中国中车", "轨交设备"),
    ("SH600031", "三一重工", "工程机械"),
    ("SH600406", "国电南瑞", "电网设备"),
    ("SH600089", "特变电工", "电网设备"),
    ("SH601985", "中国核电", "电力"),
    ("SH600104", "上汽集团", "汽车整车"),
    ("SH601127", "赛力斯", "汽车整车"),
    ("SH601633", "长城汽车", "汽车整车"),
    ("SH600660", "福耀玻璃", "汽车零部件"),
    ("SH601689", "拓普集团", "汽车零部件"),
    ("SH600690", "海尔智家", "白色家电"),
    ("SH601888", "中国中免", "旅游及酒店"),
    ("SH600009", "上海机场", "机场航运"),
    ("SH601919", "中远海控", "航运港口"),
    ("SH601668", "中国建筑", "建筑装饰"),
    ("SH600585", "海螺水泥", "建筑材料"),
    ("SH600019", "宝钢股份", "钢铁"),
    ("SH601600", "中国铝业", "工业金属"),
    ("SH600547", "山东黄金", "贵金属"),
    ("SH600489", "中金黄金", "贵金属"),
    ("SH600111", "北方稀土", "小金属"),
    ("SH603799", "华友钴业", "能源金属"),
    ("SH603259", "药明康德", "医疗服务"),
    ("SH600436", "片仔癀", "中药"),
    ("SH600085", "同仁堂", "中药"),
    ("SH600809", "山西汾酒", "白酒"),
    ("SH600438", "通威股份", "光伏设备"),
    ("SH601877", "正泰电器", "电网设备"),
    ("SH600176", "中国巨石", "建筑材料"),
    ("SH603288", "海天味业", "调味发酵品"),
    ("SZ000001", "平安银行", "银行"),
    ("SZ000002", "万科A", "房地产开发"),
    ("SZ000063", "中兴通讯", "通信设备"),
    ("SZ000333", "美的集团", "白色家电"),
    ("SZ000651", "格力电器", "白色家电"),
    ("SZ000858", "五粮液", "白酒"),
    ("SZ000568", "泸州老窖", "白酒"),
    ("SZ002594", "比亚迪", "汽车整车"),
    ("SZ002475", "立讯精密", "消费电子"),
    ("SZ002415", "海康威视", "计算机设备"),
    ("SZ002230", "科大讯飞", "软件开发"),
    ("SZ000977", "浪潮信息", "计算机设备"),
    ("SZ002371", "北方华创", "半导体"),
    ("SZ002049", "紫光国微", "半导体"),
    ("SZ000938", "紫光股份", "计算机设备"),
    ("SZ002463", "沪电股份", "元件"),
    ("SZ002384", "东山精密", "元件"),
    ("SZ002241", "歌尔股份", "消费电子"),
    ("SZ000725", "京东方A", "光学光电子"),
    ("SZ000100", "TCL科技", "光学光电子"),
    ("SZ002129", "TCL中环", "光伏设备"),
    ("SZ002459", "晶澳科技", "光伏设备"),
    ("SZ002460", "赣锋锂业", "能源金属"),
    ("SZ002466", "天齐锂业", "能源金属"),
    ("SZ002714", "牧原股份", "养殖业"),
    ("SZ002311", "海大集团", "饲料"),
    ("SZ000538", "云南白药", "中药"),
    ("SZ000661", "长春高新", "生物制品"),
    ("SZ002007", "华兰生物", "生物制品"),
    ("SZ002352", "顺丰控股", "物流"),
    ("SZ000625", "长安汽车", "汽车整车"),
    ("SZ002050", "三花智控", "家电零部件"),
    ("SZ002202", "金风科技", "风电设备"),
    ("SZ002142", "宁波银行", "银行"),
    ("SZ000776", "广发证券", "证券"),
    ("SZ000166", "申万宏源", "证券"),
    ("SZ002736", "国信证券", "证券"),
    ("SZ000792", "盐湖股份", "农化制品"),
    ("SZ002648", "卫星化学", "化学原料"),
    ("SZ000338", "潍柴动力", "汽车零部件"),
    ("SZ000425", "徐工机械", "工程机械"),
    ("SZ002027", "分众传媒", "文化传媒"),
    ("SZ002555", "三七互娱", "游戏"),
    ("SZ002602", "世纪华通", "游戏"),
    ("SZ000807", "云铝股份", "工业金属"),
    ("SZ002493", "荣盛石化", "炼化及贸易"),
    ("SZ002709", "天赐材料", "电池"),
    ("SZ002074", "国轩高科", "电池"),
    ("SZ002812", "恩捷股份", "电池"),
    ("SZ002916", "深南电路", "元件"),
    ("SZ000988", "华工科技", "通信设备"),
    ("SZ002281", "光迅科技", "通信设备"),
    ("SZ002405", "四维图新", "软件开发"),
    ("SZ002156", "通富微电", "半导体"),
    ("SZ002185", "华天科技", "半导体"),
    ("SZ000021", "深科技", "消费电子"),
    ("SZ002236", "大华股份", "计算机设备"),
    ("SZ000066", "中国长城", "计算机设备"),
    ("SZ002195", "岩山科技", "软件开发"),
    ("SZ000831", "中国稀土", "小金属"),
)

HTTP_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
}



def _write_parquet_atomically(frame: pd.DataFrame, target: Path) -> None:
    with NamedTemporaryFile(dir=target.parent, prefix=f".{target.name}.", delete=False) as handle:
        temporary = Path(handle.name)
    try:
        frame.to_parquet(temporary, index=False)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


@dataclass(frozen=True)
class FiveLevelQuote:
    instrument: str
    name: str
    price: float
    last_close: float
    open_price: float
    high: float
    low: float
    volume_hands: float
    amount_wan: float
    turnover_pct: float
    pe_ttm: float
    pb: float
    mcap_yi: float
    limit_up: float
    limit_down: float
    bids: tuple[float, float, float, float, float]
    bid_vols: tuple[int, int, int, int, int]
    asks: tuple[float, float, float, float, float]
    ask_vols: tuple[int, int, int, int, int]
    is_stale: bool
    is_st: bool
    quote_time: str = ""


def detect_stale_quote(
    price: float,
    last_close: float,
    amount_wan: float,
    quote_time: str,
    *,
    now_dt: datetime | None = None,
) -> bool:
    """Detect stale/suspended Tencent quotes with quote-date check and opening zero-turnover grace."""
    now_sh = now_dt.astimezone(SHANGHAI_TZ) if now_dt is not None else datetime.now(SHANGHAI_TZ)
    today_str = now_sh.strftime("%Y%m%d")
    now_hhmm = now_sh.hour * 100 + now_sh.minute
    raw_ts = "".join(ch for ch in (quote_time or "") if ch.isdigit())
    quote_date = raw_ts[:8] if len(raw_ts) >= 8 else ""
    quote_hhmm = int(raw_ts[8:12]) if len(raw_ts) >= 12 else -1

    in_trading_session = (
        now_sh.weekday() < 5
        and ((930 <= now_hhmm <= 1130) or (1300 <= now_hhmm <= 1500))
    )
    if in_trading_session and quote_date and quote_date < today_str:
        return True

    if amount_wan == 0 and price == last_close and price > 0:
        # Avoid flagging live stocks briefly showing zero turnover during the first 2 minutes after open.
        if (
            quote_date == today_str
            and 925 <= now_hhmm < 932
            and quote_hhmm >= 925
        ):
            return False
        return True
    return False


def fetch_tencent_five_level_quotes(instruments: list[str]) -> dict[str, FiveLevelQuote]:
    """Fetch real-time 5-level orderbook quotes from Tencent (zero IP ban, millisecond latency)."""
    normalized = list(dict.fromkeys(normalize_instrument(c) for c in instruments))
    if not normalized:
        return {}
    result: dict[str, FiveLevelQuote] = {}
    session = requests.Session()
    session.headers.update(HTTP_HEADERS)

    for idx in range(0, len(normalized), 50):
        batch = normalized[idx : idx + 50]
        query = ",".join(to_tencent_code(c) for c in batch)
        try:
            resp = session.get(f"https://qt.gtimg.cn/q={query}", timeout=8)
            resp.raise_for_status()
            text = resp.content.decode("gbk", errors="ignore")
        except Exception as err:
            LOGGER.warning("Tencent 5-level quote batch failed: %s", err)
            continue

        for line in text.strip().split(";"):
            line = line.strip()
            if "=" not in line or '"' not in line:
                continue
            lhs = line.split("=", 1)[0]
            key = lhs.split("_")[-1].strip().upper()
            vals = line.split('"', 2)[1].split("~")
            if len(vals) < 49 or len(key) < 8:
                continue

            def fnum(i: int) -> float:
                try:
                    return float(vals[i]) if vals[i] else 0.0
                except (ValueError, IndexError):
                    return 0.0

            def inum(i: int) -> int:
                try:
                    return int(float(vals[i])) if vals[i] else 0
                except (ValueError, IndexError):
                    return 0

            name = vals[1].strip()
            price = fnum(3)
            last_close = fnum(4)
            amount_wan = fnum(37)
            bids = (fnum(9), fnum(11), fnum(13), fnum(15), fnum(17))
            bid_vols = (inum(10), inum(12), inum(14), inum(16), inum(18))
            asks = (fnum(19), fnum(21), fnum(23), fnum(25), fnum(27))
            ask_vols = (inum(20), inum(22), inum(24), inum(26), inum(28))
            quote_time = vals[30].strip() if len(vals) > 30 else ""
            is_stale = detect_stale_quote(price, last_close, amount_wan, quote_time)
            is_st = "ST" in name.upper() or "退" in name
            result[key] = FiveLevelQuote(
                instrument=key,
                name=name,
                price=price,
                last_close=last_close,
                open_price=fnum(5),
                high=fnum(33),
                low=fnum(34),
                volume_hands=fnum(6),
                amount_wan=amount_wan,
                turnover_pct=fnum(38),
                pe_ttm=fnum(39),
                pb=fnum(46),
                mcap_yi=fnum(45),
                limit_up=fnum(47),
                limit_down=fnum(48),
                bids=bids,
                bid_vols=bid_vols,
                asks=asks,
                ask_vols=ask_vols,
                is_stale=is_stale,
                is_st=is_st,
                quote_time=quote_time,
            )
    return result


def fetch_tencent_daily_bars(
    instrument: str,
    count: int = 360,
    session: requests.Session | None = None,
) -> pd.DataFrame:
    """Fetch forward-adjusted (qfq) daily OHLCV bars from Tencent web API."""
    tc = to_tencent_code(instrument)
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tc},day,,,{count},qfq"
    client = session or requests
    last_err: Exception | None = None
    payload: dict[str, Any] = {}
    for attempt in range(3):
        try:
            resp = client.get(url, headers=HTTP_HEADERS, timeout=10)
            if resp.status_code in {429, 500, 501, 502, 503, 504} and attempt < 2:
                time.sleep(0.6 * (2 ** attempt) + random.uniform(0.0, 0.35))
                continue
            resp.raise_for_status()
            payload = resp.json()
            last_err = None
            break
        except requests.RequestException as err:
            last_err = err
            if attempt < 2:
                time.sleep(0.6 * (2 ** attempt) + random.uniform(0.0, 0.35))
                continue
            raise
    if last_err is not None:
        raise last_err
    node = payload.get("data", {}).get(tc, {})
    rows = node.get("qfqday") or node.get("day") or []
    if not rows:
        return pd.DataFrame()
    records = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 6:
            continue
        try:
            open_p = float(row[1])
            close_p = float(row[2])
            high_p = float(row[3])
            low_p = float(row[4])
            vol = float(row[5])  # hands (100 shares)
            amt = float(row[8]) * 10_000.0 if len(row) > 8 and row[8] not in (None, "") else (open_p + high_p + low_p + close_p) / 4.0 * vol * 100.0
            records.append(
                {
                    "trade_date": str(row[0])[:10],
                    "instrument": normalize_instrument(instrument),
                    "open": open_p,
                    "close": close_p,
                    "high": high_p,
                    "low": low_p,
                    "volume": vol * 100.0,  # shares
                    "amount": amt,
                }
            )
        except (ValueError, TypeError):
            continue
    df = pd.DataFrame.from_records(records)
    if df.empty:
        return df
    df["trade_date"] = pd.to_datetime(df["trade_date"])
    df = df.drop_duplicates(subset=["trade_date"]).sort_values("trade_date").reset_index(drop=True)
    return df


def fetch_tencent_minute5_summary(instrument: str) -> dict[str, float] | None:
    """Fetch recent 5-minute intraday path summary (buy/sell window VWAP & late momentum)."""
    tc = to_tencent_code(instrument)
    url = f"https://ifzq.gtimg.cn/appstock/app/kline/mkline?param={tc},m5,,96"
    try:
        resp = requests.get(url, headers=HTTP_HEADERS, timeout=8)
        resp.raise_for_status()
        payload = resp.json()
        rows = payload.get("data", {}).get(tc, {}).get("m5") or []
        if not rows:
            return None
        latest_day = str(rows[-1][0])[:8]
        day_rows = [r for r in rows if str(r[0]).startswith(latest_day)]
        if len(day_rows) < 6:
            return None
        closes = np.array([float(r[2]) for r in day_rows], dtype=float)
        vols = np.array([float(r[5]) for r in day_rows], dtype=float)
        am_mask = np.array([str(r[0])[8:12] <= "1130" for r in day_rows])
        pm_mask = np.array([str(r[0])[8:12] >= "1400" for r in day_rows])
        total_vol = max(vols.sum(), 1.0)
        am_vol = vols[am_mask].sum()
        pm_vol = vols[pm_mask].sum()
        am_vwap = float((closes[am_mask] * vols[am_mask]).sum() / am_vol) if am_vol > 0 else float(closes[0])
        pm_vwap = float((closes[pm_mask] * vols[pm_mask]).sum() / pm_vol) if pm_vol > 0 else float(closes[-1])
        return {
            "trade_date": f"{latest_day[:4]}-{latest_day[4:6]}-{latest_day[6:8]}",
            "am_vwap": am_vwap,
            "pm_vwap": pm_vwap,
            "intraday_pm_strength": float(pm_vwap / max(am_vwap, 1e-6) - 1.0),
            "late_vol_ratio": float(pm_vol / total_vol),
            "intraday_range": float((closes.max() - closes.min()) / max(closes[0], 1e-6)),
        }
    except Exception:
        return None


def _triangular_weights(grid: np.ndarray, low: float, high: float, avg: float) -> np.ndarray:
    """Triangular chip distribution weights over [low, high] peaking at avg (a-stock-data §4.6)."""
    w = np.zeros_like(grid, dtype=np.float64)
    if not np.isfinite([low, high, avg]).all() or high < low:
        return w
    if high - low < 1e-9:
        w[int(np.argmin(np.abs(grid - low)))] = 1.0
        return w
    avg = min(max(avg, low), high)
    left = (grid >= low) & (grid <= avg)
    right = (grid > avg) & (grid <= high)
    if avg - low > 1e-9:
        w[left] = (grid[left] - low) / (avg - low)
    else:
        w[left] = 1.0
    if high - avg > 1e-9:
        w[right] = (high - grid[right]) / (high - avg)
    else:
        w[right] = 1.0
    total = float(w.sum())
    if total > 0:
        return w / total
    w[int(np.argmin(np.abs(grid - avg)))] = 1.0
    return w


def attach_cyq_features(df: pd.DataFrame, grid_size: int = 120, decay: float = 1.0) -> pd.DataFrame:
    """
    Causal point-in-time rolling chip distribution CYQ (a-stock-data §4.6):
    - Time-ascending recursion seeded with day-0 full float (no zero-start bias);
    - Skips suspended days (tradestatus == 0) from turnover decay;
    - Produces daily cyq_profit_ratio, cyq_avg_cost, cyq_cost_gap, cyq_concentration_90, cyq_peak_price.
    """
    if df.empty:
        return df
    out = df.sort_values("trade_date").copy()
    n = len(out)
    profit_ratios = np.full(n, 0.5, dtype=np.float64)
    avg_costs = out["close"].astype(float).to_numpy().copy()
    cost_gaps = np.zeros(n, dtype=np.float64)
    conc_90 = np.full(n, 0.15, dtype=np.float64)
    peak_prices = avg_costs.copy()

    highs = pd.to_numeric(out["high"], errors="coerce").to_numpy(dtype=np.float64)
    lows = pd.to_numeric(out["low"], errors="coerce").to_numpy(dtype=np.float64)
    closes = pd.to_numeric(out["close"], errors="coerce").to_numpy(dtype=np.float64)
    turns = (
        pd.to_numeric(out["turnover_rate"], errors="coerce").fillna(1.5).to_numpy(dtype=np.float64)
        if "turnover_rate" in out.columns
        else np.full(n, 1.5, dtype=np.float64)
    )
    trade_status = (
        pd.to_numeric(out["tradestatus"], errors="coerce").fillna(1).to_numpy(dtype=np.int64)
        if "tradestatus" in out.columns
        else np.ones(n, dtype=np.int64)
    )

    valid_mask = np.isfinite(highs) & np.isfinite(lows) & np.isfinite(closes) & (highs > 0) & (lows > 0)
    if valid_mask.any():
        lo = float(np.nanmin(lows[valid_mask]))
        hi = float(np.nanmax(highs[valid_mask]))
        pad = (hi - lo) * 0.02 or max(lo * 0.02, 0.01)
        grid = np.linspace(lo - pad, hi + pad, grid_size, dtype=np.float64)

        chips: np.ndarray | None = None
        for i in range(n):
            if not valid_mask[i]:
                if i > 0:
                    profit_ratios[i] = profit_ratios[i - 1]
                    avg_costs[i] = avg_costs[i - 1]
                    cost_gaps[i] = cost_gaps[i - 1]
                    conc_90[i] = conc_90[i - 1]
                    peak_prices[i] = peak_prices[i - 1]
                continue
            c_i = float(closes[i])
            if trade_status[i] != 0:
                avg_i = (float(highs[i]) + float(lows[i]) + c_i) / 3.0
                w = _triangular_weights(grid, float(lows[i]), float(highs[i]), avg_i)
                if float(w.sum()) > 0:
                    if chips is None:
                        chips = w.copy()
                    else:
                        t = min(max(float(turns[i]) / 100.0 * decay, 0.0), 1.0)
                        chips = chips * (1.0 - t) + w * t
            if chips is None:
                continue
            tot = float(chips.sum())
            if tot <= 0:
                continue
            norm_chips = chips / tot
            cum = np.cumsum(norm_chips)
            p_ratio = float(norm_chips[grid <= c_i].sum())
            avg_c = float(np.dot(grid, norm_chips))
            p05 = float(np.interp(0.05, cum, grid))
            p95 = float(np.interp(0.95, cum, grid))
            profit_ratios[i] = p_ratio
            avg_costs[i] = avg_c
            cost_gaps[i] = (c_i / max(avg_c, 1e-6)) - 1.0
            conc_90[i] = (p95 - p05) / max(p95 + p05, 1e-6)
            peak_prices[i] = float(grid[int(np.argmax(norm_chips))])

    out["cyq_profit_ratio"] = profit_ratios
    out["cyq_avg_cost"] = avg_costs
    out["cyq_cost_gap"] = cost_gaps
    out["cyq_concentration_90"] = conc_90
    out["cyq_peak_price"] = peak_prices
    return out


def fetch_baostock_universe_history(
    instruments: list[str],
    start_date: str,
    end_date: str,
    per_instrument_start: dict[str, str] | None = None,
    known_basic: dict[str, dict[str, Any]] | None = None,
    max_seconds: float = 180.0,
    socket_timeout: float = 12.0,
) -> tuple[dict[str, pd.DataFrame], dict[str, dict[str, Any]]]:
    """
    Fetch historical daily valuation (peTTM/pbMRQ/psTTM/turn/tradestatus/isST, a-stock-data §6.5)
    and stock basic listing/delisting metadata (ipoDate/outDate/status, §6.6) via a single baostock session.
    Strictly skips BJ instruments before querying (baostock rejects 4/8/92 prefixes).
    """
    try:
        import baostock as bs
        import baostock.common.context as bs_context
    except ImportError:
        LOGGER.warning("baostock not installed; skipping historical valuation enrichment")
        return {}, {}

    eligible = [inst for inst in instruments if inst.startswith(("SH", "SZ"))]
    if not eligible:
        return {}, {}

    val_map: dict[str, pd.DataFrame] = {}
    basic_map: dict[str, dict[str, Any]] = {}
    known_basic_set = set(known_basic.keys()) if known_basic else set()

    prev_timeout = socket.getdefaulttimeout()
    socket.setdefaulttimeout(socket_timeout)
    try:
        lg = bs.login()
        if lg.error_code != "0":
            LOGGER.warning("baostock login failed: %s %s", lg.error_code, lg.error_msg)
            return {}, {}
        sock = getattr(bs_context, "default_socket", None)
        if sock is not None:
            try:
                sock.settimeout(socket_timeout)
            except OSError:
                pass

        fields = "date,peTTM,pbMRQ,psTTM,pcfNcfTTM,turn,tradestatus,isST,preclose,open,high,low,close"
        started = time.monotonic()
        consecutive_errors = 0
        try:
            for idx, inst in enumerate(eligible):
                if idx > 0 and max_seconds > 0 and (time.monotonic() - started) >= max_seconds:
                    LOGGER.warning(
                        "baostock time budget reached (%.1fs); fetched %d/%d instruments",
                        max_seconds,
                        len(val_map),
                        len(eligible),
                    )
                    break
                bs_code = to_baostock_code(inst)
                q_start = (per_instrument_start or {}).get(inst, start_date)
                try:
                    rs = bs.query_history_k_data_plus(
                        bs_code,
                        fields,
                        start_date=q_start,
                        end_date=end_date,
                        frequency="d",
                        adjustflag="3",
                    )
                    if rs.error_code == "0":
                        consecutive_errors = 0
                        rows = []
                        while rs.next():
                            rows.append(rs.get_row_data())
                        if rows:
                            vdf = pd.DataFrame(rows, columns=rs.fields)
                            vdf["trade_date"] = pd.to_datetime(vdf["date"])
                            for col in ("peTTM", "pbMRQ", "psTTM", "pcfNcfTTM", "turn"):
                                vdf[col] = pd.to_numeric(vdf[col], errors="coerce")
                            raw_prices = ["preclose", "open", "high", "low", "close"]
                            vdf = vdf.rename(columns={column: f"raw_{column}" for column in raw_prices})
                            for column in raw_prices:
                                vdf[f"raw_{column}"] = pd.to_numeric(vdf[f"raw_{column}"], errors="coerce")
                            vdf["tradestatus"] = pd.to_numeric(vdf["tradestatus"], errors="coerce").fillna(1).astype(int)
                            vdf["isST"] = vdf["isST"].astype(str).str.strip() == "1"
                            val_map[inst] = vdf[
                                ["trade_date", "peTTM", "pbMRQ", "psTTM", "turn", "tradestatus", "isST"] + [f"raw_{column}" for column in raw_prices]
                            ].drop_duplicates(subset=["trade_date"])
                    else:
                        consecutive_errors += 1

                    if inst not in known_basic_set:
                        rs_basic = bs.query_stock_basic(code=bs_code)
                        if rs_basic.error_code == "0" and rs_basic.next():
                            rec = dict(zip(rs_basic.fields, rs_basic.get_row_data()))
                            out_date = str(rec.get("outDate") or "").strip()
                            status = str(rec.get("status") or "1").strip()
                            basic_map[inst] = {
                                "ipo_date": str(rec.get("ipoDate") or "").strip(),
                                "out_date": out_date,
                                "is_delisted": status == "0" or bool(out_date),
                            }
                except Exception as err:
                    consecutive_errors += 1
                    LOGGER.debug("baostock fetch failed for %s: %s", inst, err)
                if consecutive_errors >= 5:
                    LOGGER.warning("baostock aborted after %d consecutive errors", consecutive_errors)
                    break
        finally:
            try:
                bs.logout()
            except Exception:
                pass
    finally:
        socket.setdefaulttimeout(prev_timeout)

    return val_map, basic_map


def enrich_derived_daily(
    df: pd.DataFrame,
    quote: FiveLevelQuote | None = None,
    val_hist: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """Compute derived daily fields (preclose, vwap, pct_chg, limit flags, point-in-time valuation & CYQ)."""
    if df.empty:
        return df
    out = df.sort_values("trade_date").copy()
    inst = str(out["instrument"].iloc[0])
    rate = limit_rate_for(inst)
    out["preclose"] = out["close"].shift(1)
    out["pct_chg"] = (out["close"] / out["preclose"] - 1.0).fillna(0.0)
    out["vwap"] = np.where(out["volume"] > 0, out["amount"] / out["volume"], out["close"])
    out["vwap"] = out["vwap"].where(
        (out["vwap"] >= out["low"] * 0.95) & (out["vwap"] <= out["high"] * 1.05),
        (out["open"] + out["high"] + out["low"] + out["close"]) / 4.0,
    )
    # Default fallback from Tencent snapshot
    fallback_turn = float(quote.turnover_pct) if quote else 1.5
    fallback_pe = float(quote.pe_ttm) if quote else 0.0
    fallback_pb = float(quote.pb) if quote else 0.0
    fallback_st = bool(quote.is_st) if quote else False

    out["turnover_rate"] = fallback_turn
    out["pe_ttm"] = fallback_pe
    out["pb_mrq"] = fallback_pb
    out["ps_ttm"] = 0.0
    out["tradestatus"] = 1
    out["is_st"] = (out["trade_date"] == out["trade_date"].max()) & fallback_st

    # Point-in-time historical valuation merge (eliminates look-ahead bias!)
    if val_hist is not None and not val_hist.empty:
        vh = val_hist.copy()
        vh["trade_date"] = pd.to_datetime(vh["trade_date"])
        out = out.merge(vh, on="trade_date", how="left", suffixes=("", "_bs"))
        if "turn" in out.columns:
            out["turnover_rate"] = out["turn"].ffill().fillna(fallback_turn).astype(float)
        if "peTTM" in out.columns:
            out["pe_ttm"] = out["peTTM"].ffill().fillna(fallback_pe).astype(float)
        if "pbMRQ" in out.columns:
            out["pb_mrq"] = out["pbMRQ"].ffill().fillna(fallback_pb).astype(float)
        if "psTTM" in out.columns:
            out["ps_ttm"] = out["psTTM"].ffill().fillna(0.0).astype(float)
        if "tradestatus_bs" in out.columns:
            out["tradestatus"] = out["tradestatus_bs"].fillna(1).astype(int)
        if "isST" in out.columns:
            out["is_st"] = out["isST"].map({0: False, 1: True, "0": False, "1": True}).where(out["isST"].notna(), out["is_st"]).fillna(False).astype(bool)
        drop_cols = [c for c in ("turn", "peTTM", "pbMRQ", "psTTM", "tradestatus_bs", "isST") if c in out.columns]
        if drop_cols:
            out = out.drop(columns=drop_cols)

    # Both main boards moved risk-warning shares from 5% to 10% on 2026-07-06.
    limit_rate = np.where(
        (rate == 0.10) & (out["trade_date"] < pd.Timestamp("2026-07-06")) & out["is_st"], 0.05, rate,
    )
    ref = out.get("raw_preclose", out["preclose"]).combine_first(out["preclose"]).fillna(out["open"])
    high = out.get("raw_high", out["high"]).combine_first(out["high"])
    low = out.get("raw_low", out["low"]).combine_first(out["low"])
    close = out.get("raw_close", out["close"]).combine_first(out["close"])
    limit_up = np.floor(ref * (1.0 + limit_rate) * 100.0 + 0.5) / 100.0
    limit_down = np.floor(ref * (1.0 - limit_rate) * 100.0 + 0.5) / 100.0
    tradeable = out["tradestatus"].ne(0) & out["volume"].gt(0)
    out["is_limit_up_locked"] = tradeable & (low >= limit_up - 0.005) & (close >= limit_up - 0.005)
    out["is_limit_down_locked"] = tradeable & (high <= limit_down + 0.005) & (close <= limit_down + 0.005)
    out["hit_limit_down"] = tradeable & (close <= limit_down + 0.005)
    out["recent_limit_downs_10d"] = out["hit_limit_down"].astype(int).rolling(10, min_periods=1).sum()

    pe_arr = pd.to_numeric(out["pe_ttm"], errors="coerce").fillna(0.0).to_numpy(dtype=np.float64)
    pb_arr = pd.to_numeric(out["pb_mrq"], errors="coerce").fillna(0.0).to_numpy(dtype=np.float64)
    ps_arr = pd.to_numeric(out["ps_ttm"], errors="coerce").fillna(0.0).to_numpy(dtype=np.float64)
    out["signed_log_pe"] = np.sign(pe_arr) * np.log1p(np.abs(pe_arr))
    out["signed_log_pb"] = np.sign(pb_arr) * np.log1p(np.abs(pb_arr))
    out["signed_log_ps"] = np.sign(ps_arr) * np.log1p(np.abs(ps_arr))
    out["log_mcap"] = float(np.log1p(max(quote.mcap_yi, 0.0))) if quote else 0.0

    # Attach causal CYQ chip distribution features
    out = attach_cyq_features(out)
    return out


class ParquetMarketLake:
    """Three-layer market lake (raw -> derived -> universe metadata) with quality auditing."""

    def __init__(self, cfg: QuantConfig) -> None:
        self._cfg = cfg
        self._cfg.raw_dir.mkdir(parents=True, exist_ok=True)
        self._cfg.derived_dir.mkdir(parents=True, exist_ok=True)

    @property
    def universe_path(self) -> Path:
        return self._cfg.derived_dir / "universe.parquet"

    @property
    def derived_daily_path(self) -> Path:
        return self._cfg.derived_dir / "daily_bars.parquet"

    @property
    def minute5_summary_path(self) -> Path:
        return self._cfg.derived_dir / "minute5_summary.parquet"

    @property
    def baostock_val_path(self) -> Path:
        return self._cfg.derived_dir / "baostock_valuation.parquet"

    @property
    def stock_basic_path(self) -> Path:
        return self._cfg.derived_dir / "stock_basic.parquet"

    def _load_or_fetch_baostock(
        self,
        instruments: list[str],
        start_date: str,
        end_date: str,
    ) -> tuple[dict[str, pd.DataFrame], dict[str, dict[str, Any]]]:
        """Cache daily baostock valuation & listing/delisting basic info in Parquet with incremental updates."""
        today_str = datetime.now(SHANGHAI_TZ).date().isoformat()
        val_map: dict[str, pd.DataFrame] = {}
        basic_map: dict[str, dict[str, Any]] = {}
        eligible = [i for i in instruments if i.startswith(("SH", "SZ"))]
        mtime_day: str | None = None

        if self.baostock_val_path.is_file():
            try:
                mtime_day = datetime.fromtimestamp(self.baostock_val_path.stat().st_mtime, tz=SHANGHAI_TZ).date().isoformat()
                cached_val = pd.read_parquet(self.baostock_val_path)
                if "raw_preclose" in cached_val.columns and not cached_val.empty:
                    cached_val["trade_date"] = pd.to_datetime(cached_val["trade_date"])
                    for inst, sub in cached_val.groupby("instrument", sort=False):
                        val_map[str(inst)] = sub.drop(columns=["instrument"]).reset_index(drop=True)
            except Exception as err:
                LOGGER.warning("Failed reading baostock valuation cache, refreshing: %s", err)
                val_map.clear()

        if self.stock_basic_path.is_file():
            try:
                cached_basic = pd.read_parquet(self.stock_basic_path)
                for rec in cached_basic.to_dict("records"):
                    basic_map[str(rec["instrument"])] = {
                        "ipo_date": str(rec.get("ipo_date") or ""),
                        "out_date": str(rec.get("out_date") or ""),
                        "is_delisted": bool(rec.get("is_delisted", False)),
                    }
            except Exception as err:
                LOGGER.warning("Failed reading baostock stock_basic cache: %s", err)
                basic_map.clear()

        end_ts = pd.Timestamp(end_date)
        up_to_date = {
            inst
            for inst in eligible
            if inst in val_map and not val_map[inst].empty and pd.Timestamp(val_map[inst]["trade_date"].max()) >= end_ts
        }
        if eligible and len(up_to_date) >= max(1, int(len(eligible) * 0.85)):
            return val_map, basic_map

        stale = [inst for inst in eligible if inst not in up_to_date]
        # Fetch missing or oldest-dated instruments first so partial budget runs rotate across the universe.
        stale.sort(
            key=lambda inst: (
                0 if inst not in val_map or val_map[inst].empty else 1,
                pd.Timestamp(val_map[inst]["trade_date"].max()) if inst in val_map and not val_map[inst].empty else pd.Timestamp.min,
                inst,
            )
        )
        per_instrument_start: dict[str, str] = {}
        start_ts = pd.Timestamp(start_date)
        for inst in stale:
            if inst in val_map and not val_map[inst].empty:
                cached_max = pd.Timestamp(val_map[inst]["trade_date"].max())
                inc_start = max(start_ts, cached_max - timedelta(days=5))
                per_instrument_start[inst] = inc_start.date().isoformat()

        new_val_map, new_basic_map = fetch_baostock_universe_history(
            stale,
            start_date,
            end_date,
            per_instrument_start=per_instrument_start,
            known_basic=basic_map,
        )
        for inst, new_df in new_val_map.items():
            if inst in val_map and not val_map[inst].empty:
                merged = pd.concat([val_map[inst], new_df], ignore_index=True)
                merged["trade_date"] = pd.to_datetime(merged["trade_date"])
                merged = merged.drop_duplicates(subset=["trade_date"], keep="last").sort_values("trade_date").reset_index(drop=True)
                val_map[inst] = merged
            else:
                val_map[inst] = new_df
        basic_map.update(new_basic_map)

        if val_map:
            all_val = pd.concat(
                [df.assign(instrument=inst) for inst, df in val_map.items()],
                ignore_index=True,
            )
            _write_parquet_atomically(all_val, self.baostock_val_path)
        if basic_map:
            basic_df = pd.DataFrame.from_records(
                [{"instrument": inst, **info} for inst, info in basic_map.items()]
            )
            _write_parquet_atomically(basic_df, self.stock_basic_path)
        return val_map, basic_map

    def collect_universe(
        self,
        extra_codes: list[tuple[str, str, str]] | None = None,
        lookback_bars: int = 320,
        max_workers: int = 6,
        use_baostock: bool = True,
        include_minute5: bool = False,
    ) -> dict[str, Any]:
        """Collect multi-source daily K-lines, live 5-level snapshots, and baostock point-in-time valuation/CYQ into Parquet."""
        meta_map: dict[str, dict[str, str]] = {}
        for code, name, sector in CORE_A_SHARE_UNIVERSE:
            inst = normalize_instrument(code)
            meta_map[inst] = {"instrument": inst, "name": name, "sector": sector}
        for code, name, sector in extra_codes or []:
            try:
                inst = normalize_instrument(code)
                if inst not in meta_map:
                    meta_map[inst] = {"instrument": inst, "name": name, "sector": sector}
            except ValueError:
                continue

        instruments = sorted(meta_map.keys())
        quotes = fetch_tencent_five_level_quotes(instruments)

        raw_bars: dict[str, pd.DataFrame] = {}
        failed: list[str] = []
        minute5_rows: list[dict[str, Any]] = []
        today_str = datetime.now(SHANGHAI_TZ).date().isoformat()
        thread_local = threading.local()
        sessions: list[requests.Session] = []
        sessions_lock = threading.Lock()

        def _get_session() -> requests.Session:
            sess = getattr(thread_local, "session", None)
            if sess is None:
                sess = requests.Session()
                sess.headers.update(HTTP_HEADERS)
                adapter = HTTPAdapter(pool_connections=4, pool_maxsize=4)
                sess.mount("https://", adapter)
                sess.mount("http://", adapter)
                thread_local.session = sess
                with sessions_lock:
                    sessions.append(sess)
            return sess

        def _fetch_one(inst: str) -> tuple[str, pd.DataFrame, dict[str, float] | None]:
            bars = fetch_tencent_daily_bars(inst, count=lookback_bars, session=_get_session())
            m5 = fetch_tencent_minute5_summary(inst) if include_minute5 else None
            return inst, bars, m5

        try:
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = {pool.submit(_fetch_one, inst): inst for inst in instruments}
                for fut in as_completed(futures):
                    inst = futures[fut]
                    raw_path = self._cfg.raw_dir / f"{inst}.parquet"
                    try:
                        _, raw_df, m5 = fut.result()
                        if raw_df.empty or len(raw_df) < 30:
                            failed.append(inst)
                            continue
                        _write_parquet_atomically(raw_df, raw_path)
                        raw_bars[inst] = raw_df
                        q = quotes.get(inst)
                        if q and q.name:
                            meta_map[inst]["name"] = q.name
                        if m5:
                            m5["instrument"] = inst
                            minute5_rows.append(m5)
                    except Exception as err:
                        reused = False
                        if raw_path.is_file():
                            try:
                                mtime_day = datetime.fromtimestamp(raw_path.stat().st_mtime, tz=SHANGHAI_TZ).date().isoformat()
                                if mtime_day == today_str:
                                    cached_df = pd.read_parquet(raw_path)
                                    if not cached_df.empty and len(cached_df) >= 30:
                                        cached_df["trade_date"] = pd.to_datetime(cached_df["trade_date"])
                                        raw_bars[inst] = cached_df
                                        q = quotes.get(inst)
                                        if q and q.name:
                                            meta_map[inst]["name"] = q.name
                                        reused = True
                            except Exception:
                                pass
                        if not reused:
                            LOGGER.warning("Failed collecting %s: %s", inst, err)
                            failed.append(inst)
        finally:
            for sess in sessions:
                try:
                    sess.close()
                except Exception:
                    pass

        if not raw_bars:
            raise RuntimeError("No market bars collected; check network connectivity")

        # Point-in-time historical valuation + listing/delisting status from baostock (§6.5 & §6.6)
        bs_val_map: dict[str, pd.DataFrame] = {}
        bs_basic_map: dict[str, dict[str, Any]] = {}
        if use_baostock:
            min_dt = min(pd.Timestamp(df["trade_date"].min()) for df in raw_bars.values()).date().isoformat()
            max_dt = max(pd.Timestamp(df["trade_date"].max()) for df in raw_bars.values()).date().isoformat()
            try:
                bs_val_map, bs_basic_map = self._load_or_fetch_baostock(list(raw_bars.keys()), min_dt, max_dt)
            except Exception as err:
                LOGGER.warning("Baostock historical valuation step skipped due to error: %s", err)

        frames: list[pd.DataFrame] = []
        latest_cyq_map: dict[str, dict[str, float]] = {}
        for inst, raw_df in raw_bars.items():
            q = quotes.get(inst)
            derived = enrich_derived_daily(raw_df, q, val_hist=bs_val_map.get(inst))
            frames.append(derived)
            if not derived.empty:
                last_r = derived.iloc[-1]
                latest_cyq_map[inst] = {
                    "cyq_profit_ratio": float(last_r.get("cyq_profit_ratio", 0.5)),
                    "cyq_avg_cost": float(last_r.get("cyq_avg_cost", last_r["close"])),
                    "cyq_concentration_90": float(last_r.get("cyq_concentration_90", 0.15)),
                    "cyq_peak_price": float(last_r.get("cyq_peak_price", last_r["close"])),
                }

        expected = len(instruments)
        usable = len(frames)
        coverage = usable / max(expected, 1)
        quality = {
            "expectedCodes": expected,
            "usableCodes": usable,
            "failedCodes": len(failed),
            "coverageRate": round(coverage, 4),
            "baostockCovered": len(bs_val_map),
            "valid": coverage >= self._cfg.data_quality_min_ratio,
        }

        all_daily = pd.concat(frames, ignore_index=True)
        all_daily = all_daily.sort_values(["trade_date", "instrument"]).reset_index(drop=True)
        _write_parquet_atomically(all_daily, self.derived_daily_path)

        uni_rows = []
        for inst, info in meta_map.items():
            q = quotes.get(inst)
            basic = bs_basic_map.get(inst, {})
            cyq = latest_cyq_map.get(inst, {})
            is_delisted = bool(basic.get("is_delisted", False))
            uni_rows.append(
                {
                    "instrument": inst,
                    "code": to_six_digit(inst),
                    "name": info["name"],
                    "sector": info["sector"],
                    "last_price": q.price if q else 0.0,
                    "mcap_yi": q.mcap_yi if q else 0.0,
                    "is_st": q.is_st if q else False,
                    "is_stale": bool((q.is_stale if q else False) or is_delisted),
                    "is_delisted": is_delisted,
                    "ipo_date": str(basic.get("ipo_date") or ""),
                    "out_date": str(basic.get("out_date") or ""),
                    "cyq_profit_ratio": float(cyq.get("cyq_profit_ratio", 0.5)),
                    "cyq_avg_cost": float(cyq.get("cyq_avg_cost", q.price if q else 0.0)),
                    "cyq_concentration_90": float(cyq.get("cyq_concentration_90", 0.15)),
                    "cyq_peak_price": float(cyq.get("cyq_peak_price", q.price if q else 0.0)),
                }
            )
        uni_df = pd.DataFrame.from_records(uni_rows)
        _write_parquet_atomically(uni_df, self.universe_path)

        if minute5_rows:
            _write_parquet_atomically(pd.DataFrame.from_records(minute5_rows), self.minute5_summary_path)

        latest_date = pd.Timestamp(all_daily["trade_date"].max()).date().isoformat()
        first_date = pd.Timestamp(all_daily["trade_date"].min()).date().isoformat()
        return {
            "status": "SUCCESS" if quality["valid"] else "WAITING_DATA",
            "firstDate": first_date,
            "latestDate": latest_date,
            "rows": int(len(all_daily)),
            "minute5Rows": len(minute5_rows),
            "baostockCovered": len(bs_val_map),
            "dataQuality": quality,
        }

    def read_derived_daily(self) -> pd.DataFrame:
        if not self.derived_daily_path.is_file():
            raise FileNotFoundError(f"Derived daily parquet missing: {self.derived_daily_path}")
        df = pd.read_parquet(self.derived_daily_path)
        df["trade_date"] = pd.to_datetime(df["trade_date"])
        return df

    def read_universe(self) -> pd.DataFrame:
        if not self.universe_path.is_file():
            return pd.DataFrame(columns=["instrument", "code", "name", "sector", "last_price", "mcap_yi", "is_st", "is_stale"])
        return pd.read_parquet(self.universe_path)

    def read_minute5_summary(self) -> pd.DataFrame:
        if not self.minute5_summary_path.is_file():
            return pd.DataFrame()
        return pd.read_parquet(self.minute5_summary_path)


def fetch_cninfo_announcements(codes: list[str], limit: int = 40) -> list[dict[str, Any]]:
    """Fetch recent CNINFO (巨潮资讯) key announcements for point-in-time event ingestion."""
    url = "http://www.cninfo.com.cn/new/hisAnnouncement/query"
    now = datetime.now(SHANGHAI_TZ)
    try:
        resp = requests.post(
            url,
            data={
                "pageNum": 1,
                "pageSize": min(limit, 50),
                "column": "szse",
                "tabName": "fulltext",
                "plate": "",
                "stock": "",
                "searchkey": "",
                "secid": "",
                "category": "category_yjygjxz_szsh;category_rcjy_szsh;category_gqbd_szsh;",
                "trade": "",
                "seDate": "",
                "sortName": "",
                "sortType": "",
                "isHLtitle": "false",
            },
            headers={**HTTP_HEADERS, "Referer": "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search"},
            timeout=8,
        )
        if not resp.ok:
            return []
        items = resp.json().get("announcements") or []
    except Exception:
        return []

    code_set = {to_six_digit(c) for c in codes}
    out: list[dict[str, Any]] = []
    for item in items:
        sec_code = str(item.get("secCode") or "").strip()
        if not sec_code or len(sec_code) != 6:
            continue
        if code_set and sec_code not in code_set and len(out) >= 25:
            continue
        ts_ms = int(item.get("announcementTime") or 0)
        pub_dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=SHANGHAI_TZ) if ts_ms > 0 else now
        title = str(item.get("announcementTitle") or "").strip()
        sec_name = str(item.get("secName") or "").strip()
        inst = normalize_instrument(sec_code)
        out.append(
            {
                "event_key": f"cninfo:{item.get('announcementId') or f'{sec_code}:{ts_ms}'}",
                "source_type": "cninfo_announcement",
                "source_id": str(item.get("announcementId") or ts_ms),
                "published_at": pub_dt,
                "observed_at": now,
                "title": f"{sec_name}({sec_code}): {title}",
                "content": f"{sec_name}({sec_code}) 公告：{title}",
                "instruments": [inst],
                "sector_slugs": [],
                "is_backfill": False,
                "meta": {"secName": sec_name, "adjunctUrl": item.get("adjunctUrl", "")},
            }
        )
    return out
