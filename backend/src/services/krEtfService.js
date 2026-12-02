import { createHash } from 'node:crypto';
import { getDb } from '../db/connection.js';
import { KisMarketDataProvider } from '../market-data/KisMarketDataProvider.js';
import { env } from '../config/env.js';
import { getSettings } from '../repositories/autoTradingRepository.js';
import { getDailyPrices } from './marketDataService.js';
import { KisTradingService, findOrderHistoryMatch } from './kisTradingService.js';
import { ETF_SYMBOLS, loadEtfPrices, loadEtfDistributions, shiftDays } from './krEtfPrices.js';
import {
  compareKrEtfs,
  dualTrendWeight,
  coreTrendWeight,
  weeklyWeight,
  weekStart,
  targetShareCount,
  ONE_WAY_COST
} from './krEtfComparison.js';

const SYMBOL = ETF_SYMBOLS[0];
const unresolved = "status IN ('REQUESTED','UNKNOWN','ACCEPTED','PARTIALLY_FILLED')";
const koreanDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const signalCache = new Map();

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}
function validDate(s) {
  return (
    typeof s === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}
function readBudget(value) {
  const budget = Number(value);
  if (!Number.isSafeInteger(budget) || budget < 1) throw badRequest('양의 정수 원화 예산을 입력하세요.');
  return budget;
}
export async function compareEtfs(userId, { from, to, budget }) {
  if (
    !validDate(from) ||
    !validDate(to) ||
    from < '2019-02-01' ||
    to < from ||
    to >= koreanDate.format(new Date())
  ) {
    throw badRequest('2019년 2월 1일부터 어제까지의 기간을 선택하세요.');
  }
  budget = readBudget(budget);
  const series = await loadEtfPrices(
    (symbol, range) => getDailyPrices(userId, symbol, { ...range, market: 'KR' }),
    shiftDays(from, -430),
    to
  );
  const distributions = await loadEtfDistributions(new KisMarketDataProvider(userId), from, to);
  return compareKrEtfs(series, { from, to, budget, distributions });
}

function accountHash(context) {
  return createHash('sha256')
    .update(JSON.stringify([context.baseUrl, context.accountNumber, context.accountProductCode]))
    .digest('hex');
}

export function overview(userId) {
  const db = getDb();
  const plan = db
    .prepare('SELECT enabled,rule,budget,last_check,note FROM kr_etf_plans WHERE user_id=?')
    .get(userId);
  const lastFill = db
    .prepare('SELECT MAX(trade_date) day FROM kr_etf_orders WHERE user_id=? AND filled>0')
    .get(userId).day;
  const orders = db
    .prepare(
      'SELECT trade_date,rule,signal_date,target_weight,reference_open,side,quantity,status,filled,average,note FROM kr_etf_orders WHERE user_id=? ORDER BY id DESC LIMIT 100'
    )
    .all(userId);
  const reviews = db
    .prepare(
      'SELECT trade_date,checked_at,note FROM kr_etf_daily_reviews WHERE user_id=? ORDER BY trade_date DESC LIMIT 30'
    )
    .all(userId);
  return {
    reviews,
    lastFill,
    rule: plan?.rule ?? 'coreTrend',
    enabled: Boolean(plan?.enabled),
    budget: plan?.budget ?? 100000,
    lastCheck: plan?.last_check ?? null,
    note: plan?.note ?? '',
    orders
  };
}

export async function configure(userId, input) {
  const db = getDb();
  if (input?.enabled === false) {
    db.prepare("UPDATE kr_etf_plans SET enabled=0,version=version+1,note='새 주문 중지' WHERE user_id=?").run(
      userId
    );
    return overview(userId);
  }
  if (input?.enabled !== true) throw badRequest('실행 설정을 확인하세요.');
  const budget = readBudget(input.budget);
  const rule = input.rule ?? 'coreTrend';
  if (!['dualTrend', 'weeklyMomentum', 'coreTrend'].includes(rule)) throw badRequest('지원하는 ETF 운용 방식을 선택하세요.');
  if (!getSettings(userId).liveOrderEnabled || env.enableLiveOrder !== 'true')
    throw badRequest('계좌의 실주문 설정을 먼저 켜세요.');
  const hash = accountHash(await new KisTradingService(userId).requireAccountContext());
  const plan = db.prepare('SELECT account_hash FROM kr_etf_plans WHERE user_id=?').get(userId);
  if (
    plan &&
    plan.account_hash !== hash &&
    db.prepare('SELECT 1 FROM kr_etf_orders WHERE user_id=? LIMIT 1').get(userId)
  ) {
    throw badRequest('기존 ETF 주문의 계좌와 현재 계좌가 다릅니다.');
  }
  db.prepare(
    `INSERT INTO kr_etf_plans (user_id,enabled,budget,rule,account_hash,note) VALUES (?,1,?,?,?,'거래일 평가 대기')
    ON CONFLICT(user_id) DO UPDATE SET enabled=1,budget=excluded.budget,rule=excluded.rule,account_hash=excluded.account_hash,
    version=version+1,evaluated_date=NULL,completed_week=NULL,note=excluded.note`
  ).run(userId, budget, rule, hash);
  return overview(userId);
}

async function syncOrder(db, trading, order, day) {
  if (!order.broker_no) return '증권사 주문번호 미확정. 중복 방지를 위해 후속 주문을 보류합니다.';
  const date = order.trade_date.replaceAll('-', '');
  const rows = await trading.getOrderHistory(SYMBOL, {
    market: 'KR',
    exchange: 'ALL',
    startDate: date,
    endDate: date
  });
  const matching = rows.filter(
    (row) => row.orderDate === date && row.symbol === SYMBOL && row.side === order.side
  );
  const direct = matching.filter((row) => row.orderNo === order.broker_no);
  if (direct.length !== 1 || direct[0].orderedQuantity !== order.quantity) return '주문 이력 대조 중';
  const result = findOrderHistoryMatch(matching, { kisOrderNo: order.broker_no });
  const filled = result.filledQuantity;
  if (
    !Number.isSafeInteger(filled) ||
    filled < order.filled ||
    filled > order.quantity ||
    (filled > 0 && !(result.averageFilledPrice > 0)) ||
    (result.status === 'FILLED' && filled !== order.quantity)
  )
    return '체결 수량·체결가 대조 중';
  let status = result.status;
  let note = null;
  if (status === 'UNKNOWN' && order.trade_date < day) {
    // 지난 거래일 원주문 잔량이 0이어도 API 누락과 취소 요청은 종결 증거가 아니다.
    const raw = JSON.parse(direct[0].responsePayloadMasked || 'null');
    const oldCashOrder =
      raw?.rsvn_ord_end_dt === '' &&
      ['00', '01'].includes(raw.ord_dvsn_cd) &&
      /^0+$/.test(String(raw.rmn_qty).trim()) &&
      /^\d+$/.test(String(raw.tot_ccld_qty).trim()) &&
      Number(raw.tot_ccld_qty) === filled;
    if (oldCashOrder && (await verifyInactiveEtfOrder(db, trading, order, day, filled))) {
      status = 'INACTIVE';
      note = '지난 현금주문. 전체 이력·미체결·전략 잔고 대조 후 종료';
    }
  }
  db.prepare(
    `UPDATE kr_etf_orders SET status=?, filled=?, average=?, note=? WHERE id=? AND ${unresolved} AND filled<=?`
  ).run(status, filled, result.averageFilledPrice || 0, note, order.id, filled);
  if (status === 'FILLED' && order.rule === 'weeklyMomentum') {
    db.prepare(
      "UPDATE kr_etf_plans SET completed_week=? WHERE user_id=? AND rule='weeklyMomentum' AND COALESCE(completed_week,'')<?"
    ).run(weekStart(order.trade_date), order.user_id, weekStart(order.trade_date));
  }
  return '주문 이력 확인 · ' + status;
}

// 주문번호가 없는 timeout은 익일 이후 같은 계좌의 전 거래소 이력·미체결·잔고를 두 번 대조한다.
// 해당 종목 이력이 한 건이라도 있으면 소유권을 추정하지 않는다.
async function reconcileMissingReceipt(db, trading, order, day, now) {
  const history = await trading.getOrderHistory('', {
    market: 'KR',
    exchange: 'ALL',
    startDate: order.trade_date.replaceAll('-', ''),
    endDate: day.replaceAll('-', '')
  });
  const open = await trading.getOpenOrders('', { market: 'KR' });
  const expected = db
    .prepare(
      `SELECT COALESCE(SUM(CASE side WHEN 'BUY' THEN filled ELSE -filled END),0) qty
    FROM kr_etf_orders WHERE user_id=? AND id<>?`
    )
    .get(order.user_id, order.id).qty;
  const balance = await trading.getBalance(SYMBOL, { market: 'KR' });
  const conflict = [...history, ...open].some((row) => !row.symbol || !row.orderNo || row.symbol === SYMBOL);
  if (conflict || expected !== balance.quantity || order.filled !== 0) {
    db.prepare('UPDATE kr_etf_orders SET absence_seen_at=NULL WHERE id=?').run(order.id);
    return '주문번호 미확정 · 이력과 대조가 필요합니다.';
  }
  if (!order.absence_seen_at) {
    db.prepare(
      `UPDATE kr_etf_orders SET absence_seen_at=? WHERE id=? AND ${unresolved} AND broker_no IS NULL`
    ).run(now.toISOString(), order.id);
    return '주문번호 미확정 · 첫 번째 미접수 대조 완료';
  }
  if (now.getTime() - Date.parse(order.absence_seen_at) < 60_000) return '두 번째 미접수 대조 대기';
  db.prepare(
    `UPDATE kr_etf_orders SET status='INACTIVE',note='전 거래소 이력·미체결·잔고 2회 대조'
    WHERE id=? AND ${unresolved} AND filled=0 AND broker_no IS NULL AND absence_seen_at=?`
  ).run(order.id, order.absence_seen_at);
  return '미체결 종료 · 다음 평가에서 최신 신호 재계산';
}

async function verifyInactiveEtfOrder(db, trading, order, day, filled) {
  const date = order.trade_date.replaceAll('-', '');
  const history = await trading.getOrderHistory(SYMBOL, {
    market: 'KR',
    exchange: 'ALL',
    startDate: date,
    endDate: day.replaceAll('-', '')
  });
  const direct = history.filter(
    (row) =>
      row.orderDate === date &&
      row.orderNo === order.broker_no &&
      row.symbol === SYMBOL &&
      row.side === order.side &&
      row.orderedQuantity === order.quantity
  );
  if (
    direct.length !== 1 ||
    direct[0].filledQuantity !== filled ||
    direct[0].status !== 'UNKNOWN' ||
    direct[0].remainingQuantity !== 0 ||
    history.length > 2
  )
    return false;
  for (const row of history.filter((r) => r !== direct[0])) {
    const raw = JSON.parse(row.responsePayloadMasked || 'null');
    if (
      row.orderDate !== date ||
      row.symbol !== SYMBOL ||
      row.originalOrderNo !== order.broker_no ||
      !row.orderNo ||
      row.orderNo === order.broker_no ||
      row.side !== order.side ||
      String(raw?.sll_buy_dvsn_cd_name).trim() !== (order.side === 'BUY' ? '매수취소*' : '매도취소*') ||
      ![raw.tot_ccld_qty, raw.rmn_qty, raw.rjct_qty].every((value) => /^0+$/.test(String(value).trim()))
    )
      return false;
  }
  const opens = await trading.getOpenOrders(SYMBOL, { market: 'KR' });
  if (opens.length) return false;
  const previous = db
    .prepare(
      `SELECT COALESCE(SUM(CASE side WHEN 'BUY' THEN filled ELSE -filled END),0) qty
    FROM kr_etf_orders WHERE user_id=? AND id<>?`
    )
    .get(order.user_id, order.id).qty;
  const expected = previous + (order.side === 'BUY' ? filled : -filled);
  const balance = await trading.getBalance(SYMBOL, { market: 'KR' });
  if (expected < 0 || balance.quantity !== expected) return false;
  if (expected === 0) return true;
  const available = await trading.getDomesticSellableQuantity(SYMBOL);
  return available.held === expected && available.sellable === expected;
}

// 오늘 시가·거래량이 생긴 뒤, 직전 개장일까지의 일봉만 신호에 사용한다.
export async function readDailySignal(userId, day, provider = new KisMarketDataProvider(userId)) {
  const cached = signalCache.get(userId);
  if (cached?.day === day) return cached.signal;
  const calendar = await provider.getDomesticHolidays(shiftDays(day, -14).replaceAll('-', ''));
  const compact = day.replaceAll('-', '');
  const today = calendar.find((row) => row.date === compact);
  if (!today) throw new Error('개장 일정을 확인하지 못했습니다.');
  if (!today.isOpen) {
    signalCache.set(userId, { day, signal: null });
    return null;
  }
  const expected = calendar
    .filter((row) => row.isOpen && row.date < compact)
    .map((row) => row.date)
    .sort()
    .at(-1);
  const current = (await provider.getDomesticDailyPrices(SYMBOL, { from: day, to: day })).find(
    (r) => r.date === day
  );
  if (!(current?.open > 0 && current.volume > 0)) throw new Error('오늘 첫 체결 대기');
  const previous = shiftDays(day, -1);
  const from = shiftDays(previous, -335);
  const rows = [];
  for (let start = from; start <= previous; start = shiftDays(start, 84)) {
    const end = [shiftDays(start, 83), previous].sort()[0];
    rows.push(...(await provider.getDomesticDailyPrices(SYMBOL, { from: start, to: end })));
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  if (
    !rows.length ||
    rows.at(-1).date.replaceAll('-', '') !== expected ||
    rows.some(
      (row, i) =>
        row.date > previous || (i && (row.date <= rows[i - 1].date || row.date > shiftDays(rows[i - 1].date, 14)))
    )
  ) {
    throw new Error('직전 개장일까지 이어지는 일봉을 확인하지 못했습니다.');
  }
  const priorWeek = rows.filter((row) => row.date < weekStart(day));
  const signal = {
    weight: dualTrendWeight(rows),
    weeklyWeight: weeklyWeight('weeklyMomentum', priorWeek),
    open: current.open,
    asOf: rows.at(-1).date,
    weeklyAsOf: priorWeek.at(-1).date
  };
  signalCache.set(userId, { day, signal });
  return signal;
}

export async function evaluateEtfPlan(
  userId,
  { now = new Date(), trading = new KisTradingService(userId), readSignal = readDailySignal } = {}
) {
  const db = getDb();
  const plan = db.prepare('SELECT * FROM kr_etf_plans WHERE user_id=?').get(userId);
  if (!plan) return;
  // 거래 계좌를 이 평가 동안 고정한다. 사용자 설정이 바뀌어도 조회와 주문이 서로 다른 계좌로 가지 않는다.
  const context = await trading.requireAccountContext();
  if (plan.account_hash !== accountHash(context)) return '기존 전략과 계좌가 달라 평가를 보류합니다.';
  const credentials = trading;
  if (trading instanceof KisTradingService) trading = new KisTradingService(userId, context);
  const pending = db
    .prepare(`SELECT * FROM kr_etf_orders WHERE user_id=? AND ${unresolved} ORDER BY id LIMIT 1`)
    .get(userId);
  const day = koreanDate.format(now);
  if (pending) {
    if (!pending.broker_no && pending.trade_date < day)
      return reconcileMissingReceipt(db, trading, pending, day, now);
    return syncOrder(db, trading, pending, day);
  }
  if (!plan.enabled || env.enableLiveOrder !== 'true' || !getSettings(userId).liveOrderEnabled)
    return '실주문 중지';
  if (
    plan.evaluated_date === day ||
    db.prepare('SELECT 1 FROM kr_etf_orders WHERE user_id=? AND trade_date=?').get(userId, day)
  )
    return '오늘 평가 완료';
  const signal = await readSignal(userId, day);
  if (!signal) {
    db.prepare('UPDATE kr_etf_plans SET evaluated_date=? WHERE user_id=? AND version=?').run(
      day,
      userId,
      plan.version
    );
    return '휴장일';
  }
  const weekly = plan.rule === 'weeklyMomentum';
  if (weekly && plan.completed_week === weekStart(day)) {
    db.prepare('UPDATE kr_etf_plans SET evaluated_date=? WHERE user_id=? AND version=?').run(
      day,
      userId,
      plan.version
    );
    return '주간 전략 · 다음 주 평가 대기';
  }
  const baseWeight = weekly ? signal.weeklyWeight : signal.weight;
  const signalDate = weekly ? signal.weeklyAsOf : signal.asOf;
  if (![0, 0.5, 1].includes(baseWeight) || !validDate(signalDate) || signalDate >= day || !(signal.open > 0)) {
    return '신호 기준일·비중·시가 확인 필요';
  }
  const weight = plan.rule === 'coreTrend' ? coreTrendWeight(baseWeight) : baseWeight;
  const ledger = db
    .prepare(
      `SELECT COALESCE(SUM(CASE side WHEN 'BUY' THEN filled ELSE -filled END),0) held,
    COALESCE(SUM(CASE side WHEN 'BUY' THEN -filled*average*(1+?) ELSE filled*average*(1-?) END),0) cash_change
    FROM kr_etf_orders WHERE user_id=?`
    )
    .get(ONE_WAY_COST, ONE_WAY_COST, userId);
  if (ledger.held < 0) return '전략 보유수량 대조 필요';
  const cash = plan.budget + ledger.cash_change;
  const desired = targetShareCount(cash, ledger.held, signal.open, weight);
  const delta = Math.max(0, desired) - ledger.held;
  const label = `${signalDate} 신호 ${weight * 100}% · 목표 ${Math.max(0, desired)}주 · 전략 보유 ${ledger.held}주`;
  if (delta === 0) {
    db.prepare('UPDATE kr_etf_plans SET evaluated_date=?,completed_week=? WHERE user_id=? AND version=?').run(
      day,
      weekly ? weekStart(day) : null,
      userId,
      plan.version
    );
    return label + ' · 수량 유지';
  }
  const { quantity: held } = await trading.getBalance(SYMBOL, { market: 'KR' });
  if (held !== ledger.held) return label + ' · 계좌 잔고 대조 필요';
  const side = delta > 0 ? 'BUY' : 'SELL';
  if (side === 'SELL') {
    const available = await trading.getDomesticSellableQuantity(SYMBOL);
    if (available.held !== held || available.sellable < -delta) return label + ' · 매도가능수량 대조 필요';
  }
  let quantity = Math.abs(delta);
  let price = 0;
  if (side === 'BUY') {
    if (
      db
        .prepare(
          `SELECT 1 FROM kr_rank_strategies WHERE user_id=? AND holding_symbol IS NOT NULL
      UNION ALL SELECT 1 FROM kr_rank_orders WHERE user_id=? AND live_order_enabled=1 AND ${unresolved} LIMIT 1`
        )
        .get(userId, userId)
    )
      return '기존 랭킹 보유·주문 정리 대기';
    const book = await trading.marketData.getDomesticOrderbook(SYMBOL);
    const asks = book.askPrices.filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!asks.length) return '매도호가 확인 대기';
    price = Math.min(...asks);
    const power = await trading.getBuyingPower(SYMBOL, { market: 'KR', price });
    quantity = Math.min(
      quantity,
      power.nonCreditQuantity,
      Math.floor(Math.min(plan.budget + ledger.cash_change, power.nonCreditCash) / (price * (1 + ONE_WAY_COST)))
    );
    if (!Number.isSafeInteger(quantity) || quantity < 1) return label + ' · 예산 내 매수가능수량 0주';
  }
  if ((await trading.getOpenOrders(SYMBOL, { market: 'KR' })).length) return '동일 종목 미체결 주문 대기';
  if (env.enableLiveOrder !== 'true' || !getSettings(userId).liveOrderEnabled) return '실주문 중지';
  if (accountHash(await credentials.requireAccountContext()) !== plan.account_hash) return '계좌 변경 확인 필요';
  // POST 전에 거래일별 intent를 커밋한다. 중복 tick·timeout·재시작은 같은 날 주문을 재전송하지 않는다.
  const inserted = db
    .prepare(
      `INSERT INTO kr_etf_orders(user_id,trade_date,rule,signal_date,target_weight,reference_open,side,quantity,status)
    SELECT user_id,?,rule,?,?,?,?,?,'REQUESTED' FROM kr_etf_plans WHERE user_id=? AND version=? AND enabled=1
      AND NOT EXISTS(SELECT 1 FROM kr_etf_orders WHERE user_id=? AND ${unresolved})
    ON CONFLICT(user_id,trade_date) DO NOTHING`
    )
    .run(day, signalDate, weight, signal.open, side, quantity, userId, plan.version, userId);
  if (!inserted.changes) return '설정 또는 주문 상태 변경';
  const id = inserted.lastInsertRowid;
  try {
    // BUY 가격은 확인한 최우선 매도호가로 고정한다. 같은 ETF의 실제 호가이므로 이미 호가 단위에 맞다.
    const order = {
      market: 'KR',
      symbol: SYMBOL,
      side,
      quantity,
      orderPrice: price,
      orderType: side === 'BUY' ? 'LIMIT' : 'MARKET',
      maxUnitPrice: price,
      beforeSubmit() {
        const current = db.prepare('SELECT enabled,version FROM kr_etf_plans WHERE user_id=?').get(userId);
        if (
          !current?.enabled ||
          current.version !== plan.version ||
          env.enableLiveOrder !== 'true' ||
          !getSettings(userId).liveOrderEnabled
        ) {
          throw Object.assign(new Error('실주문 설정이 변경되었습니다.'), { orderOutcome: 'REJECTED' });
        }
      }
    };
    if (env.enableLiveOrder !== 'true') throw new Error('실주문 중지');
    const result = side === 'BUY' ? await trading.placeBuyOrder(order) : await trading.placeSellOrder(order);
    db.prepare("UPDATE kr_etf_orders SET status='ACCEPTED',broker_no=? WHERE id=? AND status='REQUESTED'").run(
      result.orderNo,
      id
    );
    return label + ' · 주문 접수, 체결 확인 대기';
  } catch (error) {
    const code = String(error.message).match(/(?:APBK|EGW|OPSQ)\d+/)?.[0] || null;
    db.prepare("UPDATE kr_etf_orders SET status=?, note=? WHERE id=? AND status='REQUESTED'").run(
      error.orderOutcome === 'REJECTED' ? 'REJECTED' : 'UNKNOWN',
      code,
      id
    );
    return '주문 결과 확인 필요';
  }
}

let evaluating = false;
export async function tickEtfPlans(now = new Date()) {
  const time = new Date(now.getTime() + 9 * 3600000);
  const minutes = time.getUTCHours() * 60 + time.getUTCMinutes();
  if (evaluating || [0, 6].includes(time.getUTCDay()) || minutes < 540 || minutes > 940) return;
  evaluating = true;
  const db = getDb();
  try {
    const plans = db
      .prepare(
        `SELECT user_id FROM kr_etf_plans p WHERE
      (enabled=1 AND COALESCE(evaluated_date,'')<>? AND ? < 900
      AND NOT EXISTS (SELECT 1 FROM kr_etf_orders done WHERE done.user_id=p.user_id AND done.trade_date=?)) OR EXISTS(SELECT 1 FROM kr_etf_orders o WHERE o.user_id=p.user_id AND ${unresolved})`
      )
      .all(koreanDate.format(now), minutes, koreanDate.format(now));
    for (const { user_id } of plans) {
      let note;
      try {
        note = await evaluateEtfPlan(user_id, { now });
      } catch {
        note = 'KIS 조회를 완료하지 못했습니다. 다음 평가에서 재확인합니다.';
      }
      db.transaction(() => {
        db.prepare('UPDATE kr_etf_plans SET last_check=?,note=? WHERE user_id=?').run(
          now.toISOString(),
          note || '',
          user_id
        );
        db.prepare(
          `INSERT INTO kr_etf_daily_reviews(user_id,trade_date,checked_at,note) VALUES (?,?,?,?)
          ON CONFLICT(user_id,trade_date) DO UPDATE SET checked_at=excluded.checked_at,note=excluded.note`
        ).run(user_id, koreanDate.format(now), now.toISOString(), note || '');
      })();
    }
  } finally {
    evaluating = false;
  }
}
