package com.bplatform.worker.handlers;

import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;

/** 스프링 문맥의 처리기를 이름으로 모은다. */
@Component
public class HandlerRegistry {

    private final Map<String, JobHandler> handlers;

    public HandlerRegistry(ObjectProvider<JobHandler> handlers) {
        this.handlers = handlers.orderedStream().collect(Collectors.toUnmodifiableMap(JobHandler::name, Function.identity()));
    }

    public Set<String> names() {
        return handlers.keySet();
    }

    public Optional<JobHandler> find(String name) {
        return Optional.ofNullable(handlers.get(name));
    }
}
