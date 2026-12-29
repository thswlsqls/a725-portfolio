package com.bplatform.worker.loop;

import com.bplatform.jobs.JobLease;
import com.bplatform.jobs.LeasedJob;
import com.bplatform.kernel.LogFields;
import com.bplatform.worker.handlers.HandlerRegistry;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

/**
 * 가상 스레드 하나에서 임대 → 처리를 되풀이한다. 처리기가 없으면 DB에 묻지 않고 쉰다.
 * 루프 스레드가 {@link Error}로 죽으면 {@link #isRunning()}이 거짓이 되고 상태 확인이 DOWN이 된다.
 */
@Component
class LeaseLoop implements SmartLifecycle, HealthIndicator {

    private static final Logger log = LoggerFactory.getLogger(LeaseLoop.class);
    private static final Duration IDLE = Duration.ofSeconds(1);
    /** 임대가 연달아 실패할 때 쉬는 시간의 상한. IDLE에서 두 배씩 늘린다. */
    private static final Duration MAX_BACKOFF = Duration.ofSeconds(30);

    /** 테스트가 실제로 잠들지 않도록 쉬기를 바꿔 끼운다. */
    interface Sleeper {
        void sleep(Duration duration) throws InterruptedException;
    }

    private final JobLease lease;
    private final HandlerRegistry registry;
    private final Sleeper sleeper;
    private volatile Thread thread;
    private volatile boolean dead;
    private Duration backoff = Duration.ZERO;

    @Autowired
    LeaseLoop(JobLease lease, HandlerRegistry registry) {
        this(lease, registry, Thread::sleep);
    }

    LeaseLoop(JobLease lease, HandlerRegistry registry, Sleeper sleeper) {
        this.lease = lease;
        this.registry = registry;
        this.sleeper = sleeper;
    }

    @Override
    public void start() {
        dead = false;
        thread = Thread.ofVirtual().name("lease-loop").start(this::loop);
    }

    @Override
    public void stop() {
        Thread t = thread;
        thread = null;
        if (t != null) {
            t.interrupt();
        }
    }

    @Override
    public boolean isRunning() {
        return thread != null && !dead;
    }

    @Override
    public Health health() {
        return dead ? Health.down().withDetail("lease-loop", "dead").build() : Health.up().build();
    }

    private void loop() {
        try {
            while (!Thread.currentThread().isInterrupted()) {
                try {
                    runOnce();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        } catch (Error e) {
            dead = true;
            log.error("임대 루프가 죽었다", e);
            throw e;
        }
    }

    /** 임대 한 번과 그 처리. 임대가 실패하면 늘어나는 간격으로 쉬고, 처리기 하나의 예외는 나머지 작업을 막지 않는다. */
    void runOnce() throws InterruptedException {
        List<LeasedJob> jobs;
        try {
            jobs = lease.lease(registry.names());
        } catch (RuntimeException e) {
            backoff = backoff.isZero() ? IDLE : min(backoff.multipliedBy(2), MAX_BACKOFF);
            log.error("임대 실패, {} 쉰다", backoff, e);
            sleeper.sleep(backoff);
            return;
        }
        backoff = Duration.ZERO;
        if (jobs.isEmpty()) {
            sleeper.sleep(IDLE);
            return;
        }
        jobs.forEach(this::dispatch);
    }

    private void dispatch(LeasedJob job) {
        try (var _ = MDC.putCloseable(LogFields.JOB_ID, job.id().toString());
                var _ = MDC.putCloseable(LogFields.ORG_ID, job.orgId().toString());
                var _ = MDC.putCloseable(LogFields.REQUEST_ID, Objects.toString(job.requestId(), null));
                var _ = MDC.putCloseable(LogFields.PROFILE_ID, job.profileId());
                var _ = MDC.putCloseable(LogFields.STEP, Integer.toString(job.step()));
                var _ = MDC.putCloseable(LogFields.ATTEMPT, Integer.toString(job.attempt()))) {
            // MDC가 닫히기 전에 남기도록 안쪽에서 잡는다.
            try {
                registry.find(job.handler())
                        .ifPresentOrElse(h -> h.handle(job), () -> log.warn("처리기 없음: {}", job.handler()));
            } catch (RuntimeException e) {
                // 작업은 running으로 남고, 임대가 끝나면 다음 시도로 다시 뽑힌다.
                log.error("처리기 오류: {}", job.handler(), e);
            }
        }
    }

    private static Duration min(Duration a, Duration b) {
        return a.compareTo(b) <= 0 ? a : b;
    }
}
