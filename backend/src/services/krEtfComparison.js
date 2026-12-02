import { ETF_SYMBOLS, shiftDays } from './krEtfPrices.js';

const [KOSPI, KOSDAQ] = ETF_SYMBOLS;
const SESSION_YEAR = 252;
export const ONE_WAY_COST = 0.001;
const RULES = ['hold', 'trend', 'rotation', 'weeklyReversal', 'weeklyMomentum', 'weeklyTilt', 'dualTrend', 'coreTrend'];
const WEEKLY = new Set(['weeklyReversal', 'weeklyMomentum', 'weeklyTilt']);
export function weekStart(day) {
  return shiftDays(day, -((new Date(day).getUTCDay() + 6) % 7));
}

// 직전 완료 주의 마지막 종가와 그 5거래일 전 종가만 사용한다.
export function weeklyWeight(rule, rows) {
  if (rows.length < 6 || !rows.slice(-6).every((row) => Number.isFinite(row.close) && row.close > 0)) {
    throw new Error('주간 신호에 필요한 종가가 부족합니다.');
  }
  const rose = rows.at(-1).close > rows.at(-6).close;
  if (rule === 'weeklyMomentum') return rose ? 1 : 0;
  if (rule === 'weeklyReversal') return rose ? 0 : 1;
  if (rule === 'weeklyTilt') return rose ? 0.5 : 1;
  throw new Error('주간 전략을 확인하세요.');
}

export function dualTrendWeight(rows) {
  const slow = Number(Boolean(kospiTrendTarget(rows)));
  return (slow + weeklyWeight('weeklyMomentum', rows)) / 2;
}

// 지수에 절반을 상시 배분하고, 나머지 절반에 같은 일간 추세 신호를 적용한다.
export function coreTrendWeight(trendWeight) {
  return 0.5 + trendWeight / 2;
}

export function targetShareCount(cash, shares, price, weight) {
  return Math.floor(((cash + shares * price) * weight) / price);
}

function resizeKospi(a, weight, open, cost) {
  const targetShares = targetShareCount(a.cash, a.shares, open, weight);
  const delta = targetShares - a.shares;
  if (delta === 0) return;
  const change = delta < 0 ? delta : Math.min(delta, Math.floor(a.cash / (open * (1 + cost))));
  if (!change) return;
  a.cash -= change * open * (change > 0 ? 1 + cost : 1 - cost);
  a.shares += change;
  a.symbol = a.shares ? KOSPI : null;
  if (change > 0) a.buys++;
  else a.sells++;
}

function distributionSchedule(days, events) {
  const byEntitlement = new Map();
  for (const event of events) {
    const record = days.findLastIndex((row) => row.date <= event.record);
    const entitled = record - 2; // 기준일 결제분의 마지막 매수일(T+2), 거래일 달력 기준.
    const pay = days.findIndex((row) => row.date >= event.paid);
    if (entitled < 0 || pay < 0 || pay <= entitled) continue;
    if (!byEntitlement.has(entitled)) byEntitlement.set(entitled, []);
    byEntitlement.get(entitled).push({ ...event, pay });
  }
  return byEntitlement;
}

export function kospiTrendTarget(closes) {
  if (closes.length < 200) throw new Error('추세 판단에 필요한 200거래일 일봉이 없습니다.');
  const last = closes.slice(-200);
  if (!last.every((row) => Number.isFinite(row.close) && row.close > 0))
    throw new Error('종가를 확인할 수 없습니다.');
  return last.at(-1).close > last.reduce((sum, row) => sum + row.close, 0) / 200 ? KOSPI : null;
}

function monthlyTargets(series, end) {
  const kospi = series[KOSPI];
  const kosdaq = series[KOSDAQ];
  const kospiReturn = kospi[end].close / kospi[end - SESSION_YEAR].close - 1;
  const kosdaqReturn = kosdaq[end].close / kosdaq[end - SESSION_YEAR].close - 1;
  return {
    hold: KOSPI,
    trend: kospiTrendTarget(kospi.slice(end - 199, end + 1)),
    rotation: Math.max(kospiReturn, kosdaqReturn) <= 0 ? null : kospiReturn >= kosdaqReturn ? KOSPI : KOSDAQ
  };
}

function rebalance(account, target, series, index, cost) {
  if (account.symbol === target) return;
  if (account.shares > 0) {
    account.cash += account.shares * series[account.symbol][index].open * (1 - cost);
    account.shares = 0;
    account.symbol = null;
    account.sells++;
  }
  if (target) {
    const unitCost = series[target][index].open * (1 + cost);
    account.shares = Math.floor(account.cash / unitCost);
    if (account.shares > 0) {
      account.cash -= account.shares * unitCost;
      account.symbol = target;
      account.buys++;
    }
  }
}

