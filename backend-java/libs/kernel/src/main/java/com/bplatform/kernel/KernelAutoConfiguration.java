package com.bplatform.kernel;

import com.bplatform.kernel.fake.FakeProfileGuard;
import java.time.Clock;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

/** 커널을 쓰는 모든 서비스에 시각·ID 공급자와 가짜 표식의 시작 검사를 붙인다. */
@AutoConfiguration
public class KernelAutoConfiguration {

    /** BeanFactoryPostProcessor라 static으로 둔다. 다른 빈보다 먼저 등록된다. */
    @Bean
    static FakeProfileGuard fakeProfileGuard() {
        return new FakeProfileGuard();
    }

    @Bean
    @ConditionalOnMissingBean
    Clock clock() {
        return Clock.systemUTC();
    }

    @Bean
    @ConditionalOnMissingBean
    IdProvider idProvider() {
        return IdProvider.random();
    }
}
