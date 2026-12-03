import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { useTempDb, bootstrapDb, createUser } from './_helpers/dbHarness.js';
import { compareKrEtfs } from '../src/services/krEtfComparison.js';
import { shiftDays } from '../src/services/krEtfPrices.js';

const temp = useTempDb();
const db = await bootstrapDb();
const { env } = await import('../src/config/env.js');
const { evaluateEtfPlan, readDailySignal, configure, overview } = await import('../src/services/krEtfService.js');
const { updateLiveOrderSetting } = await import('../src/repositories/autoTradingRepository.js');
const { normalizeOrderRow } = await import('../src/services/kisTradingService.js');
env.enableLiveOrder = 'true';
test.after(() => temp.cleanup());

test('월중 종가가 급등해도 그 달의 신호나 수량을 미리 바꾸지 않는다', () => {
  const bars = [];
  for (let date = '2023-01-01'; date <= '2024-03-05'; date = shiftDays(date, 1)) {
    if ([0, 6].includes(new Date(date).getUTCDay())) continue;
    bars.push({ date, open: 100, close: date >= '2024-02-01' ? 200 : 100 });
  }
  const series = { 278530: bars, 229200: bars };
  const feb = compareKrEtfs(series, { from: '2024-02-01', to: '2024-02-29', budget: 1000, cost: 0.001 });
  assert.equal(feb.rules[1].buys, 0);
  assert.equal(feb.rules[0].shares, 9);
  const mar = compareKrEtfs(series, { from: '2024-02-01', to: '2024-03-05', budget: 1000, cost: 0.001 });
  assert.equal(mar.rules[1].shares, 9);
  assert.equal(mar.signalDate, '2024-02-29');
  assert.throws(
    () =>
      compareKrEtfs({ ...series, 229200: bars.slice(1) }, { from: '2024-02-01', to: '2024-02-29', budget: 1000 }),
    /거래일/
  );
});

const context = { baseUrl: 'test', accountNumber: 'fixture', accountProductCode: '01' };
test('새 ETF 운용은 방식 미선택으로 시작하며 지수 상시 편입을 암묵적으로 켜지 않는다', async () => {
  const { id } = createUser(db);
  assert.equal(overview(id).rule, null);
  for (const rule of [undefined, 'hold', 'coreTrend']) {
    await assert.rejects(configure(id, { enabled: true, budget: 100000, rule }), /운용할 ETF 방식/);
  }
  assert.equal(overview(id).enabled, false);
});

