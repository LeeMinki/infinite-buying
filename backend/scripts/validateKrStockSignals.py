"""Replay two close-confirmed Korean stock signals against subsequent opening and closing auctions.

Requires duckdb (tested with 1.4.4), FinanceData/marcap yearly parquet files and
KIS 0001 index bars. Only the liquidity screen and selector can see signal-day data.
"""

import argparse
import json
import math
from collections import defaultdict
from dataclasses import dataclass, field
from typing import NamedTuple
from datetime import date
from pathlib import Path

import duckdb


# Past members enter and leave on their actual listing dates. The common-stock code
# convention also excludes preferred shares. No contemporary membership list is used.
CANDIDATES = """
WITH history AS (
  SELECT *, lag(Close) OVER w AS prev_close, lag(session,20) OVER w AS first_session,
    lag(Close,5) OVER w AS close5, lag(Close,20) OVER w AS close20,
    max(Close) OVER (PARTITION BY Code ORDER BY session ROWS BETWEEN 20 PRECEDING AND 1 PRECEDING) AS high20,
    avg(Amount) OVER w20 AS turnover,
    min(CASE WHEN Volume>0 AND Open>0 AND Close>0 THEN 1 ELSE 0 END) OVER w20 AS tradable
  FROM bars
  WINDOW w AS (PARTITION BY Code ORDER BY session),
         w20 AS (PARTITION BY Code ORDER BY session ROWS BETWEEN 19 PRECEDING AND CURRENT ROW)
), adjusted AS (
  SELECT *, max(CASE WHEN prev_close IS NULL OR abs((Close-Changes)/prev_close-1)>0.01
                     THEN 1 ELSE 0 END) OVER
       (PARTITION BY Code ORDER BY session ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS action
  FROM history
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY session ORDER BY turnover DESC,Code) AS liquid_rank
  FROM adjusted WHERE session-first_session=20 AND tradable=1 AND action=0 AND close20>0 AND close5>0
)
SELECT day,Code,Close,Close/close5-1,Close/close20-1,Close>high20,liquid_rank
FROM ranked WHERE liquid_rank<=30 ORDER BY day, liquid_rank
"""
RULES = ("pullback5", "breakout20", "liquidityControl")
BUDGET = 100_000
TAX_BY_YEAR = {2024: 0.0018, 2025: 0.0015, 2026: 0.0020}  # KOSPI total sell-side assumption


class Candidate(NamedTuple):
    code: str
    close: float
    return5: float
    return20: float
    new_high: bool
    liquidity_rank: int


class Quote(NamedTuple):
    open: float
    close: float
    reference: float
    volume: float


def load_market(index_rows, parquet, end):
    db = duckdb.connect()
    db.execute("SET threads=2")
    db.execute("CREATE TABLE calendar(day DATE PRIMARY KEY,session INTEGER)")
    index = {
        date.fromisoformat(r["date"]): r["close"]
        for r in index_rows
        if date.fromisoformat(r["date"]) <= end
    }
    days = sorted(index)
    db.executemany("INSERT INTO calendar VALUES (?,?)", [(d, i) for i, d in enumerate(days)])
    db.execute(
        """CREATE TEMP TABLE bars AS
      SELECT c.day,c.session,p.Code,p.Open,p.Close,p.Changes,p.Volume,p.Amount
      FROM read_parquet(?) p JOIN calendar c ON c.day=p.Date::DATE
      WHERE Market='KOSPI' AND regexp_full_match(Code,'[0-9A-Z]{5}0')
        AND NOT regexp_matches(Name,'스팩|리츠|인프라펀드|인프라투융자')""",
        [parquet],
    )
    dates = [row[0] for row in db.execute("SELECT DISTINCT day FROM bars ORDER BY day").fetchall()]
    if not dates or dates != days[: len(dates)]:
        raise ValueError("KRX 종목 일자와 KIS 개장일이 일치하지 않습니다.")
    if db.execute("SELECT count(*)-count(DISTINCT (Code,day)) FROM bars").fetchone()[0]:
        raise ValueError("종목별 중복 거래일")
    candidates = defaultdict(list)
    db.execute("CREATE TEMP TABLE candidates AS " + CANDIDATES)
    for day, *row in db.execute("SELECT * FROM candidates ORDER BY day,liquid_rank").fetchall():
        candidates[day].append(Candidate(*row))
    # Keep the outcome lookup independent of rankings, including suspended names.
    db.execute("CREATE TEMP TABLE selected AS SELECT DISTINCT Code FROM candidates")
    quotes = {
        (d, code): Quote(op, cl, cl - chg, volume)
        for d, code, op, cl, chg, volume in db.execute(
            "SELECT day,Code,Open,Close,Changes,Volume FROM bars SEMI JOIN selected USING (Code)"
        ).fetchall()
    }
    db.close()
    trend = {
        day: i >= 19 and index[day] > sum(index[d] for d in days[i - 19 : i + 1]) / 20
        for i, day in enumerate(days)
    }
    return dates, candidates, quotes, trend


