package com.bplatform.kernel.fake;

import static org.assertj.core.api.Assertions.assertThat;

import com.bplatform.kernel.KernelAutoConfiguration;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.test.context.assertj.AssertableApplicationContext;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;

/** 가짜 표식이 붙은 빈은 허용 프로필 목록 밖에서 뜨지 않는다. */
class FakeProfileGuardTest {

    @LocalOnly
    static class LocalFake {}

    @UntilRuntimeChosen
    static class RuntimeFake {}

    static class PlainBean {}

    @Configuration(proxyBeanMethods = false)
    @Import(LocalFake.class)
    static class WithLocalOnlyClass {}

    @Configuration(proxyBeanMethods = false)
    @Import(RuntimeFake.class)
    static class WithUntilRuntimeChosenClass {}

    /** {@code @Bean} 메서드에 붙인 표식도 같은 검사를 받는다. */
    @Configuration(proxyBeanMethods = false)
    static class WithLocalOnlyMethod {
        @Bean
        @LocalOnly
        PlainBean fake() {
            return new PlainBean();
        }
    }

    private static ApplicationContextRunner runner(Class<?> config, String profiles) {
        ApplicationContextRunner runner =
                new ApplicationContextRunner().withUserConfiguration(KernelAutoConfiguration.class, config);
        return profiles.isEmpty() ? runner : runner.withPropertyValues("spring.profiles.active=" + profiles);
    }

    private static void failedByGuard(AssertableApplicationContext ctx) {
        assertThat(ctx).hasFailed();
        assertThat(ctx.getStartupFailure()).hasMessageContaining("가짜 빈이 허용 프로필 밖에서 뜨려 함");
    }

    @ParameterizedTest(name = "@LocalOnly, 프로필 [{0}] → 실패")
    @ValueSource(strings = {"", "locl", "prod", "ephemeral", "local,prod", "local,ephemeral", "default"})
    void localOnlyFailsOutsideAllowList(String profiles) {
        runner(WithLocalOnlyClass.class, profiles).run(FakeProfileGuardTest::failedByGuard);
        runner(WithLocalOnlyMethod.class, profiles).run(FakeProfileGuardTest::failedByGuard);
    }

    @ParameterizedTest(name = "@UntilRuntimeChosen, 프로필 [{0}] → 실패")
    @ValueSource(strings = {"", "locl", "ephemral", "prod", "ephemeral,prod"})
    void untilRuntimeChosenFailsOutsideAllowList(String profiles) {
        runner(WithUntilRuntimeChosenClass.class, profiles).run(FakeProfileGuardTest::failedByGuard);
    }

    @ParameterizedTest(name = "@LocalOnly, 프로필 [{0}] → 뜬다")
    @ValueSource(strings = {"local"})
    void localOnlyStartsInLocal(String profiles) {
        runner(WithLocalOnlyClass.class, profiles).run(ctx -> assertThat(ctx).hasNotFailed().hasSingleBean(LocalFake.class));
        runner(WithLocalOnlyMethod.class, profiles).run(ctx -> assertThat(ctx).hasNotFailed().hasSingleBean(PlainBean.class));
    }

    @ParameterizedTest(name = "@UntilRuntimeChosen, 프로필 [{0}] → 뜬다")
    @ValueSource(strings = {"local", "ephemeral", "local,ephemeral"})
    void untilRuntimeChosenStartsInLocalAndEphemeral(String profiles) {
        runner(WithUntilRuntimeChosenClass.class, profiles)
                .run(ctx -> assertThat(ctx).hasNotFailed().hasSingleBean(RuntimeFake.class));
    }

    @ParameterizedTest(name = "가짜 없음, 프로필 [{0}] → 뜬다")
    @ValueSource(strings = {"", "prod", "openapi"})
    void noFakesStartsAnywhere(String profiles) {
        runner(Object.class, profiles).run(ctx -> assertThat(ctx).hasNotFailed());
    }
}
