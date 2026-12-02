// FHKST03010100은 한 번에 최대 100행이다. 조회창을 90일로 나누면 달력상 상한도 100행 미만이다.
export const ETF_SYMBOLS = ['278530', '229200'];
export const HISTORY_START = '2017-12-01';

export function shiftDays(date, days) {
  const value = new Date(date + 'T00:00:00Z');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export async function loadEtfPrices(getBars, from, to) {
  const market = {};
  for (const symbol of ETF_SYMBOLS) {
    const rows = [];
    // 마지막 구간이 주말 이틀만 남는 것을 피하도록 조회창을 고르게 나눈다.
    const span = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const windows = Math.ceil(span / 90);
    for (let i = 0; i < windows; i++) {
      const start = shiftDays(from, Math.floor((span * i) / windows));
      const end = shiftDays(from, Math.floor((span * (i + 1)) / windows) - 1);
      const batch = await getBars(symbol, { from: start, to: end });
      for (const row of batch) {
        if (row.date >= start && row.date <= end) rows.push({ date: row.date, open: row.open, close: row.close });
      }
    }
    market[symbol] = rows.sort((left, right) => left.date.localeCompare(right.date));
  }
  return market;
}

export async function loadEtfDistributions(provider, from, to) {
  const events = [];
  for (const symbol of ETF_SYMBOLS) {
    for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
      const start = [from, year + '-01-01'].sort().at(-1).replaceAll('-', '');
      const end = [to, year + '-12-31'].sort()[0].replaceAll('-', '');
      const result = await provider.requestJson('/uapi/domestic-stock/v1/ksdinfo/dividend', {
        trId: 'HHKDB669102C0',
        query: { CTS: '', GB1: '0', F_DT: start, T_DT: end, SHT_CD: symbol, HIGH_GB: '' }
      });
      if (String(result.rt_cd) !== '0' || !Array.isArray(result.output1))
        throw new Error('ETF 분배금 일정을 확인할 수 없습니다.');
      for (const row of result.output1) {
        if (row.sht_cd !== symbol) continue;
        const amount = Number(row.per_sto_divi_amt);
        if (
          !/^\d{8}$/.test(row.record_date) ||
          !/^\d{4}\/\d{2}\/\d{2}$/.test(row.divi_pay_dt) ||
          !Number.isFinite(amount) ||
          amount < 0
        )
          throw new Error('ETF 분배금 지급 정보를 확인할 수 없습니다.');
        events.push({
          symbol,
          record: row.record_date.replace(/^(....)(..)(..)$/, '$1-$2-$3'),
          paid: row.divi_pay_dt.replaceAll('/', '-'),
          amount
        });
      }
    }
  }
  return events;
}
