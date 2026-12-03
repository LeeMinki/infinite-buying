-- KIS가 취소 완료를 표시하지 않은 과거 목표가 주문의 운영상 미체결 종결 근거.
ALTER TABLE kr_rank_orders ADD COLUMN inactive_evidence TEXT;
