package com.bplatform.kernel.fake;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * 바깥 공급사 자리의 로컬 가짜. 활성 프로필이 모두 {@code local}일 때만 이 빈이 있어도 된다.
 * 그 밖(프로필 없음, 오타, {@code ephemeral}, {@code prod})이면 {@link FakeProfileGuard}가 시작을 막는다.
 */
@Documented
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.TYPE, ElementType.METHOD})
public @interface LocalOnly {}
