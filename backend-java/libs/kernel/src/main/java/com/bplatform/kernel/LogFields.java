package com.bplatform.kernel;

/** 구조화 로그(MDC) 필드 이름. TS 쪽 pino 필드와 같은 이름을 쓴다. */
public final class LogFields {

    /** 제작 요청(과제) ID. 작업 행의 {@code request_id}와 같은 값이다. */
    public static final String REQUEST_ID = "request_id";
    public static final String JOB_ID = "job_id";
    public static final String ORG_ID = "org_id";
    public static final String STEP = "step";
    public static final String ATTEMPT = "attempt";
    public static final String PROFILE_ID = "profile_id";
    /** HTTP 요청 하나의 상관 ID. 제작 요청 ID와 뜻이 달라 이름을 나눈다. */
    public static final String TRACE_ID = "trace_id";

    private LogFields() {}
}
