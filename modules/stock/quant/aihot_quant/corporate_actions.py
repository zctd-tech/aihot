"""Record-date entitlements for paper accounts using BaoStock's implemented distributions."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from aihot_quant.config import to_baostock_code
from aihot_quant.db import QuantDatabase

LOGGER = logging.getLogger(__name__)


def _date(value: str | None) -> date | None:
    try:
        return date.fromisoformat(value or "")
    except ValueError:
        return None


def _amount(value: str | None) -> Decimal:
    amount = Decimal(value or "0")
    if not amount.is_finite() or amount < 0:
        raise ValueError("Invalid corporate action amount")
    return amount


def _fetch_distributions(instruments: list[str], today: date) -> dict[str, list[dict[str, str]]]:
    import baostock as bs

    session = bs.login()
    if session.error_code != "0":
        raise RuntimeError(f"BaoStock login: {session.error_code}")
    try:
        results = {}
        years = {today.year, (today - timedelta(days=40)).year}
        for instrument in instruments:
            if not instrument.startswith(("SH", "SZ")):
                results[instrument] = []
                continue
            rows = []
            for year in sorted(years):
                result = bs.query_dividend_data(code=to_baostock_code(instrument), year=str(year), yearType="operate")
                if result.error_code != "0":
                    break
                while result.next():
                    rows.append(dict(zip(result.fields, result.get_row_data(), strict=True)))
                if result.error_code != "0":
                    break
            else:
                results[instrument] = rows
        return results
    finally:
        bs.logout()


def apply_paper_distributions(
    db: QuantDatabase, account_key: str, today: date, distributions: dict[str, list[dict[str, str]]],
) -> set[str]:
    """Credit cash and available shares once, even when a pay date follows a sale."""
    unverified: set[str] = set()
    with db.connect() as conn:
        account = conn.execute(
            "SELECT 1 FROM stock_trading_accounts WHERE account_key = %s FOR UPDATE", (account_key,),
        ).fetchone()
        if account is None:
            return unverified
        for instrument, rows in distributions.items():
            for row in sorted(rows, key=lambda record: record.get("dividOperateDate", "")):
                ex_date = _date(row.get("dividOperateDate"))
                record_date = _date(row.get("dividRegistDate"))
                if ex_date is None or ex_date > today or ex_date < today - timedelta(days=40):
                    continue
                try:
                    cash = _amount(row.get("dividCashPsBeforeTax"))
                    bonus = _amount(row.get("dividStocksPs")) + _amount(row.get("dividReserveToStockPs"))
                except (InvalidOperation, ValueError):
                    unverified.add(instrument)
                    continue
                if cash == 0 and bonus == 0:
                    continue
                cash_date = _date(row.get("dividPayDate"))
                share_date = _date(row.get("dividStockMarketDate"))
                if (record_date is None or record_date >= ex_date or
                    (cash and cash_date is None) or (bonus and share_date is None)):
                    unverified.add(instrument)
                    continue
                conn.execute(
                    """
                    WITH entitlement AS (
                      SELECT COALESCE((
                        SELECT sum(CASE WHEN side = 'BUY' THEN filled_quantity ELSE -filled_quantity END)
                        FROM stock_order_attempts WHERE account_key = %(account)s AND instrument = %(instrument)s
                        AND status = 'FILLED' AND business_date <= %(record_date)s
                      ), 0) + COALESCE((
                        SELECT sum(bonus_quantity) FROM stock_paper_corporate_actions
                        WHERE account_key = %(account)s AND instrument = %(instrument)s
                          AND shares_credited AND share_date <= %(record_date)s
                      ), 0) AS quantity
                    )
                    INSERT INTO stock_paper_corporate_actions
                      (account_key, instrument, ex_date, record_date, cash_date, share_date,
                       entitled_quantity, cash_amount, bonus_quantity)
                    SELECT %(account)s, %(instrument)s, %(ex_date)s, %(record_date)s, %(cash_date)s, %(share_date)s,
                      quantity, round(quantity * %(cash)s, 4), floor(quantity * %(bonus)s)
                    FROM entitlement WHERE quantity > 0
                    ON CONFLICT (account_key, instrument, ex_date) DO NOTHING
                    """,
                    dict(account=account_key, instrument=instrument, ex_date=ex_date, record_date=record_date,
                         cash_date=cash_date, share_date=share_date, cash=cash, bonus=bonus),
                )

        actions = conn.execute(
            """SELECT * FROM stock_paper_corporate_actions WHERE account_key = %s
                 AND ((cash_amount > 0 AND NOT cash_credited) OR (bonus_quantity > 0 AND NOT shares_credited))
               ORDER BY ex_date, instrument""",
            (account_key,),
        ).fetchall()
        for action in actions:
            instrument = action["instrument"]
            key = (account_key, instrument, action["ex_date"])
            cash_due = action["cash_amount"] > 0 and not action["cash_credited"]
            stock_due = action["bonus_quantity"] > 0 and not action["shares_credited"]
            if cash_due and action["cash_date"] <= today:
                conn.execute(
                    "UPDATE stock_trading_accounts SET available_cash = available_cash + %s, updated_at = now() WHERE account_key = %s",
                    (action["cash_amount"], account_key),
                )
                units = action["entitled_quantity"] + (action["bonus_quantity"] if action["shares_credited"] else 0)
                per_share = action["cash_amount"] / units
                entitled_total = units
                conn.execute(
                    """UPDATE stock_trading_positions
                       SET avg_cost = GREATEST(0, avg_cost - (%s * LEAST(quantity, %s) / quantity)), updated_at = now()
                       WHERE account_key = %s AND instrument = %s AND buy_date <= %s AND quantity > 0""",
                    (float(per_share), int(entitled_total), account_key, instrument, action["record_date"]),
                )
                conn.execute(
                    """UPDATE stock_paper_corporate_actions SET cash_credited = true
                       WHERE account_key = %s AND instrument = %s AND ex_date = %s""", key,
                )
                cash_due = False
            if stock_due and action["share_date"] <= today:
                bonus = action["bonus_quantity"]
                conn.execute(
                    """INSERT INTO stock_trading_positions
                         (account_key, instrument, stock_name, quantity, available_quantity, avg_cost, buy_date)
                       VALUES (
                         %s, %s,
                         COALESCE(
                           (SELECT stock_name FROM stock_order_attempts
                            WHERE account_key = %s AND instrument = %s
                              AND stock_name <> '' AND stock_name <> %s
                            ORDER BY created_at DESC LIMIT 1),
                           %s
                         ),
                         %s, %s, 0, %s
                       )
                       ON CONFLICT (account_key, instrument) DO UPDATE SET
                         avg_cost = stock_trading_positions.avg_cost * stock_trading_positions.quantity
                           / (stock_trading_positions.quantity + EXCLUDED.quantity),
                         quantity = stock_trading_positions.quantity + EXCLUDED.quantity,
                         available_quantity = stock_trading_positions.available_quantity + EXCLUDED.available_quantity,
                         updated_at = now()""",
                    (account_key, instrument, account_key, instrument, instrument, instrument, bonus, bonus, action["share_date"]),
                )
                conn.execute(
                    """UPDATE stock_paper_corporate_actions SET shares_credited = true
                       WHERE account_key = %s AND instrument = %s AND ex_date = %s""", key,
                )
                stock_due = False
            if cash_due or stock_due:
                unverified.add(instrument)
    return unverified


def sync_paper_distributions(db: QuantDatabase, account_key: str, today: date) -> set[str]:
    held = [str(position["instrument"]) for position in db.fetch_positions(account_key)]
    held_sh_sz = [instrument for instrument in held if instrument.startswith(("SH", "SZ"))]
    candidates: set[str] = set(held_sh_sz)
    # Include recently sold stocks (45d lookback covers the 40d ex_date window) and any unsettled
    # corporate action so clearing a position between record_date and settlement never drops entitlements.
    lookback = today - timedelta(days=45)
    with db.connect() as conn:
        recent_res = conn.execute(
            """SELECT DISTINCT instrument FROM stock_order_attempts
               WHERE account_key = %s AND status = 'FILLED' AND business_date >= %s""",
            (account_key, lookback),
        )
        if hasattr(recent_res, "fetchall"):
            for row in recent_res.fetchall():
                inst = str(row["instrument"])
                if inst.startswith(("SH", "SZ")):
                    candidates.add(inst)
        unsettled_res = conn.execute(
            """SELECT DISTINCT instrument FROM stock_paper_corporate_actions
               WHERE account_key = %s
                 AND ((cash_amount > 0 AND NOT cash_credited) OR (bonus_quantity > 0 AND NOT shares_credited))""",
            (account_key,),
        )
        if hasattr(unsettled_res, "fetchall"):
            for row in unsettled_res.fetchall():
                inst = str(row["instrument"])
                if inst.startswith(("SH", "SZ")):
                    candidates.add(inst)
    sh_sz_instruments = sorted(candidates)
    distributions: dict[str, list[dict[str, str]]] = {}
    if sh_sz_instruments:
        try:
            result = subprocess.run(
                [sys.executable, "-m", "aihot_quant.corporate_actions", today.isoformat(), *sh_sz_instruments],
                capture_output=True, text=True, check=True, timeout=15,
            )
            distributions = json.loads(result.stdout.strip().splitlines()[-1])
        except (subprocess.SubprocessError, ValueError, IndexError) as error:
            LOGGER.warning("Could not confirm corporate actions: %s", type(error).__name__)
    pending = apply_paper_distributions(db, account_key, today, distributions)
    return pending | (set(held_sh_sz) - distributions.keys())


if __name__ == "__main__":
    as_of = date.fromisoformat(sys.argv[1])
    print(json.dumps(_fetch_distributions(sys.argv[2:], as_of)))
