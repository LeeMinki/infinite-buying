// 해당 계좌에 같은 날짜의 매수·원매도·연결된 매도취소만 있고 이후 거래가 없는 경우만 처리한다.
// 주문번호는 다른 날 재사용될 수 있다. 정정/부분체결과 수동 거래가 섞인 건은 자동 종결하지 않는다.
export function hasUnfilledTargetHistory(rows, buy, target, day) {
  if (
    !Array.isArray(rows) ||
    rows.length !== 3 ||
    !buy?.kisOrderNo ||
    !target?.kisOrderNo ||
    buy.kisOrderNo === target.kisOrderNo
  )
    return false;
  const records = rows.map((row) => JSON.parse(row.responsePayloadMasked || 'null'));
  if (
    records.some(
      (r) =>
        !r ||
        r.pdno !== target.symbol ||
        r.ord_dt !== day ||
        !String(r.odno || '').trim() ||
        Number(r.ord_qty) !== target.quantity
    ) ||
    new Set(records.map((r) => r.odno)).size !== 3
  )
    return false;
  const buyRow = records.find((r) => r.odno === buy.kisOrderNo && r.sll_buy_dvsn_cd === '02');
  const sellRow = records.find((r) => r.odno === target.kisOrderNo && r.sll_buy_dvsn_cd === '01');
  const cancelRow = records.find((r) => r.orgn_odno === target.kisOrderNo && r.sll_buy_dvsn_cd === '01');
  const zero = (value) => /^0+$/.test(String(value).trim());
  const unfilled = (r) => r && zero(r.tot_ccld_qty) && zero(r.rmn_qty) && zero(r.rjct_qty);
  return Boolean(
    buyRow &&
    Number(buyRow.tot_ccld_qty) === buy.filledQuantity &&
    Number(buyRow.avg_prvs) === buy.averageFilledPrice &&
    zero(buyRow.rmn_qty) &&
    unfilled(sellRow) &&
    sellRow.ord_dvsn_cd === '00' &&
    sellRow.rsvn_ord_end_dt === '' &&
    unfilled(cancelRow) &&
    cancelRow.odno !== sellRow.odno &&
    String(cancelRow.sll_buy_dvsn_cd_name).trim() === '매도취소*'
  );
}
