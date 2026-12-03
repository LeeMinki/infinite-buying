# 제품 개요

## 한 줄 요약

KIS를 연결해 국내 랭킹·지수 ETF와 미국장 랭킹을 운용하고 라오어를 백테스트하는 사용자별 웹앱이다. 2026년 급등락 자료로 평가한 개별주 규칙 5개는 연구 단계다. [검증 결과](../../docs/kr-stock-regimes-2026.md)

## 사용자 시나리오

1. 로그인 후 KIS 설정에서 본인의 API 키와 계좌를 등록한다.
2. 대시보드에서 전략별 실행 상태와 최근 주문을 확인한다.
3. 자동매매의 한국 랭킹 탭에서 진입 구간·예산·청산 조건을 설정하거나 국내 지수 ETF 탭에서 올해 모의 성과와 거래 공백을 비교한다.
4. ETF는 미선택 상태에서 원금과 일간 복합 추세 또는 주간 모멘텀을 지정하고 별도로 시작한다. 그동안 한국 랭킹은 신규 실매수를 보류하고 기존 보유분·주문을 관리한다.
5. ETF의 무거래 사유는 최근 자동 평가, 랭킹 실거래는 판단 로그와 주문 이력에서 확인한다.

## 핵심 가치

- **분리된 실행 흐름**: 라오어 백테스트는 과거 일봉 기준으로 검증하고, 자동매매는 국내 ETF·한국 랭킹·미국 랭킹·라오어 전략을 현재가와 KIS 주문 기준으로 운용한다.
- **사용자별 자원 격리**: 모든 도메인 테이블에 `user_id`가 있고, 모든 보호 API는 세션의 `userId` 기준으로만 조회/수정/삭제한다.
- **사용자별 KIS 자격증명**: App Key / Secret / access token / 계좌번호는 사용자별로 AES-256-GCM 암호화 저장.
- **실주문 안전망**: 미체결·중복·재시도 한도·매수가능금액·보유 수량·해외 BUY 1주 미만 차단 검사를 통과해야 KIS로 주문 전송.

## 기술 스택

- **Backend**: Node.js 24, Express, `better-sqlite3` 기반 SQLite, `express-session` + `better-sqlite3-session-store`, `bcrypt`, AES-256-GCM (`backend/src/crypto/`).
- **Frontend**: React 19, Vite, Recharts. 단일 페이지 앱이며 라우팅은 `frontend/src/App.jsx`의 `view` 상태로 분기 (`kis` / `backtest` / `auto-trading` / 기본 전략 목록).
- **데이터 소스**: KIS Open API (`backend/src/market-data/KisMarketDataProvider.js`, `backend/src/services/kisTradingService.js`, `backend/src/services/kisAuthService.js`).
- **DB 마이그레이션**: `backend/src/db/migrations/`에 `0001`부터 파일명 순서로 적용. 실행은 `npm run migrate`.

## 라오어 백테스트 예시 종목

`TQQQ`. 해외 종목 통화는 KIS 응답 통화(주로 USD), 국내 종목은 KRW.

## 알고리즘

라오어 백테스트(`LAOR_INFINITE_V2_NATIVE`)와 라오어 자동매매(`LAOR_INFINITE_V2`)는 같은 분할 매수 철학을 공유하되, 백테스트는 일봉 시가·고가·저가·종가로 체결을 시뮬레이션하고 자동매매는 현재가·잔고·미체결·KIS 주문 상태로 평가한다. 한국·미국 랭킹 전략은 별도 랭킹/분봉 필터와 주문 라이프사이클을 가진 독립 전략이다. 상세는 [backtest.md](backtest.md), [auto-trading.md](auto-trading.md) 참고.

## 비목표 (현재 버전)

- 예약주문, KIS 예약주문 API 연동
- 수수료, 세금, 환율, 슬리피지 정밀 계산
- 주문 실패 무제한 자동 재시도
- 종목 간 포트폴리오 배분/리밸런싱 자동화
- 모의투자(KIS Mock) 분기 — 본 앱은 실서비스(`KIS_API_BASE_URL`) 기준만 사용
