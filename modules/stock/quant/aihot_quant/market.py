from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

from aihot_quant.config import (
    QuantConfig,
    SHANGHAI_TZ,
    limit_rate_for,
    normalize_instrument,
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
            is_stale = amount_wan == 0 and price == last_close and price > 0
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
            )
    return result


def fetch_tencent_daily_bars(instrument: str, count: int = 360) -> pd.DataFrame:
    """Fetch forward-adjusted (qfq) daily OHLCV bars from Tencent web API."""
    tc = to_tencent_code(instrument)
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tc},day,,,{count},qfq"
    resp = requests.get(url, headers=HTTP_HEADERS, timeout=10)
    resp.raise_for_status()
    payload = resp.json()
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


def enrich_derived_daily(df: pd.DataFrame, quote: FiveLevelQuote | None = None) -> pd.DataFrame:
    """Compute derived daily fields (preclose, vwap, pct_chg, limit flags, valuation logs)."""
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
    limit_up_px = np.floor(out["preclose"].fillna(out["open"]) * (1.0 + rate) * 100.0 + 0.5) / 100.0
    limit_down_px = np.floor(out["preclose"].fillna(out["open"]) * (1.0 - rate) * 100.0 + 0.5) / 100.0
    out["is_limit_up_locked"] = (out["low"] >= limit_up_px - 0.01) & (out["close"] >= limit_up_px - 0.01)
    out["is_limit_down_locked"] = (out["high"] <= limit_down_px + 0.01) & (out["close"] <= limit_down_px + 0.01)
    out["hit_limit_down"] = out["close"] <= limit_down_px + 0.01
    out["recent_limit_downs_10d"] = out["hit_limit_down"].astype(int).rolling(10, min_periods=1).sum()
    out["turnover_rate"] = float(quote.turnover_pct) if quote else 0.0
    out["signed_log_pe"] = float(np.sign(quote.pe_ttm) * np.log1p(abs(quote.pe_ttm))) if quote else 0.0
    out["signed_log_pb"] = float(np.sign(quote.pb) * np.log1p(abs(quote.pb))) if quote else 0.0
    out["log_mcap"] = float(np.log1p(max(quote.mcap_yi, 0.0))) if quote else 0.0
    out["is_st"] = bool(quote.is_st) if quote else False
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

    def collect_universe(
        self,
        extra_codes: list[tuple[str, str, str]] | None = None,
        lookback_bars: int = 320,
        max_workers: int = 12,
    ) -> dict[str, Any]:
        """Collect multi-source daily K-lines, live 5-level snapshots, and 5m summaries into Parquet."""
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

        frames: list[pd.DataFrame] = []
        failed: list[str] = []
        minute5_rows: list[dict[str, Any]] = []

        def _fetch_one(inst: str) -> tuple[str, pd.DataFrame, dict[str, float] | None]:
            bars = fetch_tencent_daily_bars(inst, count=lookback_bars)
            m5 = fetch_tencent_minute5_summary(inst)
            return inst, bars, m5

        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_fetch_one, inst): inst for inst in instruments}
            for fut in as_completed(futures):
                inst = futures[fut]
                try:
                    _, raw_df, m5 = fut.result()
                    if raw_df.empty or len(raw_df) < 30:
                        failed.append(inst)
                        continue
                    raw_path = self._cfg.raw_dir / f"{inst}.parquet"
                    raw_df.to_parquet(raw_path, index=False)
                    q = quotes.get(inst)
                    if q and q.name:
                        meta_map[inst]["name"] = q.name
                    derived = enrich_derived_daily(raw_df, q)
                    frames.append(derived)
                    if m5:
                        m5["instrument"] = inst
                        minute5_rows.append(m5)
                except Exception as err:
                    LOGGER.warning("Failed collecting %s: %s", inst, err)
                    failed.append(inst)

        expected = len(instruments)
        usable = len(frames)
        coverage = usable / max(expected, 1)
        quality = {
            "expectedCodes": expected,
            "usableCodes": usable,
            "failedCodes": len(failed),
            "coverageRate": round(coverage, 4),
            "valid": coverage >= self._cfg.data_quality_min_ratio,
        }
        if not frames:
            raise RuntimeError("No market bars collected; check network connectivity")

        all_daily = pd.concat(frames, ignore_index=True)
        all_daily = all_daily.sort_values(["trade_date", "instrument"]).reset_index(drop=True)
        tmp_daily = self.derived_daily_path.with_suffix(".parquet.tmp")
        all_daily.to_parquet(tmp_daily, index=False)
        tmp_daily.replace(self.derived_daily_path)

        uni_rows = []
        for inst, info in meta_map.items():
            q = quotes.get(inst)
            uni_rows.append(
                {
                    "instrument": inst,
                    "code": to_six_digit(inst),
                    "name": info["name"],
                    "sector": info["sector"],
                    "last_price": q.price if q else 0.0,
                    "mcap_yi": q.mcap_yi if q else 0.0,
                    "is_st": q.is_st if q else False,
                    "is_stale": q.is_stale if q else False,
                }
            )
        uni_df = pd.DataFrame.from_records(uni_rows)
        uni_df.to_parquet(self.universe_path, index=False)

        if minute5_rows:
            pd.DataFrame.from_records(minute5_rows).to_parquet(self.minute5_summary_path, index=False)

        latest_date = pd.Timestamp(all_daily["trade_date"].max()).date().isoformat()
        first_date = pd.Timestamp(all_daily["trade_date"].min()).date().isoformat()
        return {
            "status": "SUCCESS" if quality["valid"] else "WAITING_DATA",
            "firstDate": first_date,
            "latestDate": latest_date,
            "rows": int(len(all_daily)),
            "minute5Rows": len(minute5_rows),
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
