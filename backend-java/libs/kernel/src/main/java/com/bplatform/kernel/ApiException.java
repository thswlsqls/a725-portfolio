package com.bplatform.kernel;

/**
 * HTTP 오류로 끝낼 실패. core-api의 오류 처리기가 {@link ErrorResponse}로 바꾼다.
 *
 * @see ErrorResponse
 */
public final class ApiException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final int status;
    private final String code;

    public ApiException(int status, String code, String message) {
        super(message);
        this.status = status;
        this.code = code;
    }

    public static ApiException unauthorized(String code) {
        return new ApiException(401, code, "인증이 필요하다");
    }

    public static ApiException forbidden(String code, String message) {
        return new ApiException(403, code, message);
    }

    public static ApiException notFound(String code) {
        return new ApiException(404, code, "찾을 수 없다");
    }

    public static ApiException conflict(String code, String message) {
        return new ApiException(409, code, message);
    }

    public static ApiException badRequest(String code, String message) {
        return new ApiException(400, code, message);
    }

    public int status() {
        return status;
    }

    public String code() {
        return code;
    }
}
