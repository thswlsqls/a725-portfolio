package com.bplatform.jobs;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.bplatform.kernel.tx.OrgTx;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.testcontainers.postgresql.PostgreSQLContainer;

/** 실제 PostgreSQL에서 임대, 재임대, 늦은 쓰기, 한도 예약, 조직 문맥을 본다. 스키마는 시험용으로 줄인 {@code schema.sql}이다. */
class JobLeaseTest {

    private static final PostgreSQLContainer DB = new PostgreSQLContainer("postgres:18-alpine").withInitScript("schema.sql");
    private static final List<String> HANDLERS = List.of("build");

    private static JdbcClient admin;

    /** 역할 하나로 접속한 작업자 쪽 배선. */
    private record Client(DataSourceTransactionManager tx, JdbcClient jdbc) {

        static Client as(String user, String password) {
            var ds = new DriverManagerDataSource(DB.getJdbcUrl(), user, password);
            return new Client(new DataSourceTransactionManager(ds), JdbcClient.create(ds));
        }

        JobLease lease(String owner) {
            return new JobLease(tx, jdbc, owner);
        }

        OrgTx orgTx() {
            return new OrgTx(tx, jdbc);
        }
    }

    private static Client worker() {
        return Client.as("job_worker", "test");
    }

    @BeforeAll
    static void startDb() {
        DB.start();
        admin = Client.as(DB.getUsername(), DB.getPassword()).jdbc();
    }

    @AfterAll
    static void stopDb() {
        DB.stop();
    }

    @BeforeEach
    void seed() {
        admin.sql("truncate job.job, job.job_plan, job.job_kind, billing.reservation, billing.usage_limit").update();
        admin.sql("insert into job.job_kind (kind, ai) values ('plain', false), ('ai', true)").update();
        admin.sql("""
                insert into job.job_plan (kind, version, step, executor, handler)
                values ('plain', 1, 1, 'job', 'build'), ('plain', 1, 2, 'job', 'build'), ('ai', 1, 1, 'job', 'build')
                """).update();
    }

    private static UUID newJob(UUID org, String kind) {
        return admin.sql("insert into job.job (org_id, kind) values (?, ?) returning id")
                .param(org).param(kind).query(UUID.class).single();
    }

    private static void expire(UUID job) {
        admin.sql("update job.job set lease_until = now() - interval '1 second' where id = ?").param(job).update();
    }

    private static String state(UUID job) {
        return admin.sql("select state || ' step ' || step || ' attempt ' || attempt from job.job where id = ?")
                .param(job).query(String.class).single();
    }

