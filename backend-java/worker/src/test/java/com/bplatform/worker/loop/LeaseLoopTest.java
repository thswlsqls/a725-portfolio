package com.bplatform.worker.loop;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.bplatform.jobs.JobLease;
import com.bplatform.jobs.LeasedJob;
import com.bplatform.worker.handlers.HandlerRegistry;
import com.bplatform.worker.handlers.JobHandler;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.boot.health.contributor.Status;

/** DB 없이 임대 루프의 실패 처리를 본다. 임대와 처리기는 가짜로 둔다. */
class LeaseLoopTest {

    private final JobLease lease = mock(JobLease.class);
    private final HandlerRegistry registry = mock(HandlerRegistry.class);
    private final List<Duration> sleeps = new ArrayList<>();
    private final LeaseLoop loop = new LeaseLoop(lease, registry, sleeps::add);

    @Test
    void handlerExceptionDoesNotStopTheRestOfTheBatch() throws Exception {
        JobHandler failing = handler("failing");
        JobHandler ok = handler("ok");
        LeasedJob first = job("failing");
        LeasedJob second = job("ok");
        doThrow(new IllegalStateException("boom")).when(failing).handle(first);
        when(registry.names()).thenReturn(Set.of("failing", "ok"));
        when(lease.lease(any())).thenReturn(List.of(first, second));

        loop.runOnce();

        verify(failing).handle(first);
        verify(ok).handle(second);
    }

    @Test
    void leaseFailureBacksOffDoublingUpToCapAndResetsOnSuccess() throws Exception {
        when(registry.names()).thenReturn(Set.of("ok"));
        when(lease.lease(any())).thenThrow(new IllegalStateException("db down"));

        for (int i = 0; i < 7; i++) {
            loop.runOnce();
        }
        assertThat(sleeps).containsExactly(
                Duration.ofSeconds(1), Duration.ofSeconds(2), Duration.ofSeconds(4), Duration.ofSeconds(8),
                Duration.ofSeconds(16), Duration.ofSeconds(30), Duration.ofSeconds(30));

        sleeps.clear();
        doReturn(List.of()).doThrow(new IllegalStateException("db down")).when(lease).lease(any());
        loop.runOnce();
        loop.runOnce();
        assertThat(sleeps).containsExactly(Duration.ofSeconds(1), Duration.ofSeconds(1));
    }

    @Test
    void errorFromHandlerMarksLoopDeadAndHealthDown() throws Exception {
        JobHandler fatal = handler("fatal");
        LeasedJob job = job("fatal");
        doThrow(new AssertionError("fatal")).when(fatal).handle(job);
        when(registry.names()).thenReturn(Set.of("fatal"));
        when(lease.lease(any())).thenReturn(List.of(job));
        assertThat(loop.health().getStatus()).isEqualTo(Status.UP);

        loop.start();
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (loop.isRunning() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }

        assertThat(loop.isRunning()).isFalse();
        assertThat(loop.health().getStatus()).isEqualTo(Status.DOWN);
        loop.stop();
    }

    private JobHandler handler(String name) {
        JobHandler handler = mock(JobHandler.class);
        when(handler.name()).thenReturn(name);
        when(registry.find(name)).thenReturn(Optional.of(handler));
        return handler;
    }

    private static LeasedJob job(String handler) {
        return new LeasedJob(UUID.randomUUID(), UUID.randomUUID(), null, null, "kind", handler, 1, 1, 1, "owner",
                Instant.now().plusSeconds(300), null);
    }
}