def pick(candidates, rule, cash, fee):
    affordable = [stock for stock in candidates if stock.close * 1.30 * (1 + fee) <= cash]
    if rule == "pullback5":
        return min(
            (stock for stock in affordable if stock.return5 < 0),
            key=lambda stock: (stock.return5, stock.code),
            default=None,
        )
    if rule in ("breakout20", "strength20"):
        return min(
            (
                stock
                for stock in affordable
                if (stock.new_high if rule == "breakout20" else stock.return20 > 0)
            ),
            key=lambda stock: (-stock.return20, stock.code),
            default=None,
        )
    if rule == "liquidityControl":
        return next(iter(affordable), None)
    raise ValueError(rule)


@dataclass
class Position:
    code: str
    quantity: int
    cost: float
    mark: float
    entry_day: date


@dataclass
class Account:
    cash: float = BUDGET
    position: Position | None = None
    peak: float = BUDGET
    equity: float = BUDGET
    max_drawdown: float = 0
    idle: int = 0
    max_idle: int = 0
    round_trips: int = 0
    wins: int = 0
    unfilled: int = 0
    monthly_pnl: dict = field(default_factory=dict)

    def buy(self, stock, quote, auction, day, fee):
        quantity = math.floor(self.cash / (stock.close * 1.30 * (1 + fee)))
        price = getattr(quote, auction) if quote else 0
        if (
            not quote
            or quote.volume <= 0
            or quote.reference <= 0
            or not 0 < price < 1.295 * quote.reference
            or abs(quote.reference / stock.close - 1) > 0.01
            or quantity * price * (1 + fee) > self.cash
        ):
            self.unfilled += 1
            return False
        cost = quantity * price * (1 + fee)
        self.cash -= cost
        self.position = Position(stock.code, quantity, cost, price, day)
        return True

    def sell(self, quote, auction, fee, tax):
        price = getattr(quote, auction)
        if quote.volume <= 0 or not price > 0.705 * quote.reference > 0:
            return False
        proceeds = self.position.quantity * price * (1 - fee - tax)
        self.cash += proceeds
        self.wins += int(proceeds > self.position.cost)
        self.round_trips += 1
        self.position = None
        return True

    def close_day(self, day, traded, quote, fee, tax):
        value = self.cash
        if self.position:
            if not quote or quote.close <= 0:
                raise ValueError(f"{day} {self.position.code} 종가 또는 상장폐지 정산 확인 필요")
            self.position.mark = quote.close
            value += self.position.quantity * quote.close * (1 - fee - tax)
        self.peak = max(self.peak, value)
        self.max_drawdown = max(self.max_drawdown, 1 - value / self.peak)
        self.idle = 0 if traded else self.idle + 1
        self.max_idle = max(self.max_idle, self.idle)
        month = day.strftime("%Y-%m")
        self.monthly_pnl[month] = self.monthly_pnl.get(month, 0) + value - self.equity
        self.equity = value

    def summary(self):
        return {
            "return_pct": round(100 * (self.equity / BUDGET - 1), 2),
            "mdd_pct": round(100 * self.max_drawdown, 2),
            "round_trips": self.round_trips,
            "wins": self.wins,
            "longest_idle": self.max_idle,
            "unfilled": self.unfilled,
            "open_at_end": self.position is not None,
            "monthly_pnl_krw": {k: round(v) for k, v in self.monthly_pnl.items()},
        }