    @Test
    void workersLeasingAtOnceNeverShareAJob() throws Exception {
        int workers = 8;
        int jobs = 40;
        for (int i = 0; i < jobs; i++) {
            newJob(UUID.randomUUID(), "plain");
        }
        var ready = new CountDownLatch(workers);
        List<UUID> leased = new ArrayList<>();
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<List<UUID>>> futures = new ArrayList<>();
            for (int i = 0; i < workers; i++) {
                JobLease lease = worker().lease("w" + i);
                Callable<List<UUID>> untilEmpty = () -> {
                    ready.countDown();
                    ready.await();
                    List<UUID> mine = new ArrayList<>();
                    for (var batch = lease.lease(HANDLERS); !batch.isEmpty(); batch = lease.lease(HANDLERS)) {
                        batch.forEach(j -> mine.add(j.id()));
                    }
                    return mine;
                };
                futures.add(pool.submit(untilEmpty));
            }
            for (var f : futures) {
                leased.addAll(f.get());
            }
        }
        assertThat(leased).hasSize(jobs);
        assertThat(new HashSet<>(leased)).hasSize(jobs);
    }

    @Test
    void expiredLeaseGoesToAnotherWorkerAndTheLateWriteChangesNothing() {
        UUID org = UUID.randomUUID();
        UUID job = newJob(org, "plain");
        Client c = worker();
        JobRows rows = new JobRows(c.jdbc());

        LeaseRef old = c.lease("w-old").lease(HANDLERS).getFirst().ref();
        assertThat(c.lease("w-new").lease(HANDLERS)).isEmpty(); // 임대가 살아 있으면 다시 뽑히지 않는다
        expire(job);
        LeaseRef fresh = c.lease("w-new").lease(HANDLERS).getFirst().ref();
        assertThat(fresh.attempt()).isEqualTo(2);

        assertThat(c.orgTx().<Boolean>call(org, () -> rows.finish(old))).isFalse();
        assertThat(state(job)).isEqualTo("running step 1 attempt 2");
        assertThat(c.orgTx().<Boolean>call(org, () -> rows.advanceStep(fresh))).isTrue();
        assertThat(state(job)).isEqualTo("queued step 2 attempt 0");
    }

    @Test
    void sameWorkerCannotFinishWithAnOldAttempt() {
        UUID org = UUID.randomUUID();
        UUID job = newJob(org, "plain");
        Client c = worker();
        LeaseRef first = c.lease("w").lease(HANDLERS).getFirst().ref();
        expire(job);
        c.lease("w").lease(HANDLERS);

        // 주인 이름이 같아도 시도 번호가 다르면 막힌다
        assertThat(c.orgTx().<Boolean>call(org, () -> new JobRows(c.jdbc()).finish(first))).isFalse();
    }

    @Test
    void aiJobIsSkippedWhileTheBudgetIsReservedAndLeasedAfterSettling() {
        UUID org = UUID.randomUUID();
        admin.sql("insert into billing.usage_limit values (?, 10)").param(org).update();
        newJob(org, "ai");
        UUID second = newJob(org, "ai");
        Client c = worker();
        JobRows rows = new JobRows(c.jdbc());

        List<LeasedJob> leased = c.lease("w").lease(HANDLERS);
        assertThat(leased).hasSize(1); // 첫 작업이 남은 한도를 모두 예약해 둘째는 건너뛴다
        assertThat(leased.getFirst().budgetUsd()).isEqualByComparingTo("10");
        assertThat(state(second)).isEqualTo("queued step 1 attempt 0");

        LeaseRef ref = leased.getFirst().ref();
        c.orgTx().run(org, () -> {
            assertThat(rows.settle(ref)).isEqualByComparingTo("10");
            assertThat(rows.finish(ref)).isTrue();
        });
        assertThat(c.lease("w").lease(HANDLERS)).extracting(LeasedJob::id).containsExactly(second);
    }

    @Test
    void anotherOrgsContextCannotTouchTheJob() {
        UUID org = UUID.randomUUID();
        UUID job = newJob(org, "plain");
        Client c = worker();
        JobRows rows = new JobRows(c.jdbc());
        LeaseRef ref = c.lease("w").lease(HANDLERS).getFirst().ref();

        assertThat(c.orgTx().<Boolean>call(UUID.randomUUID(), () -> rows.finish(ref))).isFalse();
        assertThat(state(job)).isEqualTo("running step 1 attempt 1");
        assertThatThrownBy(() -> rows.finish(ref)).isInstanceOf(IllegalStateException.class); // 문맥 없이는 부를 수 없다
    }

    @Test
    void jobThatUsedAllAttemptsIsMarkedFailedByTheSweep() {
        UUID job = newJob(UUID.randomUUID(), "plain");
        admin.sql("""
                update job.job set state = 'running', attempt = 3, lease_owner = 'dead',
                       lease_until = now() - interval '1 second' where id = ?
                """).param(job).update();
        Client core = Client.as("core_api", "test");

        assertThat(worker().lease("w").lease(HANDLERS)).isEmpty(); // 시도를 다 쓴 작업은 다시 뽑히지 않는다
        JobLease.forAgentSteps(core.tx(), core.jdbc(), "core").lease(List.of("agent-step"));
        assertThat(state(job)).isEqualTo("failed step 1 attempt 3");
    }
}
