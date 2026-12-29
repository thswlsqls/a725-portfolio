package com.bplatform.kernel.fake;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * 고객 앱 런타임을 정하기 전의 가짜({@code RuntimeAdapter}, {@code OpsReadPort}, {@code PaymentBlockForwarder}).
 * 활성 프로필이 모두 {@code local}이나 {@code ephemeral}일 때만 이 빈이 있어도 된다. 런타임 구현이 생기면 표식과 함께 지운다.
 */
@Documented
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.TYPE, ElementType.METHOD})
public @interface UntilRuntimeChosen {}