def replay(market, rule, start, end, fee, mode):
    days, candidates, quotes, trend = market
    account = Account()
    last_session = max(d for d in days if d <= end)
    for i, day in enumerate(days):
        if not start <= day <= end:
            continue
        if i == 0:
            raise ValueError("신호에 필요한 전 거래일 누락")
        previous = days[i - 1]
        week = day.isocalendar()[:2]
        tax = TAX_BY_YEAR[day.year]
        traded = False
        carried = account.position
        quote = None
        if carried:
            quote = quotes.get((day, carried.code))
            if not quote or quote.reference <= 0 or abs(quote.reference / carried.mark - 1) > 0.01:
                raise ValueError(f"{day} {carried.code} 권리변동·상장 상태 확인 필요")
            if mode != "weekly" or carried.entry_day.isocalendar()[:2] != week:
                traded = account.sell(quote, "open", fee, tax)

        if mode == "weekly":
            enter = previous.isocalendar()[:2] != week and not carried
        else:
            # Opening-auction sales may fund a closing-auction buy, never a simultaneous buy.
            enter = trend[previous] and (day < last_session if mode == "overnight" else not carried)
        if enter and not account.position:
            stock = pick(candidates[previous], rule, account.cash, fee)
            if stock:
                quote = quotes.get((day, stock.code))
                auction = "close" if mode == "overnight" else "open"
                traded = account.buy(stock, quote, auction, day, fee) or traded

        last_of_week = i + 1 < len(days) and days[i + 1].isocalendar()[:2] != week
        exit_close = (mode == "intraday" and not carried) or (mode == "weekly" and last_of_week)
        if account.position and exit_close:
            traded = account.sell(quote, "close", fee, tax) or traded
        account.close_day(day, traded, quote, fee, tax)
    return account.summary()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parquet", required=True, help="local marcap-*.parquet glob")
    parser.add_argument("--index", required=True, help="JSON containing KIS 0001 dated closes")
    parser.add_argument("--to", type=date.fromisoformat, default=date(2026, 12, 2))
    args = parser.parse_args()
    market = load_market(json.loads(Path(args.index).read_text())["0001"], args.parquet, args.to)
    end = market[0][-1]
    if end.year != 2026 or market[0][0] > date(2023, 11, 30):
        raise ValueError("2024~2026 검증 구간과 2023년 준비 자료를 확인하세요.")
    periods = {
        "2024": (date(2024, 1, 1), date(2024, 12, 31)),
        "2025": (date(2025, 1, 1), date(2025, 12, 31)),
        "2026": (date(2026, 1, 1), end),
        "post_peak": (date(2026, 6, 23), end),
        "recent": (date(2026, 11, 3), end),
    }
    experiments = [(mode, rule) for mode in ("intraday", "overnight") for rule in RULES] + [
        ("weekly", "strength20")
    ]
    results = {}
    for label, (start, finish) in periods.items():
        if start <= end:
            results[label] = {
                f"{mode}_{rule}": {
                    str(fee): replay(market, rule, start, finish, fee, mode) for fee in (0.001, 0.0025)
                }
                for mode, rule in experiments
            }
    qualified = [
        key
        for key in results["2024"]
        if "Control" not in key
        and all(results[y][key]["0.0025"]["return_pct"] > 0 for y in ("2024", "2025"))
    ]
    print(
        json.dumps(
            {"market_through": str(end), "qualified_on_2024_2025": qualified, "results": results},
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
