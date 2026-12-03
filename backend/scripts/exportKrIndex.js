import { parseArgs } from 'node:util';
import { KisMarketDataProvider } from '../src/market-data/KisMarketDataProvider.js';
import { shiftDays } from '../src/services/krEtfPrices.js';

const { values } = parseArgs({
  options: {
    'user-id': { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' }
  }
});
const userId = Number(values['user-id']);
const { from, to } = values;
const validDate = (day) =>
  typeof day === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  new Date(day).toISOString().slice(0, 10) === day;
if (!Number.isSafeInteger(userId) || userId < 1 || !validDate(from) || !validDate(to) || from > to) {
  throw new Error('--user-id ID --from YYYY-MM-DD --to YYYY-MM-DD 형식으로 입력하세요.');
}
const provider = new KisMarketDataProvider(userId);
const bars = [];
for (let start = from; start <= to; start = shiftDays(start, 63)) {
  const end = [to, shiftDays(start, 62)].sort()[0];
  const result = await provider.requestJson(
    '/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice',
    {
      trId: 'FHKUP03500100',
      query: {
        FID_COND_MRKT_DIV_CODE: 'U',
        FID_INPUT_ISCD: '0001',
        FID_PERIOD_DIV_CODE: 'D',
        FID_INPUT_DATE_1: start.replaceAll('-', ''),
        FID_INPUT_DATE_2: end.replaceAll('-', '')
      }
    }
  );
  if (String(result.rt_cd) !== '0' || !Array.isArray(result.output2))
    throw new Error('KIS 지수 일봉 조회 실패');
  for (const raw of result.output2) {
    if (!raw.stck_bsop_date?.trim()) continue;
    const date = raw.stck_bsop_date.replace(/^(....)(..)(..)$/, '$1-$2-$3');
    if (!validDate(date)) throw new Error('KIS 일봉 일자 확인 필요');
    if (date < start || date > end) continue;
    const open = Number(raw.bstp_nmix_oprc),
      close = Number(raw.bstp_nmix_prpr);
    const high = Number(raw.bstp_nmix_hgpr),
      low = Number(raw.bstp_nmix_lwpr);
    if (
      ![open, close, high, low].every(Number.isFinite) ||
      !(low > 0 && low <= Math.min(open, close) && high >= Math.max(open, close))
    ) {
      throw new Error('KIS 지수 가격 확인 필요');
    }
    bars.push({ date, open, high, low, close });
  }
}
bars.sort((a, b) => a.date.localeCompare(b.date));
if (!bars.length || new Set(bars.map((b) => b.date)).size !== bars.length)
  throw new Error('지수 거래일 확인 필요');
console.log(JSON.stringify({ '0001': bars }));
