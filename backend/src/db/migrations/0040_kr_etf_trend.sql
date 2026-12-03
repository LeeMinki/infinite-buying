CREATE TABLE kr_etf_plans (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  rule TEXT NOT NULL DEFAULT 'coreTrend' CHECK(rule IN ('dualTrend','weeklyMomentum','coreTrend')),
  budget INTEGER NOT NULL CHECK(budget > 0),
  account_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  last_check TEXT,
  evaluated_date TEXT,
  completed_week TEXT,
  note TEXT
);
CREATE TABLE kr_etf_orders (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES kr_etf_plans(user_id) ON DELETE CASCADE,
  trade_date TEXT NOT NULL,
  rule TEXT NOT NULL,
  signal_date TEXT NOT NULL,
  target_weight REAL NOT NULL CHECK(target_weight IN (0,0.5,0.75,1)),
  reference_open REAL NOT NULL CHECK(reference_open > 0),
  side TEXT NOT NULL CHECK(side IN ('BUY','SELL')),
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  status TEXT NOT NULL CHECK(status IN ('REQUESTED','ACCEPTED','UNKNOWN','PARTIALLY_FILLED','FILLED','CANCELED','REJECTED','INACTIVE')),
  broker_no TEXT,
  absence_seen_at TEXT,
  note TEXT,
  filled INTEGER NOT NULL DEFAULT 0,
  average REAL NOT NULL DEFAULT 0,
  UNIQUE(user_id, trade_date)
);

CREATE TABLE kr_etf_daily_reviews (
  user_id INTEGER NOT NULL REFERENCES kr_etf_plans(user_id) ON DELETE CASCADE,
  trade_date TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  note TEXT NOT NULL,
  PRIMARY KEY(user_id, trade_date)
);
