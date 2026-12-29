package com.bplatform.kernel;

import org.jspecify.annotations.Nullable;

/** {@code Authorization: Bearer <토큰>} 헤더에서 토큰을 꺼낸다. 없거나 모양이 틀리면 401. */
public final class Bearer {

    private static final String PREFIX = "Bearer ";

    private Bearer() {}

    public static String token(@Nullable String authorization, String missingCode) {
        if (authorization == null || !authorization.regionMatches(true, 0, PREFIX, 0, PREFIX.length())) {
            throw ApiException.unauthorized(missingCode);
        }
        String token = authorization.substring(PREFIX.length()).trim();
        if (token.isEmpty()) {
            throw ApiException.unauthorized(missingCode);
        }
        return token;
    }
}
