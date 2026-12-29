package com.bplatform.kernel;

/**
 * 모든 HTTP 오류 응답의 형식.
 *
 * @param code 기계가 읽는 오류 코드(예: {@code job.lease_lost})
 * @param message 사람이 읽는 설명. 내부 정보와 사용자 입력 원문을 담지 않는다
 * @param traceId 로그의 {@link LogFields#TRACE_ID}와 같은 값
 */
public record ErrorResponse(String code, String message, String traceId) {}
