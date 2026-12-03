import { env } from '../config/env.js';
import { KisMarketDataProvider } from '../market-data/KisMarketDataProvider.js';
import { getAuthContext } from './kisTokenManager.js';
import { runKisRequest } from './kisRequestQueue.js';

const MARKET_ERROR = 'KIS 계좌 정보를 조회하지 못했습니다. KIS 설정과 계좌 정보를 확인하세요.';
const ORDER_ERROR = 'KIS 주문 요청에 실패했습니다.';
const CONTINUATION = Symbol('kisContinuation');
const MAX_QUERY_PAGES = 100;

export class KisTradingService {
  constructor(userId, accountContext = null) {
    this.accountContext = accountContext;
    this.userId = userId;
    this.marketData = new KisMarketDataProvider(userId);
  }

  async getCurrentPrice(symbol, options = {}) {
    return this.marketData.getCurrentPrice(symbol, options);
  }

  async getBalance(symbol, options = {}) {
    const context = await this.requireAccountContext();
    const market = normalizeMarket(options.market, symbol);
    if (market === 'KR') return this.getDomesticBalance(context, symbol);
    return this.getOverseasBalance(context, symbol, options);
  }

  async getBuyingPower(symbol, options = {}) {
    const context = await this.requireAccountContext();
    const market = normalizeMarket(options.market, symbol);
    if (market === 'KR') return this.getDomesticBuyingPower(context, symbol, options);
    return this.getOverseasBuyingPower(context, symbol, options);
  }

  async getOpenOrders(symbol, options = {}) {
    const context = await this.requireAccountContext();
    const market = normalizeMarket(options.market, symbol);
    if (market === 'KR') return this.getDomesticOpenOrders(context, symbol);
    return this.getOverseasOpenOrders(context, symbol, options);
  }

  async getOrderHistory(symbol, options = {}) {
    const context = await this.requireAccountContext();
    const market = normalizeMarket(options.market, symbol);
    if (market === 'KR') return this.getDomesticOrderHistory(context, symbol, options);
    return this.getOverseasOrderHistory(context, symbol, options);
  }

  async getRealizedProfits(options = {}) {
    const context = await this.requireAccountContext();
    const market = normalizeMarket(options.market || 'KR', options.symbol || '');
    if (market !== 'KR') return [];
    return this.getDomesticRealizedProfits(context, options);
  }

  async placeBuyOrder(order) {
    assertGlobalLiveOrderEnabled();
    const context = await this.requireAccountContext();
    if (normalizeMarket(order.market, order.symbol) === 'KR') {
      return this.placeDomesticOrder(context, { ...order, side: 'BUY' });
    }
    return this.placeOverseasOrder(context, { ...order, side: 'BUY' });
  }

  async placeSellOrder(order) {
    assertGlobalLiveOrderEnabled();
    const context = await this.requireAccountContext();
    if (normalizeMarket(order.market, order.symbol) === 'KR') {
      return this.placeDomesticOrder(context, { ...order, side: 'SELL' });
    }
    return this.placeOverseasOrder(context, { ...order, side: 'SELL' });
  }

  async cancelOpenOrder(order) {
    assertGlobalLiveOrderEnabled();
    const context = await this.requireAccountContext();
    const market = normalizeMarket(order.market, order.symbol);
    if (market === 'KR') return this.cancelDomesticOrder(context, order);
    return this.cancelOverseasOrder(context, order);
  }

  async cancelDomesticOrder(context, order) {
    // KIS 국내 정정취소(TTTC0013U). RVSE_CNCL_DVSN_CD=02 = 취소, QTY_ALL_ORD_YN=Y = 잔량 전부 취소.
    if (!order.kisOrderNo) throw new Error('KIS 주문번호가 없어 취소할 수 없습니다.');
    const body = {
      CANO: context.accountNumber,
      ACNT_PRDT_CD: context.accountProductCode,
      KRX_FWDG_ORD_ORGNO: order.kisOriginalOrderNo || '',
      ORGN_ODNO: order.kisOrderNo,
      ORD_DVSN: '00',
      RVSE_CNCL_DVSN_CD: '02',
      ORD_QTY: String(Math.floor(Number(order.remainingQuantity ?? order.quantity ?? 0) || 0)),
      ORD_UNPR: '0',
      QTY_ALL_ORD_YN: 'Y'
    };
    return this.requestOrder('/uapi/domestic-stock/v1/trading/order-rvsecncl', {
      trId: 'TTTC0013U',
      context,
      body,
      order
    });
  }

  async cancelOverseasOrder(context, order) {
    // KIS 해외 정정취소(TTTT1004U). 미국 기준 OVRS_EXCG_CD 필요.
    if (!order.kisOrderNo) throw new Error('KIS 주문번호가 없어 취소할 수 없습니다.');
    const body = {
      CANO: context.accountNumber,
      ACNT_PRDT_CD: context.accountProductCode,
      OVRS_EXCG_CD: normalizeExchange(order.exchange),
      PDNO: order.symbol,
      ORGN_ODNO: order.kisOrderNo,
      RVSE_CNCL_DVSN_CD: '02',
      ORD_QTY: String(Number(order.remainingQuantity ?? order.quantity ?? 0) || 0),
      OVRS_ORD_UNPR: '0'
    };
    return this.requestOrder('/uapi/overseas-stock/v1/trading/order-rvsecncl', {
      trId: 'TTTT1004U',
      context,
      body,
      order
    });
  }

  async refreshOrder(order) {
    const rows = await this.getOrderHistory(order.symbol, {
      market: order.market,
      exchange: order.exchange,
      ...orderHistoryDateWindow(order)
    });
    const found = findOrderHistoryMatch(rows, order);
    if (!found) {
      const open = await this.getOpenOrders(order.symbol, { market: order.market, exchange: order.exchange });
      const openFound = open.find((row) => (
        order.kisOrderNo && row.orderNo === order.kisOrderNo
      ));
      return openFound || { status: 'UNKNOWN', responsePayloadMasked: maskPayload({ notFound: true }) };
    }
    return found;
  }