// 월말 종가로 계산한 신호는 다음 달 첫 거래일 시가에만 체결한다.
// 평가 기간이 월중에 시작하면 전월 말 신호로 첫 거래일에 포트폴리오를 개시한다.
export function compareKrEtfs(series, { from, to, budget, cost = ONE_WAY_COST, distributions = [] }) {
  const days = series[KOSPI];
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(cost) || cost < 0 || cost >= 1) {
    throw new Error('예산과 거래비용을 확인하세요.');
  }
  if (!Array.isArray(days) || !days.length || series[KOSDAQ]?.length !== days.length)
    throw new Error('두 ETF의 거래일이 일치하지 않습니다.');
  for (let i = 0; i < days.length; i++) {
    const date = days[i].date;
    if (
      series[KOSDAQ][i].date !== date ||
      (i && (date <= days[i - 1].date || date > shiftDays(days[i - 1].date, 14)))
    ) {
      throw new Error('일봉의 거래일이 누락되었거나 중복되었습니다.');
    }
    for (const symbol of ETF_SYMBOLS) {
      const { open, close } = series[symbol][i];
      if (![open, close].every((value) => Number.isFinite(value) && value > 0))
        throw new Error('일봉 가격을 확인할 수 없습니다.');
    }
  }
  const first = days.findIndex((row) => row.date >= from);
  const last = days.findLastIndex((row) => row.date <= to);
  if (
    first < 1 ||
    last < first ||
    days[first].date > shiftDays(from, 12) ||
    days[last].date < shiftDays(to, -12)
  ) {
    throw new Error('선택한 기간의 일봉을 확인할 수 없습니다.');
  }
  let signalIndex = first - 1;
  while (signalIndex >= 0 && days[signalIndex].date.slice(0, 7) === days[first].date.slice(0, 7)) signalIndex--;
  if (signalIndex < SESSION_YEAR) throw new Error('첫 월말 신호 이전에 253거래일 이상의 일봉이 필요합니다.');
  let weeklyIndex = first - 1;
  while (weeklyIndex >= 0 && weekStart(days[weeklyIndex].date) === weekStart(days[first].date)) weeklyIndex--;
  const distributionDays = distributionSchedule(days, distributions);
  const weeklyWeights = {};
  let targets;
  const accounts = Object.fromEntries(
    RULES.map((rule) => [
      rule,
      {
        symbol: null,
        shares: 0,
        cash: budget,
        peak: budget,
        drawdown: 0,
        buys: 0,
        sells: 0,
        value: budget,
        dividends: 0,
        due: new Map(),
        gaps: [],
        priorFill: first - 1
      }
    ])
  );
  for (let i = first; i <= last; i++) {
    const rebalanceDay = i === first || days[i - 1].date.slice(0, 7) !== days[i].date.slice(0, 7);
    if (rebalanceDay) {
      if (i > first) signalIndex = i - 1;
      targets = monthlyTargets(series, signalIndex);
    }
    const weeklyDay = i === first || weekStart(days[i].date) !== weekStart(days[i - 1].date);
    if (weeklyDay) {
      if (i > first) weeklyIndex = i - 1;
      const past = days.slice(weeklyIndex - 5, weeklyIndex + 1);
      for (const rule of WEEKLY) weeklyWeights[rule] = weeklyWeight(rule, past);
    }
    const dailyWeight = dualTrendWeight(days.slice(i - 200, i));
    for (const rule of RULES) {
      const account = accounts[rule];
      const before = account.buys + account.sells;
      if (rule === 'coreTrend') resizeKospi(account, coreTrendWeight(dailyWeight), days[i].open, cost);
      else if (rule === 'dualTrend') resizeKospi(account, dailyWeight, days[i].open, cost);
      else if (WEEKLY.has(rule)) {
        if (weeklyDay) resizeKospi(account, weeklyWeights[rule], days[i].open, cost);
      } else if (rebalanceDay) rebalance(account, targets[rule], series, i, cost);
      if (account.buys + account.sells > before) {
        account.gaps.push(i - account.priorFill - 1);
        account.priorFill = i;
      }
      account.dividends += account.due.get(i) || 0;
      for (const event of distributionDays.get(i) || []) {
        if (account.symbol === event.symbol) {
          account.due.set(
            event.pay,
            (account.due.get(event.pay) || 0) + event.amount * account.shares * (1 - 0.154)
          );
        }
      }
      const marketValue = account.shares ? account.shares * series[account.symbol][i].close : 0;
      account.value = account.cash + marketValue * (1 - cost) + account.dividends;
      account.peak = Math.max(account.value, account.peak);
      account.drawdown = Math.max(account.drawdown, 1 - account.value / account.peak);
    }
  }
  const finalTrendWeight = dualTrendWeight(days.slice(last - 200, last));
  const finalWeights = { ...weeklyWeights, dualTrend: finalTrendWeight, coreTrend: coreTrendWeight(finalTrendWeight) };
  return {
    from: days[first].date,
    to: days[last].date,
    signalDate: days[signalIndex].date,
    sessions: last - first + 1,
    budget,
    cost,
    rules: RULES.map((rule) => {
      const a = accounts[rule];
      const gaps = [...a.gaps, last - a.priorFill].sort((x, y) => x - y);
      const daily = rule === 'dualTrend' || rule === 'coreTrend';
      const weight = finalWeights[rule] ?? Number(Boolean(targets[rule]));
      return {
        rule,
        target: daily || WEEKLY.has(rule) ? (weight > 0 ? KOSPI : null) : targets[rule],
        weight,
        signalDate: days[daily ? last - 1 : WEEKLY.has(rule) ? weeklyIndex : signalIndex].date,
        dividends: Math.round(a.dividends),
        maxIdle: gaps.at(-1),
        p90Idle: gaps[Math.ceil(0.9 * gaps.length) - 1],
        shares: a.shares,
        symbol: a.symbol,
        buys: a.buys,
        sells: a.sells,
        finalValue: Math.round(a.value),
        returnRate: a.value / budget - 1,
        maxDrawdown: a.drawdown
      };
    })
  };
}
