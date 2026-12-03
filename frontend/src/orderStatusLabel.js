export function orderStatusLabel(status) {
  const labels = {
    FILLED: '체결', ACCEPTED: '접수', SUBMITTED: '제출', PARTIAL: '부분체결',
    PARTIALLY_FILLED: '부분체결', REQUESTED: '요청됨', DRY_RUN: '모의 기록', DECIDED: '판단됨',
    INACTIVE: '미체결 종료', UNKNOWN: '체결 확인 중', CANCELED: '취소', CANCELLED: '취소', REJECTED: '거부', FAILED: '실패', PENDING: '대기'
  };
  return labels[status] || status || '-';
}
