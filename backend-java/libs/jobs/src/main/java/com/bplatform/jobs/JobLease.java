package com.bplatform.jobs;

import com.bplatform.kernel.tx.CrossOrgTx;
import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;

/**
 * 실행자가 {@code job}(job-worker) 또는 {@code agent}(core-api {@code job} 모듈)인 단계의 임대.
 * 두 실행자가 같은 후보 조건과 예약을 쓴다. 조직을 가로질러 고르므로 {@link CrossOrgTx} 안에서 돈다.
 * 임대 뒤의 쓰기는 {@link JobRows}로, 그 작업의 조직 문맥에서 한다.
 */
public final class JobLease {

    /** ① 싼 조건으로 후보를 고르고 잠근다. 시도 번호(②의 예약 인자)와 처리기 이름(작업자가 고를 처리기)을 함께 읽는다. */
    private static final String CANDIDATES = """
            select j.id, j.attempt, p.handler, k.ai from job.job j
            join job.job_plan p on p.kind = j.kind and p.version = j.plan_version and p.step = j.step
            join job.job_kind k on k.kind = j.kind
            where p.executor = ? and p.handler = any(?)
              and (j.state = 'queued' or (j.state = 'running' and j.lease_until < now()))
              and j.attempt < p.max_attempts
              and not (k.ai and exists (
                    select 1 from billing.org_cap_state s where s.org_id = j.org_id
                    and (s.daily_capped_until > now() or (s.monthly_capped and k.counts_fair_use))))
            order by j.created_at
            for update of j skip locked
            limit ?
            """;

    /**
     * 임대가 끝났고 시도를 다 쓴 {@code running} 작업(작업자가 죽어 실패를 알리지 못한 것)을 {@code failed}로 바꾸고
     * 그 시도의 예약을 푼다. 실행자를 가리지 않는다. 트리거가 {@code failed} 쓰기를 core_api에만 허용하므로 agent 임대에서만 돈다.
     * 플랫폼이 관측한 끝이라 {@code platform_failed}를 켠다. 그 단계가 {@code check_result}를 이미 썼으면 단위 검증
     * 실패를 core-api가 아직 끝내지 않은 것이라 켜지 않는다.
     */
    private static final String SWEEP = """
            with swept as (
              update job.job j set state = 'failed', lease_owner = null, lease_until = null,
                     platform_failed = not exists (select 1 from session.event e where e.job_id = j.id
                                                     and e.kind = 'check_result' and (e.body ->> 'step')::int = j.step)
              from job.job_plan p
              where p.kind = j.kind and p.version = j.plan_version and p.step = j.step
                and j.state = 'running' and j.lease_until < now() and j.attempt >= p.max_attempts
              returning j.id, j.attempt)
            select billing.settle_lease(id, attempt) from swept
            """;

    private static final String RESERVE = "select billing.lease_budget(?, ?)";

    private static final String TAKE = """
            update job.job set state = 'running', lease_owner = ?,
                   lease_until = now() + interval '5 minutes', attempt = attempt + 1
            where id = ?
            returning id, org_id, request_id, profile_id, kind, plan_version, step, attempt, lease_owner, lease_until
            """;

    private final CrossOrgTx crossOrgTx;
    private final JdbcClient jdbc;
    private final String owner;
    private final String executor;

    /** job-worker: 실행자가 {@code job}인 단계를 임대한다. */
    public JobLease(PlatformTransactionManager transactionManager, JdbcClient jdbc, String owner) {
        this(transactionManager, jdbc, owner, "job");
    }

    /** 조직을 가로지르는 문맥은 이 클래스 안에서만 만든다. 바깥에서 {@link CrossOrgTx}를 넘겨받지 않는다. */
    private JobLease(PlatformTransactionManager transactionManager, JdbcClient jdbc, String owner, String executor) {
        this.crossOrgTx = new CrossOrgTx(transactionManager, jdbc);
        this.jdbc = jdbc;
        this.owner = owner;
        this.executor = executor;
    }

