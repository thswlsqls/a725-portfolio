package com.bplatform.kernel.fake;

import java.lang.annotation.Annotation;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.context.ApplicationContextException;
import org.springframework.context.EnvironmentAware;
import org.springframework.core.env.Environment;

/**
 * 가짜 표식이 붙은 빈이 허용 프로필 밖에서 뜨지 않게 막는다.
 *
 * <p>허용 목록 방식이다. 활성 프로필이 하나 이상 있고 그 전부가 표식의 허용 목록 안이어야 한다.
 * 프로필이 없거나, 목록 밖 프로필(오타 포함)이 하나라도 섞이면 시작이 실패한다. 빈 정의 단계에서 보므로
 * 가짜 빈이 만들어지기 전에 멈춘다. 클래스에 붙은 표식과 {@code @Bean} 메서드에 붙은 표식을 모두 본다.
 */
public final class FakeProfileGuard implements BeanFactoryPostProcessor, EnvironmentAware {

    static final Map<Class<? extends Annotation>, Set<String>> ALLOWED = Map.of(
            LocalOnly.class, Set.of("local"),
            UntilRuntimeChosen.class, Set.of("local", "ephemeral"));

    private Environment environment;

    @Override
    public void setEnvironment(Environment environment) {
        this.environment = environment;
    }

    @Override
    public void postProcessBeanFactory(ConfigurableListableBeanFactory beanFactory) {
        List<String> active = List.of(environment.getActiveProfiles());
        List<String> violations = new ArrayList<>();
        for (String name : beanFactory.getBeanDefinitionNames()) {
            for (Map.Entry<Class<? extends Annotation>, Set<String>> rule : ALLOWED.entrySet()) {
                if (beanFactory.findAnnotationOnBean(name, rule.getKey(), false) != null
                        && !allowed(active, rule.getValue())) {
                    violations.add(name + " (@" + rule.getKey().getSimpleName() + ", 허용 " + rule.getValue() + ")");
                }
            }
        }
        if (!violations.isEmpty()) {
            throw new ApplicationContextException(
                    "가짜 빈이 허용 프로필 밖에서 뜨려 함. 활성 프로필 " + active + ": " + violations);
        }
    }

    static boolean allowed(List<String> activeProfiles, Set<String> allowList) {
        return !activeProfiles.isEmpty() && allowList.containsAll(activeProfiles);
    }
}