function setup(rule = 'dualTrend') {
  const { id } = createUser(db);
  const hash = createHash('sha256')
    .update(JSON.stringify(Object.values(context)))
    .digest('hex');
  db.prepare('INSERT INTO kr_etf_plans(user_id,enabled,budget,account_hash,rule) VALUES (?,1,100000,?,?)').run(id, hash, rule);
  updateLiveOrderSetting(id, true);
  const state = { held: 0, sellable: 0, history: [], open: [], target: '278530', sent: [] };
  const submit = async (order) => {
    order.beforeSubmit();
    state.sent.push(order);
    if (state.timeout) throw new Error('응답 유실');
    return { orderNo: 'BROKER-' + state.sent.length };
  };
  const trading = {
    requireAccountContext: async () => context,
    marketData: { getDomesticOrderbook: async () => ({ askPrices: [9900] }) },
    getBalance: async () => ({ quantity: state.held }),
    getDomesticSellableQuantity: async () => ({ held: state.held, sellable: state.sellable }),
    getBuyingPower: async () => ({ nonCreditCash: 100000, nonCreditQuantity: 10 }),
    getOpenOrders: async () => state.open,
    getOrderHistory: async () => state.history,
    placeBuyOrder: submit,
    placeSellOrder: submit
  };
  const run = (month = '12', day = '01', minute = '02') =>
    evaluateEtfPlan(id, {
      now: new Date('2026-' + month + '-' + day + 'T00:' + minute + ':00Z'),
      trading,
      readSignal: async (_user, day) => state.holiday ? null : ({
        weight: state.weight ?? (state.target ? 1 : 0),
        open: 9900,
        asOf: shiftDays(day, -1),
        weeklyWeight: state.weeklyWeight ?? 1,
        weeklyAsOf: shiftDays(day, -5)
      })
    });
  return { id, state, run };
}
test('대시보드는 사용자의 ETF 실행과 미확정 주문을 표시하고 다른 사용자와 분리한다', async () => {
  const { getDashboard } = await import('../src/services/autoTradingService.js');
  const { id, state, run } = setup();
  state.timeout = true;
  await run();
  const dashboard = await getDashboard(id);
  const group = dashboard.strategyGroups.find((entry) => entry.key === 'kr-etf');
  assert.equal(group.runningCount, 1);
  assert.equal(group.recentOrder.status, 'UNKNOWN');
  assert.ok(group.recentIssue.reason);
  const other = await getDashboard(createUser(db).id);
  assert.equal(other.strategyGroups.find((entry) => entry.key === 'kr-etf').totalCount, 0);
});
test('지수 50% 기본 편입은 두 신호 중 하나만 충족하면 시가 기준 75%를 정수 수량으로 주문한다', async () => {
  const { id, state, run } = setup('coreTrend');
  state.weight = 0.5;
  await run();
  assert.equal(overview(id).orders[0].target_weight, 0.75);
  assert.equal(state.sent[0].quantity, 7);
});
test('주 첫날이 휴장이면 다음 개장일에 주간 신호를 평가하고 그 주의 보유 결정은 유지한다', async () => {
  const { id, state, run } = setup();
  db.prepare("UPDATE kr_etf_plans SET rule='weeklyMomentum' WHERE user_id=?").run(id);
  state.holiday = true;
  assert.equal(await run('12', '07'), '휴장일');
  state.holiday = false;
  state.weeklyWeight = 0;
  assert.match(await run('12', '08'), /수량 유지/);
  state.weeklyWeight = 1;
  assert.match(await run('12', '09'), /다음 주 평가 대기/);
  assert.equal(state.sent.length, 0);
  await run('12', '14');
  assert.equal(state.sent.length, 1);
});
test('ETF 동시 평가와 재시작은 거래일 1건, 매도는 확인된 전략 보유분·매도가능수량으로 제한한다', async () => {
  const { id, state, run } = setup();
  await Promise.all([run('10'), run('10')]);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].quantity, 10);
  assert.equal(overview(id).orders[0].filled, 0);
  state.history = [
    normalizeOrderRow(
      {
        ord_dt: '20261001',
        pdno: '278530',
        odno: 'BROKER-1',
        ord_qty: '10',
        sll_buy_dvsn_cd: '02',
        tot_ccld_qty: '10',
        rmn_qty: '0',
        avg_prvs: '9900'
      },
      'KR',
      'KRW'
    )
  ];
  await run('10');
  assert.equal(overview(id).orders[0].status, 'FILLED');
  state.target = null;
  state.held = 10;
  state.sellable = 9;
  await run('11');
  assert.equal(state.sent.length, 1);
  state.sellable = 10;
  await run('11');
  assert.equal(state.sent[1].side, 'SELL');
  assert.equal(state.sent[1].quantity, 10);
  assert.equal(state.sent[1].orderType, 'MARKET');
});
test('주문 응답이 유실되면 다음 달과 실주문 재활성화 뒤에도 재전송하지 않는다', async () => {
  const { id, state, run } = setup();
  state.timeout = true;
  await run('10');
  await run('10');
  await run('11');
  assert.equal(state.sent.length, 1);
  assert.equal(overview(id).orders[0].status, 'UNKNOWN');
  await configure(id, { enabled: false });
  assert.equal(overview(id).enabled, false);
});
test('계좌 외부 보유분이나 다른 주문이 있으면 ETF 매수를 보류한다', async () => {
  const { state, run } = setup();
  state.held = 1;
  await run();
  state.held = 0;
  state.open = [{}];
  await run();
  assert.equal(state.sent.length, 0);
});

