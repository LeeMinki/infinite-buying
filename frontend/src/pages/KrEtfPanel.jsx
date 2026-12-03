import { orderStatusLabel } from '../orderStatusLabel.js';
import React, { useEffect, useState } from 'react';
import { compareKrEtfs, getKrEtfPlan, setKrEtfPlan } from '../api/client.js';

const ruleNames = {
  trend: '200일 추세',
  rotation: '월간 상대강도',
  weeklyMomentum: '주간 모멘텀',
  weeklyReversal: '주간 반전',
  weeklyTilt: '주간 비중 조절',
  dualTrend: '일간 복합 추세',
  coreTrend: '지수 50% + 일간 추세'
};
const targetNames = { 278530: 'KODEX 200TR', 229200: 'KODEX 코스닥150' };
const pct = (value) => (100 * value).toFixed(2) + '%';

export function KrEtfPanel() {
  const [plan, setPlan] = useState(null);
  const [budget, setBudget] = useState('100000');
  const [to, setTo] = useState(() => new Date(Date.now() + 9 * 3600000 - 86400000).toISOString().slice(0, 10));
  const [rule, setRule] = useState('');
  const [from, setFrom] = useState(() => to.slice(0, 4) + '-01-01');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    getKrEtfPlan()
      .then((data) => {
        if (active) {
          setPlan(data);
          setRule(data.rule === 'coreTrend' && !data.enabled ? '' : data.rule || '');
          setBudget(String(data.budget));
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);
  async function run(action) {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel section">
      <h3>국내 지수 ETF</h3>
      <p>
        일간 복합 추세와 주간 모멘텀으로 KODEX 200TR의 보유 수량을 조절합니다. 먼저 올해 수익률, 최대낙폭, 무체결 기간을 비교하세요.
      </p>
      <div className="mode-form">
        <label>
          운용 원금 (원)
          <input type="number" min="1" step="1" value={budget} onChange={(e) => setBudget(e.target.value)} />
        </label>
        <label>
          비교 시작일
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          비교 종료일
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(async () => setResult(await compareKrEtfs({ from, to, budget })))}
        >
          과거 성과 비교
        </button>
      </div>
      {result && (
        <div className="table-wrap">
          <p>
            {result.from} ~ {result.to} · 원금 {result.budget.toLocaleString()}원 · 편도 비용 {pct(result.cost)}{' '}
            · KIS 분배금에서 15.4% 공제 · 현금 이자 제외
          </p>
          <p>비교 기준 · KODEX 200TR 단순 보유 {pct(result.rules.find((r) => r.rule === 'hold').returnRate)}</p>
          <table>
            <thead>
              <tr>
                <th>비교 방식</th>
                <th>신규 실운용</th>
                <th>누적수익률</th>
                <th>최대낙폭</th>
                <th>매수 / 매도</th>
                <th>무체결 거래일 (90백분위 / 최장)</th>
                <th>기간 말 목표</th>
              </tr>
            </thead>
            <tbody>
              {result.rules
                .filter((r) => r.rule !== 'hold')
                .map((r) => (
                  <tr key={r.rule}>
                    <td>{ruleNames[r.rule]}</td>
                    <td>{['dualTrend', 'weeklyMomentum'].includes(r.rule) ? '선택 가능' : '비교 전용'}</td>
                    <td>{pct(r.returnRate)}</td>
                    <td>{pct(r.maxDrawdown)}</td>
                    <td>
                      {r.buys} / {r.sells}
                    </td>
                    <td>
                      {r.p90Idle} / {r.maxIdle}일
                    </td>
                    <td>
                      {targetNames[r.target] || '현금'} {r.weight > 0 && pct(r.weight)}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          <p className="helper">
            모의 체결은 신호 확정 뒤 첫 거래일 시가로 계산합니다. 거래 공백에는 시작·종료 구간을 포함합니다.
            월간 상대강도는 KODEX 200TR과 KODEX 코스닥150의 252거래일 수익률을 비교합니다.
          </p>
        </div>
      )}
      <details>
        <summary>2026년 국내 전략 검증 결과</summary>
        <p>6월 22일~11월 25일 코스피는 종가 기준 48.46% 하락했습니다. 고점 다음 거래일에 10만 원으로 시작한 지수 50% 상시 편입 모형은 저점까지 35.27% 손실을 기록해 신규 운용 선택에서 제외했습니다.</p>
        <p>12월 1일까지 검증한 개별주 매매 규칙 5개는 모두 연구용입니다. <a href="https://github.com/LeeMinki/infinite-buying/blob/main/docs/kr-stock-regimes-2026.md" target="_blank" rel="noreferrer">기간별 손익·거래비용·무체결 기간 보기</a></p>
      </details>
      <h3>ETF 자동매매</h3>
      <label>
        운용 방식{' '}
        <select disabled={busy || plan?.enabled} value={rule} onChange={(e) => setRule(e.target.value)}>
          <option value="" disabled>
            운용 방식 선택
          </option>
          {plan?.enabled && plan.rule === 'coreTrend' && (
            <option value="coreTrend">지수 50% + 일간 추세 (기존 설정)</option>
          )}
          <option value="dualTrend">일간 복합 추세</option>
          <option value="weeklyMomentum">주간 모멘텀</option>
        </select>
      </label>
      {rule && (
        <p>
          {rule === 'weeklyMomentum'
            ? '매주 직전 주의 마지막 종가가 5거래일 전보다 높으면 ETF를 보유하고, 그 이하면 현금을 보유합니다.'
            : '매 거래일 전일 종가를 200일 평균과 5거래일 전 종가에 각각 비교합니다. ' +
              (rule === 'coreTrend'
                ? '기본 ETF 비중 50%에 충족한 조건 하나당 25%씩 더합니다.'
                : '충족한 조건 하나당 ETF 비중을 50%로 잡습니다.')}
        </p>
      )}
      <p>
        목표와 보유 수량의 차이만 최우선 매도호가로 매수하거나 시장가로 매도합니다. 실행 중에는 기존 국내 랭킹의
        신규 매수를 보류합니다. ETF를 중지하면 보유분은 계좌에 남습니다.
      </p>
      {plan && (
        <>
          <p>
            {plan.enabled ? '실행 중' : '중지'} · 등록 원금 {plan.budget.toLocaleString()}원{' '}
            {plan.note && ' · ' + plan.note}
          </p>
          {plan.lastCheck && (
            <p className="helper">
              최근 평가 {new Date(plan.lastCheck).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} · 최근
              체결 {plan.lastFill || '기록 없음'}
            </p>
          )}
          <button
            type="button"
            disabled={busy || (!plan.enabled && !rule)}
            onClick={() =>
              run(async () => {
                const updated = await setKrEtfPlan({ enabled: !plan.enabled, budget, rule });
                setPlan(updated);
                if (!updated.enabled && updated.rule === 'coreTrend') setRule('');
              })
            }
          >
            {plan.enabled ? 'ETF 실주문 중지' : '이 원금으로 ETF 실주문 시작'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() => run(async () => setPlan(await getKrEtfPlan()))}
          >
            상태 새로고침
          </button>
          {plan.reviews.length > 0 && (
            <details>
              <summary>최근 자동 평가</summary>
              <ul>
                {plan.reviews.map((row) => (
                  <li key={row.trade_date}>
                    {row.trade_date} · {row.note}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {plan.orders.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>거래일</th>
                  <th>주문</th>
                  <th>체결 / 주문량</th>
                  <th>평균 체결가</th>
                  <th>상태</th>
                </tr>
              </thead>
              <tbody>
                {plan.orders.map((o) => (
                  <tr key={o.trade_date}>
                    <td>{o.trade_date}</td>
                    <td>{o.side === 'BUY' ? '매수' : '매도'}</td>
                    <td>
                      {o.filled} / {o.quantity}
                    </td>
                    <td>{o.average ? o.average.toLocaleString() + '원' : '—'}</td>
                    <td>
                      {orderStatusLabel(o.status)}
                      {o.note && ' · ' + o.note}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
