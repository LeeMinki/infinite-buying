import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { HISTORY_START, loadEtfPrices, loadEtfDistributions, shiftDays } from '../src/services/krEtfPrices.js';
import { compareKrEtfs } from '../src/services/krEtfComparison.js';

// --prices는 두 종목별 [{date, open, close}] 배열이 담긴 KIS 원주가 JSON이다.
const { values } = parseArgs({
  options: {
    prices: { type: 'string' },
    distributions: { type: 'string' },
    'user-id': { type: 'string' },
    to: { type: 'string' }
  }
});
const to = values.to ?? '2026-12-02';
if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || !Number.isFinite(Date.parse(to)) || new Date(to).toISOString().slice(0, 10) !== to || to < '2019-02-01') {
  throw new Error('--to에 2019-02-01 이후의 날짜를 입력하세요.');
}
let series, distributions;
if (values.prices) {
  if (!values.distributions) throw new Error('--prices와 함께 --distributions FILE이 필요합니다.');
  series = JSON.parse(await fs.readFile(values.prices, 'utf8'));
  distributions = JSON.parse(await fs.readFile(values.distributions, 'utf8'));
} else {
  const userId = Number(values['user-id']);
  if (!Number.isSafeInteger(userId) || userId < 1)
    throw new Error('--prices FILE 또는 --user-id ID가 필요합니다.');
  const { KisMarketDataProvider } = await import('../src/market-data/KisMarketDataProvider.js');
  const provider = new KisMarketDataProvider(userId);
  distributions = await loadEtfDistributions(provider, HISTORY_START, to);
  series = await loadEtfPrices(
    (symbol, range) => provider.getDomesticDailyPrices(symbol, range),
    HISTORY_START,
    to
  );
}
const percent = (n) => Number((100 * n).toFixed(2));
const quarterStart = new Date(to.slice(0, 7) + '-01T00:00:00Z');
quarterStart.setUTCMonth(quarterStart.getUTCMonth() - 3);
const periods = [
  ['2019-02-01', '2021-12-31'],
  ['2022-01-01', '2023-12-31'],
  ['2024-01-01', to],
  ['2019-02-01', to],
  [to.slice(0, 4) + '-01-01', to],
  [quarterStart.toISOString().slice(0, 10), to],
  [shiftDays(to, -29), to]
].filter(([from]) => from >= '2019-02-01' && from <= to)
  .map(([from, end]) => [from, end > to ? to : end]);
for (const budget of [100000, 1000000]) {
  const summary = periods.map(([from, end]) => {
    const r = compareKrEtfs(series, { from, to: end, budget, distributions });
    return {
      from: r.from,
      to: r.to,
      budget,
      rules: r.rules.map((s) => [
        s.rule,
        percent(s.returnRate),
        percent(s.maxDrawdown),
        s.buys,
        s.sells,
        s.p90Idle,
        s.maxIdle
      ])
    };
  });
  console.log(JSON.stringify(summary));
}
const windows = [];
for (let month = new Date('2019-02-01T00:00:00Z'); ; month.setUTCMonth(month.getUTCMonth() + 1)) {
  const from = month.toISOString().slice(0, 10);
  const end = new Date(month);
  end.setUTCFullYear(end.getUTCFullYear() + 3);
  const last = shiftDays(end.toISOString().slice(0, 10), -1);
  if (last > to) break;
  windows.push(compareKrEtfs(series, { from, to: last, budget: 100000, distributions }).rules);
}
for (const index of windows[0]?.keys() ?? []) {
  const returns = windows.map((w) => w[index].returnRate).sort((a, b) => a - b);
  const mid = Math.floor(returns.length / 2);
  console.log(
    JSON.stringify({
      rule: windows[0][index].rule,
      windows: windows.length,
      positive: returns.filter((r) => r > 0).length,
      beatsHold: windows.filter((w) => w[index].returnRate > w[0].returnRate).length,
      worst: percent(returns[0]),
      median: percent((returns[mid] + returns[(returns.length - 1) >> 1]) / 2)
    })
  );
}
for (const cost of [0, 0.001, 0.0025]) {
  const r = compareKrEtfs(series, { from: '2019-02-01', to, budget: 100000, cost, distributions });
  console.log(
    JSON.stringify({ oneWayCostPct: percent(cost), returns: r.rules.map((s) => percent(s.returnRate)) })
  );
}