test('번호 없는 유실 주문은 당일 차단하고 이튿날 독립적으로 두 번 부재를 확인한 뒤 재평가한다', async () => {
  const { id, state, run } = setup();
  state.timeout = true;
  await run('12', '01');
  await run('12', '01', '04');
  assert.equal(state.sent.length, 1);
  await run('12', '02', '02');
  await run('12', '02', '02');
  assert.equal(overview(id).orders[0].status, 'UNKNOWN');
  await run('12', '02', '04');
  assert.equal(overview(id).orders[0].status, 'INACTIVE');
  state.timeout = false;
  await run('12', '02', '05');
  assert.equal(state.sent.length, 2);
  assert.deepEqual(
    overview(id).orders.map((o) => o.status),
    ['ACCEPTED', 'INACTIVE']
  );
});
test('유실 주문 뒤 종목 이력이 발견되면 번호 없이 임의 매칭하거나 재주문하지 않는다', async () => {
  const { id, state, run } = setup();
  state.timeout = true;
  await run('12', '01');
  state.history = [{ symbol: '278530', orderNo: 'MANUAL' }];
  await run('12', '02');
  await run('12', '03');
  assert.equal(overview(id).orders[0].status, 'UNKNOWN');
  assert.equal(state.sent.length, 1);
});
test('일간 50% 비중은 다음 거래일 차이 수량만 매도한다', async () => {
  const { state, run } = setup();
  await run('12', '01');
  state.history = [
    normalizeOrderRow(
      {
        ord_dt: '20261201',
        pdno: '278530',
        odno: 'BROKER-1',
        ord_qty: '10',
        sll_buy_dvsn_cd: '02',
        tot_ccld_qty: '10',
        rmn_qty: '0',
        avg_prvs: '9900'
      },
      'KR',
      'KRW'
    )
  ];
  await run('12', '01', '03');
  state.held = 10;
  state.sellable = 10;
  state.weight = 0.5;
  await run('12', '02');
  assert.equal(state.sent[1].quantity, 5);
  assert.equal(state.sent[1].side, 'SELL');
});
test('지난 지정가가 무체결·잔량 0이고 현재 계좌와 전 기간 내역이 맞으면 종료 후 다음 날 평가한다', async () => {
  const { id, state, run } = setup();
  await run('12', '01');
  const row = {
    ord_dt: '20261201',
    pdno: '278530',
    odno: 'BROKER-1',
    ord_dvsn_cd: '00',
    ord_qty: '10',
    rsvn_ord_end_dt: '',
    sll_buy_dvsn_cd: '02',
    tot_ccld_qty: '0',
    rmn_qty: '0',
    rjct_qty: '0'
  };
  state.history = [
    normalizeOrderRow(row, 'KR', 'KRW'),
    normalizeOrderRow(
      { ...row, odno: 'CANCEL', orgn_odno: 'BROKER-1', sll_buy_dvsn_cd_name: '매수취소*' },
      'KR',
      'KRW'
    )
  ];
  await run('12', '01', '05');
  assert.equal(overview(id).orders[0].status, 'UNKNOWN');
  state.open = [{ orderNo: 'OTHER' }];
  await run('12', '02');
  assert.equal(overview(id).orders[0].status, 'UNKNOWN');
  state.open = [];
  await run('12', '02', '04');
  assert.equal(overview(id).orders[0].status, 'INACTIVE');
  await run('12', '02', '05');
  assert.equal(state.sent.length, 2);
});
test('일간 실운용 신호는 당일 가격 급등을 제외하고 같은 과거 일봉의 백테스트와 일치한다', async () => {
  const day = '2026-12-02',
    bars = [];
  for (let date = '2025-11-01'; date <= day; date = shiftDays(date, 1)) {
    if ([0, 6].includes(new Date(date).getUTCDay())) continue;
    bars.push({ date, open: 100, close: date === day ? 10000 : 100, volume: 100 });
  }
  const provider = {
    getDomesticHolidays: async () => [
      { date: '20261201', isOpen: true },
      { date: '20261202', isOpen: true }
    ],
    getDomesticDailyPrices: async (_s, { from, to }) =>
      bars.filter((b) => b.date >= from && b.date <= to).reverse()
  };
  const signal = await readDailySignal(-41, day, provider);
  const compare = compareKrEtfs({ 278530: bars, 229200: bars }, { from: day, to: day, budget: 100000 });
  assert.equal(signal.weight, 0);
  assert.equal(signal.weight, compare.rules.find((r) => r.rule === 'dualTrend').weight);
  assert.equal(signal.asOf, '2026-12-01');
});
test('분배금은 T+2 기준 보유자에게 지급일에 세후 현금으로만 더한다', () => {
  const bars = [];
  for (let date = '2023-01-01'; date <= '2024-03-15'; date = shiftDays(date, 1)) {
    if (![0, 6].includes(new Date(date).getUTCDay())) bars.push({ date, open: 100, close: 100 });
  }
  const series = { 278530: bars, 229200: bars };
  const input = {
    from: '2024-03-04',
    to: '2024-03-15',
    budget: 10000,
    cost: 0,
    distributions: [{ symbol: '278530', record: '2024-03-06', paid: '2024-03-11', amount: 10 }]
  };
  const hold = (p) => compareKrEtfs(series, p).rules[0];
  assert.equal(hold({ ...input, to: '2024-03-08' }).dividends, 0);
  assert.equal(hold(input).dividends, 846);
  assert.equal(hold({ ...input, from: '2024-03-05' }).dividends, 0);
});
