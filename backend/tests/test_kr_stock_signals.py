import sys
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from validateKrStockSignals import Candidate, Quote, replay


class StockAuctionTest(unittest.TestCase):
    def setUp(self):
        self.days = [date(2026, 1, d) for d in (5, 6, 7, 8, 9, 12)]
        self.opportunity = Candidate("000010", 10000, -0.1, 0.2, True, 1)
        self.candidates = {day: [] for day in self.days}
        self.candidates[self.days[0]] = [self.opportunity]
        self.quotes = {}
        self.trend = {day: True for day in self.days}

    def run_rule(self, mode, start, end):
        return replay(
            (self.days, self.candidates, self.quotes, self.trend), "pullback5", start, end, 0, mode
        )

    def test_next_open_and_sizing_only_use_prior_close(self):
        first = self.days[1]
        self.quotes[first, "000010"] = Quote(9000, 11000, 10000, 1000)
        result = self.run_rule("intraday", first, first)
        # 7 shares reserved, despite the affordable-looking 9,000 won opening price.
        self.assertEqual(result["return_pct"], round(100 * 7 * (11000 * 0.998 - 9000) / 100000, 2))
        self.candidates[first] = [Candidate("000020", 500, -0.9, 0.1, False, 1)]
        self.assertEqual(self.run_rule("intraday", first, first), result)

    def test_overnight_buy_at_close_and_sell_at_later_open(self):
        first, next_day = self.days[1:3]
        self.quotes[first, "000010"] = Quote(10000, 9500, 10000, 1)
        self.quotes[next_day, "000010"] = Quote(10300, 15000, 9500, 1)
        result = self.run_rule("overnight", first, next_day)
        self.assertEqual(result["round_trips"], 1)
        self.assertEqual(result["return_pct"], round(100 * 7 * (10300 * 0.998 - 9500) / 100000, 2))

    def test_lower_limit_exit_waits_upper_limit_buy_stays_unfilled(self):
        first, next_day = self.days[1:3]
        self.quotes[first, "000010"] = Quote(10000, 7000, 10000, 10)
        self.quotes[next_day, "000010"] = Quote(7100, 7200, 7000, 10)
        result = self.run_rule("intraday", first, next_day)
        self.assertEqual(result["return_pct"], round(100 * 7 * (7100 * 0.998 - 10000) / 100000, 2))
        self.quotes[first, "000010"] = Quote(13000, 12500, 10000, 10)
        result = self.run_rule("intraday", first, next_day)
        self.assertEqual((result["return_pct"], result["unfilled"]), (0, 1))

    def test_unresolved_delisting_does_not_disappear_from_equity(self):
        first, next_day = self.days[1:3]
        self.quotes[first, "000010"] = Quote(10000, 7000, 10000, 10)
        with self.assertRaisesRegex(ValueError, "상장 상태"):
            self.run_rule("intraday", first, next_day)


if __name__ == "__main__":
    unittest.main()