  async getDomesticSellableQuantity(symbol) {
    const context = await this.requireAccountContext();
    const data = await this.requestJson('/uapi/domestic-stock/v1/trading/inquire-psbl-sell', {
      method: 'GET', trId: 'TTTC8408R', context,
      query: { CANO: context.accountNumber, ACNT_PRDT_CD: context.accountProductCode, PDNO: symbol }
    });
    const row = data?.output;
    if (String(data?.rt_cd) !== '0' || row?.pdno?.trim() !== symbol
      || !/^\d+$/.test(String(row.cblc_qty).trim()) || !/^\d+$/.test(String(row.ord_psbl_qty).trim())) {
      throw queryError('종목의 잔고·매도가능수량을 확인할 수 없습니다.');
    }
    return { held: Number(row.cblc_qty), sellable: Number(row.ord_psbl_qty) };
  }

  async getDomesticBalance(context, symbol) {
    const data = await this.requestAllPages('/uapi/domestic-stock/v1/trading/inquire-balance', {
      method: 'GET',
      trId: 'TTTC8434R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        AFHR_FLPR_YN: 'N',
        OFL_YN: '',
        INQR_DVSN: '02',
        UNPR_DVSN: '01',
        FUND_STTL_ICLD_YN: 'N',
        FNCG_AMT_AUTO_RDPT_YN: 'N',
        PRCS_DVSN: '00',
        CTX_AREA_FK100: '',
        CTX_AREA_NK100: ''
      }
    });
    const rows = pickArray(data.output1 || data.output || data);
    const items = validatedBalanceRows(rows, 'KR').filter((row) => balanceSymbol(row, 'KR') === String(symbol).trim());
    const summary = Array.isArray(data.output2) ? data.output2[0] || {} : data.output2 || {};
    const quantity = items.reduce((sum, row) => sum + balanceQuantity(row, 'KR'), 0);
    const averagePrice = quantity > 0
      ? items.reduce((sum, row) => sum + balanceQuantity(row, 'KR') * num(row.pchs_avg_pric ?? row.avg_prvs), 0) / quantity : 0;
    return {
      symbol,
      market: 'KR',
      currency: 'KRW',
      quantity,
      averagePrice,
      evaluationAmount: items.reduce((sum, row) => sum + (num(row.evlu_amt) || balanceQuantity(row, 'KR') * num(row.prpr ?? row.stck_prpr)), 0),
      unrealizedProfit: items.reduce((sum, row) => sum + signedNum(row.evlu_pfls_amt), 0),
      unrealizedProfitRate: weightedBalanceRate(items, 'KR'),
      cashAvailable: num(summary.dnca_tot_amt ?? summary.prvs_rcdl_excc_amt),
      source: 'KIS'
    };
  }

  async getOverseasBalance(context, symbol, options = {}) {
    const data = await this.requestAllPages('/uapi/overseas-stock/v1/trading/inquire-balance', {
      method: 'GET',
      trId: 'TTTS3012R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        OVRS_EXCG_CD: normalizeExchange(options.exchange),
        TR_CRCY_CD: options.currency || 'USD',
        CTX_AREA_FK200: '',
        CTX_AREA_NK200: ''
      }
    });
    const rows = pickArray(data.output1 || data.output || data);
    const items = validatedBalanceRows(rows, 'US').filter((row) => balanceSymbol(row, 'US') === String(symbol).trim().toUpperCase());
    const summary = Array.isArray(data.output2) ? data.output2[0] || {} : data.output2 || {};
    const quantity = items.reduce((sum, row) => sum + balanceQuantity(row, 'US'), 0);
    const averagePrice = quantity > 0
      ? items.reduce((sum, row) => sum + balanceQuantity(row, 'US') * num(row.pchs_avg_pric ?? row.avg_unpr), 0) / quantity : 0;
    return {
      symbol,
      market: 'US',
      currency: 'USD',
      quantity,
      averagePrice,
      evaluationAmount: items.reduce((sum, row) => sum + (num(row.ovrs_stck_evlu_amt) || balanceQuantity(row, 'US') * num(row.now_pric2 ?? row.ovrs_now_pric1 ?? row.last)), 0),
      unrealizedProfit: items.reduce((sum, row) => sum + signedNum(row.frcr_evlu_pfls_amt ?? row.evlu_pfls_amt), 0),
      unrealizedProfitRate: weightedBalanceRate(items, 'US'),
      cashAvailable: num(summary.frcr_buy_psbl_amt1 ?? summary.tot_evlu_pfls_amt),
      source: 'KIS'
    };
  }

  async getDomesticBuyingPower(context, symbol, options = {}) {
    const data = await this.requestJson('/uapi/domestic-stock/v1/trading/inquire-psbl-order', {
      method: 'GET',
      trId: 'TTTC8908R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        PDNO: symbol,
        ORD_UNPR: String(Math.floor(Number(options.price || 0))),
        ORD_DVSN: '00',
        CMA_EVLU_AMT_ICLD_YN: 'N',
        OVRS_ICLD_YN: 'N'
      }
    });
    const row = data.output || data.output1 || data;
    // KIS 국내 매수가능금액 응답 필드:
    //   nrcvb_buy_amt / nrcvb_buy_qty : 미수없는매수금액·수량. 예수금 + 매도결제잔액(D+2 재사용금) 등을
    //                                    합산한, 신용 미수 없이 살 수 있는 실제 금액. 자동매매가 사용하기에 적합.
    //   ord_psbl_cash                : 주문가능현금. 즉시 출금 가능한 현금만 잡힌다.
    //   max_buy_amt / max_buy_qty    : 신용 미수까지 포함한 최대 매수가능금액. 미수는 사용하지 않으므로 보수적 fallback.
    return {
      symbol,
      market: 'KR',
      currency: 'KRW',
      nonCreditCash: num(row.nrcvb_buy_amt),
      nonCreditQuantity: num(row.nrcvb_buy_qty),
      cashAvailable: num(row.nrcvb_buy_amt ?? row.ord_psbl_cash ?? row.max_buy_amt),
      buyableQuantity: num(row.nrcvb_buy_qty ?? row.ord_psbl_qty ?? row.max_buy_qty),
      source: 'KIS'
    };
  }

  async getOverseasBuyingPower(context, symbol, options = {}) {
    const data = await this.requestJson('/uapi/overseas-stock/v1/trading/inquire-psamount', {
      method: 'GET',
      trId: 'TTTS3007R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        OVRS_EXCG_CD: normalizeExchange(options.exchange),
        OVRS_ORD_UNPR: String(Number(options.price || 0)),
        ITEM_CD: symbol
      }
    });
    const row = data.output || data.output1 || data;
    // KIS 응답 필드 의미:
    //   frcr_ord_psbl_amt1 / ovrs_ord_psbl_amt : 현재 외화 잔고 기준 매수가능금액 (USD 등).
    //                                            통합증거금 신청 계좌는 KRW가 환산되어 이미 포함됨.
    //   echm_af_ord_psbl_amt / _qty            : "지금 KRW를 환전한다면" 가능한 외화 금액/수량.
    //                                            통합증거금 미신청 계좌에서 KRW 잔고가 얼마나 도움이 될지를 알려준다.
    //   max_ord_psbl_qty                       : 두 자금 원천을 모두 고려한 최대 매수 가능 수량.
    //   exrt                                   : 적용 환율 (외화 1단위당 KRW).
    return {
      symbol,
      market: 'US',
      currency: 'USD',
      cashAvailable: num(row.frcr_ord_psbl_amt1 ?? row.ovrs_ord_psbl_amt ?? row.max_ord_psbl_amt),
      cashAvailableAfterFx: num(row.echm_af_ord_psbl_amt),
      buyableQuantity: num(row.max_ord_psbl_qty ?? row.ovrs_max_ord_psbl_qty),
      buyableQuantityAfterFx: num(row.echm_af_ord_psbl_qty),
      exchangeRate: num(row.exrt),
      source: 'KIS'
    };
  }

  async getDomesticOpenOrders(context, symbol) {
    const data = await this.requestAllPages('/uapi/domestic-stock/v1/trading/inquire-psbl-rvsecncl', {
      method: 'GET',
      trId: 'TTTC0084R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        INQR_DVSN_1: '0',
        INQR_DVSN_2: '0',
        CTX_AREA_FK100: '',
        CTX_AREA_NK100: ''
      }
    });
    const rows = Array.isArray(data.output1) ? data.output1 : data.output;
    if (rows.some((row) => !String(row?.pdno ?? '').trim() || !String(row?.odno ?? row?.ODNO ?? '').trim())) {
      throw queryError('국내 미체결 주문의 종목 또는 주문번호를 확인할 수 없습니다.');
    }
    return rows.filter((row) => !symbol || String(row.pdno).trim() === symbol)
      .map((row) => ({
        ...normalizeOrderRow(row, 'KR', 'KRW'),
        cancelableQuantity: /^\d+$/.test(String(row.psbl_qty).trim()) ? Number(row.psbl_qty) : null
      }));
  }

  async getOverseasOpenOrders(context, symbol, options = {}) {
    const data = await this.requestAllPages('/uapi/overseas-stock/v1/trading/inquire-nccs', {
      method: 'GET',
      trId: 'TTTS3018R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        OVRS_EXCG_CD: normalizeExchange(options.exchange),
        SORT_SQN: 'DS',
        CTX_AREA_FK200: '',
        CTX_AREA_NK200: ''
      }
    }, { continuation: 'cursor' });
    return pickArray(data.output || data.output1 || data)
      .filter((row) => !symbol || String(row.pdno || row.ovrs_pdno || '').trim().toUpperCase() === symbol.toUpperCase())
      .map((row) => normalizeOrderRow(row, 'US', 'USD'));
  }

  async getDomesticOrderHistory(context, symbol, options = {}) {
    // 공식 엑셀 주식일별주문체결조회: 최근 3개월 TTTC0081R, 이전 CTSC9215R.
    // ALL은 KRX/NXT/SOR 통합 조회이며 KRX와 다르다. 기존 호출의 기본값은 유지한다.
    const exchange = String(options.exchange || 'KRX').trim().toUpperCase();
    if (!['KRX', 'NXT', 'SOR', 'ALL'].includes(exchange)) {
      throw queryError('국내 주문 이력 조회 거래소가 올바르지 않습니다.');
    }
    const rows = [];
    for (const window of domesticHistoryWindows(options)) {
      const data = await this.requestAllPages('/uapi/domestic-stock/v1/trading/inquire-daily-ccld', {
        method: 'GET',
        trId: window.trId,
        context,
        query: {
          CANO: context.accountNumber,
          ACNT_PRDT_CD: context.accountProductCode,
          INQR_STRT_DT: window.startDate,
          INQR_END_DT: window.endDate,
          SLL_BUY_DVSN_CD: '00',
          INQR_DVSN: '00',
          PDNO: symbol || '',
          CCLD_DVSN: '00',
          ORD_GNO_BRNO: '',
          ODNO: '',
          INQR_DVSN_3: '00',
          INQR_DVSN_1: '',
          EXCG_ID_DVSN_CD: exchange,
          CTX_AREA_FK100: '',
          CTX_AREA_NK100: ''
        }
      });
      rows.push(...pickArray(data.output1 || data.output || data));
    }
    return rows.map((row) => normalizeOrderRow(row, 'KR', 'KRW'));
  }

  async getDomesticRealizedProfits(context, options = {}) {
    const startDate = normalizeCompactDate(options.startDate || options.fromDate) || todayCompact();
    const endDate = normalizeCompactDate(options.endDate || options.toDate) || startDate;
    const data = await this.requestAllPages('/uapi/domestic-stock/v1/trading/inquire-period-trade-profit', {
      method: 'GET',
      trId: 'TTTC8715R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        SORT_DVSN: '00',
        PDNO: options.symbol || '',
        INQR_STRT_DT: startDate,
        INQR_END_DT: endDate,
        CBLC_DVSN: '00',
        CTX_AREA_FK100: '',
        CTX_AREA_NK100: ''
      }
    });
    return pickArray(data.output1 || data.output || data).map(normalizeRealizedProfitRow);
  }

  async getOverseasOrderHistory(context, symbol, options = {}) {
    const startDate = normalizeCompactDate(options.startDate || options.fromDate) || todayCompact();
    const endDate = normalizeCompactDate(options.endDate || options.toDate) || startDate;
    const data = await this.requestAllPages('/uapi/overseas-stock/v1/trading/inquire-ccnl', {
      method: 'GET',
      trId: 'TTTS3035R',
      context,
      query: {
        CANO: context.accountNumber,
        ACNT_PRDT_CD: context.accountProductCode,
        PDNO: symbol,
        ORD_STRT_DT: startDate,
        ORD_END_DT: endDate,
        SLL_BUY_DVSN: '00',
        CCLD_NCCS_DVSN: '00',
        OVRS_EXCG_CD: normalizeExchange(options.exchange),
        SORT_SQN: 'DS',
        ORD_DT: '',
        ORD_GNO_BRNO: '',
        ODNO: '',
        CTX_AREA_FK200: '',
        CTX_AREA_NK200: ''
      }
    });
    return pickArray(data.output || data.output1 || data).map((row) => normalizeOrderRow(row, 'US', 'USD'));
  }

  async placeDomesticOrder(context, order) {
    // 국내 주문 구분: '00' 지정가, '01' 시장가. 시장가는 단가에 '0'.
    // 지정가는 KIS 호가 조회로 받은 실제 호가 단위에 맞춰야 APBK0506(호가단위 오류)이 안 난다.
    const isMarket = order.orderType === 'MARKET';
    let orderUnitPrice = '0';
    if (!isMarket) {
      let tick = 0;
      try {
        tick = Number((await this.marketData.getDomesticOrderbook(order.symbol)).tick) || 0;
      } catch (_) {
        // 호가 조회 실패 시 단위를 모른다. 정수로만 보내고, 거절되면 재시도가 처리한다.
      }
      orderUnitPrice = String(snapPriceToTick(order.orderPrice, tick, { roundUp: order.side === 'BUY' }));
      if (order.maxUnitPrice && Number(orderUnitPrice) > order.maxUnitPrice) {
        throw Object.assign(new Error('호가 보정 가격이 주문 한도를 초과했습니다.'), { orderOutcome: 'REJECTED' });
      }
    }
    const body = {
      CANO: context.accountNumber,
      ACNT_PRDT_CD: context.accountProductCode,
      PDNO: order.symbol,
      ORD_DVSN: isMarket ? '01' : '00',
      ORD_QTY: String(Math.floor(order.quantity)),
      ORD_UNPR: orderUnitPrice
    };
    return this.requestOrder('/uapi/domestic-stock/v1/trading/order-cash', {
      trId: order.side === 'BUY' ? 'TTTC0012U' : 'TTTC0011U',
      context,
      body,
      order
    });
  }

  async placeOverseasOrder(context, order) {
    const body = {
      CANO: context.accountNumber,
      ACNT_PRDT_CD: context.accountProductCode,
      OVRS_EXCG_CD: normalizeExchange(order.exchange),
      PDNO: order.symbol,
      ORD_DVSN: '00',
      ORD_QTY: String(Math.floor(Number(order.quantity) || 0)),
      // 큰수 매수 지정가(평단가 × 1.1 등)는 소수점이 길게 나온다. KIS 해외주식 주문은
      // 호가 소수 자릿수를 벗어난 단가를 거절하므로(주문단가 오류) 반드시 정규화한다.
      OVRS_ORD_UNPR: String(roundOverseasOrderPrice(order.orderPrice)),
      ORD_SVR_DVSN_CD: '0'
    };
    return this.requestOrder('/uapi/overseas-stock/v1/trading/order', {
      trId: order.side === 'BUY' ? 'TTTT1002U' : 'TTTT1006U',
      context,
      body,
      order
    });
  }

  async requestOrder(path, { trId, context, body, order }) {
    const data = await this.requestJson(path, {
      method: 'POST',
      trId,
      context,
      body,
      beforeSubmit: order.beforeSubmit
    });
    const row = findOrderResponseRow(data);
    const orderNo = String(row?.ODNO ?? row?.odno ?? row?.order_no ?? '').trim();
    // rt_cd=0이어도 주문번호가 없으면 실제 접수 여부를 조회할 식별자가 없다. ACCEPTED로
    // 확정하거나 같은 주문을 재전송하지 않고 UNKNOWN으로 멈춘다.
    if (!orderNo) {
      const error = new Error(`${ORDER_ERROR} (주문 접수 번호를 확인하지 못했습니다.)`);
      error.status = 502;
      error.orderOutcome = 'UNKNOWN';
      error.safePayload = maskPayload(data);
      throw error;
    }
    return {
      status: 'ACCEPTED',
      orderNo,
      originalOrderNo: String(row.KRX_FWDG_ORD_ORGNO ?? row.ord_orgno ?? '').trim() || null,
      requestPayloadMasked: maskPayload(body),
      responsePayloadMasked: maskPayload(data)
    };
  }

  async requireAccountContext() {
    const context = this.accountContext ?? await getAuthContext(this.userId);
    if (!context.accountNumber || !context.accountProductCode) {
      const error = new Error('KIS 계좌번호와 계좌 상품코드를 먼저 저장하세요.');
      error.status = 400;
      throw error;
    }
    return context;
  }

  async requestAllPages(path, options, { continuation = 'header' } = {}) {
    const fk = Object.keys(options.query).find((key) => /^CTX_AREA_FK\d+$/.test(key));
    const nk = Object.keys(options.query).find((key) => /^CTX_AREA_NK\d+$/.test(key));
    if (!fk || !nk) throw queryError('연속조회 검색 조건이 없습니다.');
    let query = { ...options.query };
    let trCont = '';
    let combined = null;
    let rowKey = null;
    const seen = new Set();
    for (let page = 0; page < MAX_QUERY_PAGES; page += 1) {
      const data = await this.requestJson(path, { ...options, query, trCont });
      if (String(data?.rt_cd ?? data?.rtCd ?? '') !== '0') {
        throw queryError('KIS 조회 성공 여부를 확인할 수 없습니다.');
      }
      if (isDocumentedEmptyOverseasHistory(data, options.trId)) data.output = [];
      const currentKey = ['output1', 'output'].find((key) => Array.isArray(data?.[key]));
      if (!currentKey || (rowKey && currentKey !== rowKey)) {
        throw queryError('조회 응답 목록이 없어 전체 결과를 확인할 수 없습니다.');
      }
      rowKey = currentKey;
      if (!combined) combined = { ...data, [rowKey]: [] };
      combined[rowKey].push(...data[rowKey]);
      const header = String(data[CONTINUATION] || '').trim().toUpperCase();
      const nextFk = data[fk.toLowerCase()] ?? data[fk];
      const nextNk = data[nk.toLowerCase()] ?? data[nk];
      if (typeof nextFk !== 'string' || typeof nextNk !== 'string') {
        throw queryError('연속조회 검색 키 응답이 없어 전체 결과를 확인할 수 없습니다.');
      }
      const hasNextKey = typeof nextNk === 'string' && nextNk.trim() !== '';
      if (!['', 'F', 'M', 'D', 'E'].includes(header)) {
        throw queryError('연속조회 응답 상태를 확인할 수 없습니다.');
      }
      // 해외 미체결 TTTS3018R는 문서상 tr_cont를 사용하지 않고 NK200으로 다음조회한다.
      const more = continuation === 'cursor' ? hasNextKey : ['F', 'M'].includes(header);
      if (!more) {
        if ((continuation === 'header' && !header && hasNextKey)
          || (['F', 'M'].includes(header) && !hasNextKey)) {
          throw queryError('연속조회 여부와 검색 키가 일치하지 않습니다.');
        }
        return combined;
      }
      if (typeof nextFk !== 'string' || !hasNextKey) {
        throw queryError('다음 페이지 검색 키가 없어 전체 결과를 확인할 수 없습니다.');
      }
      const cursor = JSON.stringify([nextFk.trim(), nextNk.trim()]);
      if (seen.has(cursor)) throw queryError('연속조회 검색 키가 반복되어 조회를 중단했습니다.');
      seen.add(cursor);
      query = { ...query, [fk]: nextFk, [nk]: nextNk };
      trCont = continuation === 'header' ? 'N' : '';
    }
    throw queryError('연속조회 페이지 한도를 넘어 전체 결과를 확인하지 못했습니다.');
  }

  async requestJson(path, options) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // 각 재시도도 시세와 공유하는 호출 예산을 사용한다. POST는 재시도하지 않는다.
        return await runKisRequest(options.context, () => this.requestJsonOnce(path, options));
      } catch (error) {
        if (options.method === 'POST' || !error.transient || attempt >= KIS_RETRY_BACKOFF_MS.length) throw error;
        await sleep(KIS_RETRY_BACKOFF_MS[attempt]);
      }
    }
  }

  async requestJsonOnce(path, { method, trId, context, query = null, body = null, trCont = '', beforeSubmit }) {
    const url = new URL(`${context.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value ?? '');
    }
    beforeSubmit?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.kisTimeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          authorization: `Bearer ${context.accessToken}`,
          appkey: context.appKey,
          appsecret: context.appSecret,
          tr_id: trId,
          custtype: 'P',
          ...(trCont ? { tr_cont: trCont } : {})
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      // 불완전 JSON을 {}로 바꾸면 잔고 0/미체결 없음으로 오인한다.
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw queryError('KIS 조회 응답 형식이 올바르지 않습니다.');
      }
      if (!response.ok || isFailureResponse(data)) {
        const baseMsg = method === 'POST' ? ORDER_ERROR : MARKET_ERROR;
        const detail = describeKisError(data, response.status);
        const transient = isTransientFailure(data, response.status);
        const error = new Error(detail ? `${baseMsg} (${detail})` : baseMsg);
        error.status = response.status >= 400 ? response.status : 502;
        error.transient = transient;
        error.safePayload = maskPayload(data);
        // HTTP 200의 비일시 업무 거절만 "미접수 확정"으로 분류한다. EGW/429/5xx는
        // gateway 경계에서 실제 접수 여부를 확정할 수 없으므로 UNKNOWN이어야 한다.
        if (method === 'POST') {
          error.orderOutcome = isConfirmedOrderRejection(data, response.status)
            ? 'REJECTED'
            : 'UNKNOWN';
        }
        throw error;
      }
      // 헤더를 기존 JSON API와 마스킹 payload에 노출하지 않고 페이지 수집기에 전달한다.
      Object.defineProperty(data, CONTINUATION, { value: response.headers?.get?.('tr_cont') || '' });
      return data;
    } catch (error) {
      if (error.status) {
        if (method === 'POST' && !error.orderOutcome) error.orderOutcome = 'UNKNOWN';
        throw error;
      }
      const wrapped = new Error(method === 'POST' ? ORDER_ERROR : MARKET_ERROR);
      wrapped.status = error.name === 'AbortError' ? 504 : 502;
      wrapped.transient = method !== 'POST';
      if (method === 'POST') wrapped.orderOutcome = 'UNKNOWN';
      throw wrapped;
    } finally {
      clearTimeout(timeout);
    }
  }
}

// 주문 취소 이력은 별도 주문번호를 갖고 originalOrderNo로 원주문을 가리킨다.
// 원주문 행이 아직 ACCEPTED/UNKNOWN이어도 취소확정 행이 있으면 CANCELED를 우선하되,
// 취소요청 REJECTED는 원주문의 체결/미체결 상태를 증명하지 않으므로 교차 매칭하지 않는다.
export function findOrderHistoryMatch(rows, order) {
  const list = Array.isArray(rows) ? rows : [];
  const orderNo = String(order?.kisOrderNo || order?.orderNo || '').trim();
  if (orderNo) {
    const direct = list.find((row) => String(row?.orderNo || '').trim() === orderNo);
    const canceled = list.find((row) => (
      String(row?.originalOrderNo || '').trim() === orderNo
      && row?.status === 'CANCELED'
    ));
    // 원주문 자체가 전량 체결됐다면 뒤따른 취소 행보다 체결 증거를 우선한다.
    if (direct?.status === 'FILLED') return direct;
    if (canceled) return mergeCanceledOrderRow(canceled, direct);
    if (direct) return direct;
  }
  // kisOriginalOrderNo에 저장된 KRX_FWDG_ORD_ORGNO/ord_orgno는 거래소 전송
  // 조직번호이지 주문 identity가 아니다. 이 값으로 이력 행을 교차 매칭하면 다른 주문을
  // 잘못 체결/취소로 확정할 수 있으므로 매칭에 사용하지 않는다.
  return null;
}

function mergeCanceledOrderRow(canceled, direct) {
  if (!direct) return canceled;
  // 별도 취소확정 행은 체결수량·평단을 0으로 돌려주는 경우가 있으므로 원주문에서
  // 이미 확인된 부분체결을 항상 병합한다. 수량이 같아도 direct 평단을 잃지 않는다.
  return {
    ...canceled,
    symbol: canceled.symbol || direct.symbol,
    filledQuantity: Math.max(
      Number(canceled.filledQuantity || 0),
      Number(direct.filledQuantity || 0)
    ),
    averageFilledPrice: Number(direct.averageFilledPrice || 0)
      || Number(canceled.averageFilledPrice || 0),
    remainingQuantity: 0
  };
}

const KIS_RETRY_BACKOFF_MS = [400, 900, 1800];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientFailure(data, status) {
  const code = String(data?.msg_cd ?? data?.rt_cd ?? '').trim();
  if (code === 'EGW00201') return true; // 초당 거래건수 초과
  if (code.startsWith('EGW')) return true; // KIS 게이트웨이 일시 오류 군
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  return false;
}

function isConfirmedOrderRejection(data, status) {
  if (!data || typeof data !== 'object') return false;
  if (status !== 200 || isTransientFailure(data, status)) return false;
  const resultCode = String(data.rt_cd ?? data.rtCd ?? '').trim();
  if (!resultCode || resultCode === '0') return false;
  const row = findOrderResponseRow(data);
  const orderNo = String(row.ODNO ?? row.odno ?? row.order_no ?? '').trim();
  return !orderNo;
}

function findOrderResponseRow(data) {
  const candidates = [data?.output, data?.output1, data];
  return candidates.find((row) => (
    row && typeof row === 'object'
    && String(row.ODNO ?? row.odno ?? row.order_no ?? '').trim()
  )) || candidates.find((row) => row && typeof row === 'object') || {};
}

// KIS 응답의 안전한 부분(rt_cd / msg_cd / msg1)을 사용자에게 보여줄 한 줄로 추린다.
// 비밀로 다뤄야 할 access_token, account_number 등은 응답 body의 다른 자리에 있다.
function describeKisError(data, httpStatus) {
  if (!data || typeof data !== 'object') return httpStatus ? `HTTP ${httpStatus}` : '';
  const code = String(data.msg_cd ?? data.rt_cd ?? '').trim();
  const message = String(data.msg1 ?? data.message ?? data.return_msg ?? '').trim();
  if (code && message) return `${code} ${message}`;
  if (message) return message;
  if (code) return `code=${code}`;
  if (httpStatus) return `HTTP ${httpStatus}`;
  return '';
}

export function maskPayload(payload) {
  if (!payload) return null;
  return JSON.stringify(maskValue(payload));
}

function maskValue(value) {
  if (Array.isArray(value)) return value.map(maskValue);
  if (!value || typeof value !== 'object') return value;
  const masked = {};
  for (const [key, val] of Object.entries(value)) {
    if (/appsecret|appkey|authorization|token|cano|acnt|account|ctx_area/i.test(key)) {
      masked[key] = '[MASKED]';
    } else {
      masked[key] = maskValue(val);
    }
  }
  return masked;
}

export function normalizeOrderRow(row, market, currency) {
  const orderedQuantity = num(row.ord_qty ?? row.ft_ord_qty ?? row.ovrs_ord_qty);
  const filledQuantity = num(row.tot_ccld_qty ?? row.ft_ccld_qty ?? row.ccld_qty);
  // 국내 inquire-daily-ccld는 잔여수량을 rmn_qty로 돌려준다. 미체결 조회(inquire-psbl-rvsecncl)는 nccs_qty.
  const remainingQuantity = num(row.nccs_qty ?? row.ft_nccs_qty ?? row.rmnd_qty ?? row.rmn_qty);
  const orderNo = String(row.odno ?? row.ODNO ?? '').trim() || null;
  const status = normalizeOrderStatus(row, {
    market,
    orderedQuantity,
    filledQuantity,
    remainingQuantity
  });
  return {
    orderNo,
    originalOrderNo: String(row.orgn_odno ?? row.KRX_FWDG_ORD_ORGNO ?? '').trim() || null,
    symbol: String(row.pdno ?? row.ovrs_pdno ?? '').trim(),
    market,
    currency,
    side: normalizeSide(row.sll_buy_dvsn_cd_name ?? row.sll_buy_dvsn_cd ?? row.sll_buy_dvsn),
    status,
    filledQuantity,
    remainingQuantity,
    averageFilledPrice: num(row.avg_prvs ?? row.ft_ccld_unpr3 ?? row.ccld_unpr),
    orderedQuantity,
    orderPrice: num(row.ord_unpr ?? row.ft_ord_unpr3),
    orderDate: String(row.ord_dt ?? '').trim() || null,
    orderTime: String(row.ord_tmd ?? '').trim() || null,
    exchange: String(row.excg_id_dvsn_cd ?? row.excg_id_dvsn_Cd ?? row.ovrs_excg_cd ?? '').trim() || null,
    responsePayloadMasked: maskPayload(row)
  };
}

function normalizeOrderStatus(row, {
  market,
  orderedQuantity,
  filledQuantity,
  remainingQuantity
}) {
  // KIS 로컬 문서(2026-05-12) 기준으로 주문 이력의 종결 사유 필드는 시장마다 다르다.
  // - 국내 주식일별주문체결조회(TTTC0081R): cncl_yn, cnc/cncl_cfrm_qty, rjct_qty
  // - 해외 주식 주문체결내역(TTTS3035R): rvse_cncl_dvsn(02=취소),
  //   prcs_stat_name(완료/거부/전송), rjct_rson, rjct_rson_name
  // 주문수량만 있고 체결·잔량이 모두 0인 행은 취소/거부일 수 있으므로 절대 FILLED로 추정하지 않는다.
  const rejected = isRejectedOrderRow(row, market);
  const canceled = isCanceledOrderRow(row, market);
  if (remainingQuantity > 0) {
    // 종결 표식과 잔량이 동시에 오는 모순 응답은 terminal로 풀지 않는다. UNKNOWN은
    // 미체결 안전 검사에서 blocking 상태라 다음 조회로 확인할 수 있다.
    if (rejected || canceled) return 'UNKNOWN';
    return filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'ACCEPTED';
  }
  if (rejected) return 'REJECTED';
  // 일부 체결 후 잔량 취소도 주문 자체는 더 이상 살아 있지 않다. 체결수량은 별도로 보존한다.
  if (canceled) {
    // 해외 rvse_cncl_dvsn=02는 취소 "행"이라는 뜻이고, prcs_stat_name='전송'이면
    // 아직 처리 중이다. 완료 증거 없이 terminal CANCELED로 풀지 않는다.
    if (market !== 'KR' && !/완료|COMPLETE|COMPLETED/.test(textValue(row.prcs_stat_name))) {
      return 'UNKNOWN';
    }
    return 'CANCELED';
  }
  if (filledQuantity > 0) {
    // 주문수량보다 적게 체결됐는데 잔량·취소 사유가 모두 0이면 전량체결 근거가 없다.
    // FILLED로 닫으면 남은 수량의 재확인/청산을 막으므로 UNKNOWN으로 보수적으로 유지한다.
    if (orderedQuantity > 0 && filledQuantity < orderedQuantity) return 'UNKNOWN';
    return 'FILLED';
  }

  // orderedQuantity > 0 이어도 체결 근거가 없다. KIS가 명시적인 취소/거부 필드를 주지 않은
  // 모호한 종결 행은 UNKNOWN으로 두어 상위 주문 상태 머신이 재조회하도록 fail-closed 한다.
  return 'UNKNOWN';
}

function isRejectedOrderRow(row, market) {
  if (market === 'KR') {
    return num(row.rjct_qty) > 0;
  }
  const processStatus = textValue(row.prcs_stat_name);
  return hasMeaningfulText(row.rjct_rson)
    || hasMeaningfulText(row.rjct_rson_name)
    || /거부|REJECT/.test(processStatus);
}

function isCanceledOrderRow(row, market) {
  if (market === 'KR') {
    const canceledFlag = textValue(row.cncl_yn);
    const canceledQuantity = num(row.cnc_cfrm_qty ?? row.cncl_cfrm_qty);
    return canceledQuantity > 0 || /^(Y|1|TRUE|예|취소)$/.test(canceledFlag);
  }
  const cancelCode = textValue(row.rvse_cncl_dvsn ?? row.rvse_cncl_dvsn_cd);
  const cancelName = textValue(row.rvse_cncl_dvsn_name ?? row.rvse_cncl_dvsn_cd_name);
  return cancelCode === '02' || /취소|CANCEL/.test(cancelName);
}

function textValue(value) {
  return String(value ?? '').trim().toUpperCase();
}

function hasMeaningfulText(value) {
  const text = textValue(value);
  return text !== '' && !/^0+(?:\.0+)?$/.test(text);
}

function assertGlobalLiveOrderEnabled() {
  if (env.enableLiveOrder === 'true') return;
  const error = new Error('전역 실주문 실행 설정이 꺼져 있어 KIS 주문 요청을 차단했습니다.');
  error.status = 503;
  throw error;
}

function normalizeRealizedProfitRow(row) {
  return {
    tradeDate: String(row.trad_dt ?? row.tr_dt ?? '').trim() || null,
    symbol: String(row.pdno ?? row.prdt_code ?? '').trim(),
    symbolName: String(row.prdt_name ?? row.prdt_name1 ?? '').trim() || null,
    buyQuantity: signedNum(row.buy_qty),
    buyAmount: signedNum(row.buy_amt),
    sellPrice: signedNum(row.sll_pric),
    sellQuantity: signedNum(row.sll_qty),
    sellAmount: signedNum(row.sll_amt),
    realizedProfitAmount: signedNum(row.rlzt_pfls),
    realizedProfitRate: normalizeSignedRate(row.pfls_rt),
    feeAmount: signedNum(row.fee),
    taxAmount: signedNum(row.tl_tax),
    responsePayloadMasked: maskPayload(row)
  };
}

function normalizeSide(value) {
  const text = String(value || '').toUpperCase();
  if (text.includes('SELL') || text.includes('매도') || text === '01') return 'SELL';
  return 'BUY';
}

function isFailureResponse(data) {
  const rtCd = data?.rt_cd ?? data?.rtCd;
  return String(rtCd ?? '') !== '0';
}

function balanceSymbol(row, market) {
  const value = market === 'KR' ? row?.pdno ?? row?.prdt_code : row?.ovrs_pdno ?? row?.pdno;
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function balanceQuantity(row, market) {
  const value = market === 'KR' ? row?.hldg_qty ?? row?.qty : row?.ovrs_cblc_qty ?? row?.hldg_qty ?? row?.qty;
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '') return NaN;
  return Number(String(value).replaceAll(',', ''));
}

function validatedBalanceRows(rows, market) {
  const valid = [];
  for (const row of rows) {
    // 공식 해외 잔고 예시에 모든 필드가 공백/0인 빈 종목 행이 포함된다.
    // 종목 필드 누락이나 양수·불명 수량을 가진 행까지 빈 잔고로 치환하지 않는다.
    if (market === 'US' && row?.ovrs_pdno === '' && balanceQuantity(row, market) === 0
      && Object.values(row).every(isBlankOrZero)) continue;
    const quantity = balanceQuantity(row, market);
    if (!balanceSymbol(row, market) || !Number.isFinite(quantity) || quantity < 0) {
      throw queryError('잔고의 종목 또는 수량을 확인할 수 없어 조회를 중단했습니다.');
    }
    valid.push(row);
  }
  return valid;
}

function weightedBalanceRate(rows, market) {
  let cost = 0;
  let weightedRate = 0;
  for (const row of rows) {
    const amount = balanceQuantity(row, market) * num(row.pchs_avg_pric ?? row.avg_prvs ?? row.avg_unpr);
    cost += amount;
    weightedRate += amount * normalizeSignedRate(row.evlu_pfls_rt);
  }
  return cost > 0 ? weightedRate / cost : 0;
}

function isBlankOrZero(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const text = String(value).trim();
  return text === '' || (/^[+-]?0+(?:\.0+)?$/.test(text));
}

function isDocumentedEmptyOverseasHistory(data, trId) {
  // 공식 해외주식 주문체결내역 예시: 조회없음 KIOK0560은 output을 객체로 반환한다.
  const row = data?.output;
  if (trId !== 'TTTS3035R' || data.msg_cd !== 'KIOK0560'
    || !row || typeof row !== 'object' || Array.isArray(row)) return false;
  return ['odno', 'orgn_odno', 'pdno', 'ord_dt', 'ord_tmd'].every((key) => typeof row[key] === 'string' && row[key].trim() === '')
    && ['ft_ord_qty', 'ft_ccld_qty', 'nccs_qty', 'ft_ord_unpr3', 'ft_ccld_unpr3', 'ft_ccld_amt3'].every((key) => (
      (typeof row[key] === 'string' || typeof row[key] === 'number')
      && String(row[key]).trim() !== '' && isBlankOrZero(row[key])
    ));
}

function pickArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) return child;
    }
  }
  return [];
}

function normalizeMarket(value, symbol) {
  const market = String(value || '').trim().toUpperCase();
  if (market === 'KR' || market === 'KOSPI' || market === 'KOSDAQ') return 'KR';
  if (market === 'US') return 'US';
  return /^\d{6}$/.test(String(symbol || '')) ? 'KR' : 'US';
}

// KIS 거래소 코드는 시세 조회용(NAS/NYS/AMS)과 거래 API용(NASD/NYSE/AMEX)이 다르다.
// 종목 검색은 시세용 코드를 주므로, 주문·잔고·매수가능금액 같은 거래 API에 쓰기 전에
// 거래용 코드로 변환해야 한다. 변환하지 않으면 KIS가 "상품이 없습니다"(APBN0746)로 거절한다.
const TRADING_EXCHANGE_CODES = {
  NAS: 'NASD',
  NASD: 'NASD',
  NASDAQ: 'NASD',
  NYS: 'NYSE',
  NYSE: 'NYSE',
  AMS: 'AMEX',
  AMX: 'AMEX',
  AMEX: 'AMEX'
};

export function normalizeExchange(value) {
  const raw = String(value || '').trim().toUpperCase();
  return TRADING_EXCHANGE_CODES[raw] || raw || 'NASD';
}

// 주문 단가를 KIS 호가 조회로 받은 실제 호가 단위(tick)에 맞춘다.
// 평단가 × (1+여유율) 같은 계산값은 호가 단위에서 벗어나 APBK0506(호가단위 오류)으로 거절된다.
// 호가 단위는 KIS 호가 데이터에서 받아오므로 가격대 표를 코드에 두지 않는다.
// 매수는 올림(체결가 이상 유지), 매도는 내림. tick을 모르면(호가 조회 실패) 정수로만 보낸다.
export function snapPriceToTick(value, tick, { roundUp = false } = {}) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) return 0;
  const unit = Number(tick);
  if (!Number.isFinite(unit) || unit <= 0) return Math.round(price);
  const steps = roundUp ? Math.ceil(price / unit) : Math.floor(price / unit);
  return steps * unit;
}

// KIS 해외주식 주문 단가를 호가 소수 자릿수에 맞춰 정규화한다.
// 미국 주식 호가 단위: 1달러 이상은 0.01, 1달러 미만은 0.0001.
// 계산식으로 나온 긴 소수(예: 평단가 × 1.1 = 60.50000000001)를 그대로 보내면
// KIS가 주문단가 오류로 거절하므로, 주문 직전에 반드시 반올림한다.
export function roundOverseasOrderPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) return 0;
  const decimals = price >= 1 ? 2 : 4;
  return Number(price.toFixed(decimals));
}

function num(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function signedNum(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function normalizeSignedRate(value) {
  const n = signedNum(value);
  // KIS *_rt fields are percentage values even when their absolute value is below 1
  // (for example -0.42629179 means -0.42629179%, not -42.629179%).
  return n / 100;
}

function todayCompact() {
  return new Date().toISOString().slice(0, 10).replaceAll('-', '');
}

function queryError(message, status = 502) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function domesticHistoryWindows(options = {}, now = new Date()) {
  const today = compactDateInTimeZone(now, 'Asia/Seoul');
  const startDate = historyDate(options.startDate || options.fromDate, today);
  const endDate = historyDate(options.endDate || options.toDate, startDate);
  if (startDate > endDate) throw queryError('주문 조회 시작일이 종료일보다 늦습니다.', 400);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(4, 6)) - 1;
  const day = Number(today.slice(6, 8));
  const first = new Date(Date.UTC(year, month - 3, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, lastDay));
  const boundary = first.toISOString().slice(0, 10).replaceAll('-', '');
  const previous = addDays(first, -1).toISOString().slice(0, 10).replaceAll('-', '');
  const windows = [];
  if (startDate < boundary) windows.push({
    trId: 'CTSC9215R', startDate, endDate: endDate < boundary ? endDate : previous
  });
  if (endDate >= boundary) windows.push({
    trId: 'TTTC0081R', startDate: startDate < boundary ? boundary : startDate, endDate
  });
  return windows;
}

function historyDate(value, fallback) {
  if (value == null || value === '') return fallback;
  const compact = normalizeCompactDate(value);
  const parsed = compact && new Date(`${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T00:00:00Z`);
  if (!parsed || Number.isNaN(parsed.getTime())
    || parsed.toISOString().slice(0, 10).replaceAll('-', '') !== compact) {
    throw queryError('주문 조회 날짜가 올바르지 않습니다.', 400);
  }
  return compact;
}

function normalizeCompactDate(value) {
  const text = String(value || '').trim().replaceAll('-', '');
  return /^\d{8}$/.test(text) ? text : null;
}

function orderHistoryDateWindow(order) {
  const raw = String(order?.createdAt || order?.created_at || '').trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const base = normalized ? new Date(normalized) : new Date();
  const date = Number.isNaN(base.getTime()) ? new Date() : base;
  return {
    startDate: compactDateInTimeZone(addDays(date, -1), 'Asia/Seoul'),
    endDate: compactDateInTimeZone(addDays(date, 1), 'Asia/Seoul')
  };
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function compactDateInTimeZone(date, timeZone) {
  const parts = {};
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return `${parts.year}${parts.month}${parts.day}`;
}