    /** core-api {@code job}: 실행자가 {@code agent}인 단계를 임대한다(agent-worker의 임대 API). 임대 전에 시도를 다 쓴 작업을 정리한다. */
    public static JobLease forAgentSteps(PlatformTransactionManager transactionManager, JdbcClient jdbc, String owner) {
        return new JobLease(transactionManager, jdbc, owner, "agent");
    }

    /** 이 작업자가 가진 처리기 이름의 단계만 임대한다(한 번에 최대 5건). 처리기가 없으면 DB에 묻지 않는다. */
    public List<LeasedJob> lease(Collection<String> handlerNames) {
        return lease(handlerNames, 5);
    }

    /** {@link #lease(Collection)}와 같되 많아야 {@code max}건만 잠그고 임대한다. 예약이 0인 후보는 건너뛰므로 더 적을 수 있다. */
    public List<LeasedJob> lease(Collection<String> handlerNames, int max) {
        if (handlerNames.isEmpty() || max <= 0) {
            return List.of();
        }
        String[] handlers = handlerNames.toArray(String[]::new);
        return crossOrgTx.call(() -> {
            if ("agent".equals(executor)) {
                jdbc.sql(SWEEP).query(BigDecimal.class).list();
            }
            List<Candidate> candidates = jdbc.sql(CANDIDATES)
                    .param(executor)
                    .param(handlers)
                    .param(max)
                    .query((rs, n) -> new Candidate(
                            rs.getObject("id", UUID.class), rs.getInt("attempt"), rs.getString("handler"), rs.getBoolean("ai")))
                    .list();
            List<LeasedJob> leased = new ArrayList<>();
            for (Candidate c : candidates) {
                // ② AI 작업이면 한도를 예약해 보고, 0이면 건너뛴다. 예약 인자는 이번 임대가 받을 시도 번호다.
                BigDecimal budget = null;
                if (c.ai()) {
                    budget = reserve(c.id(), c.attempt() + 1);
                    if (budget.signum() <= 0) {
                        continue;
                    }
                }
                BigDecimal granted = budget;
                leased.add(jdbc.sql(TAKE).param(owner).param(c.id())
                        .query((rs, n) -> leasedJob(rs, c.handler(), granted)).single());
            }
            return leased;
        });
    }

    /**
     * 주어진 작업 ID 중 이 DB에서 끝난({@code done}·{@code failed}·{@code cancelled}) 것. 이 DB에 없는 ID는 돌려주지 않는다.
     * 작업자가 끝난 작업의 바깥 자원(샌드박스)을 치울 때 쓴다. 조직을 가로지르는 읽기라 이 클래스에 둔다.
     */
    public Set<UUID> endedJobs(Collection<UUID> jobIds) {
        if (jobIds.isEmpty()) {
            return Set.of();
        }
        UUID[] ids = jobIds.toArray(UUID[]::new);
        return crossOrgTx.call(() -> Set.copyOf(jdbc.sql("""
                select id from job.job where id = any(?) and state in ('done', 'failed', 'cancelled')
                """).param(ids).query(UUID.class).list()));
    }

    private BigDecimal reserve(UUID jobId, int attempt) {
        Optional<BigDecimal> granted = jdbc.sql(RESERVE).param(jobId).param(attempt).query(BigDecimal.class).optional();
        return granted.orElse(BigDecimal.ZERO);
    }

    private static LeasedJob leasedJob(ResultSet rs, String handler, BigDecimal budget) throws SQLException {
        Timestamp until = rs.getTimestamp("lease_until");
        return new LeasedJob(
                rs.getObject("id", UUID.class),
                rs.getObject("org_id", UUID.class),
                rs.getObject("request_id", UUID.class),
                rs.getString("profile_id"),
                rs.getString("kind"),
                handler,
                rs.getInt("plan_version"),
                rs.getInt("step"),
                rs.getInt("attempt"),
                rs.getString("lease_owner"),
                until.toInstant(),
                budget);
    }

    private record Candidate(UUID id, int attempt, String handler, boolean ai) {}
}
