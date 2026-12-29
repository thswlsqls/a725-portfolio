package com.bplatform.jobs;

import java.math.BigDecimal;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 작업자가 임대한 작업 행을 바꾸는 UPDATE. 모두 늦은 쓰기 막기 조건을 붙이고, 0행이면 {@code false}를 돌려준다.
 * 그때 부른 쪽은 그 시도의 결과를 버린다. 같은 트랜잭션의 다른 쓰기와 묶이도록,
 * 부른 쪽이 그 작업의 조직으로 연 {@code OrgTx} 안에서만 부른다.
 */
public final class JobRows {

    private static final String GUARD = " where id = ? and lease_owner = ? and attempt = ? and state = 'running'";

    private final JdbcClient jdbc;

    public JobRows(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /** 임대를 5분 늘린다. */
    public boolean extend(LeaseRef ref) {
        return guarded("update job.job set lease_until = now() + interval '5 minutes'", ref);
    }

    /** 다음 단계(job·agent)로 올린다. 시도 번호는 트리거가 0으로 되돌린다. 다음 단계가 human이면 트리거가 거부한다. */
    public boolean advanceStep(LeaseRef ref) {
        return guarded("update job.job set step = step + 1, state = 'queued', lease_owner = null, lease_until = null", ref);
    }

    /** 마지막 단계에서 작업을 끝낸다. */
    public boolean finish(LeaseRef ref) {
        return guarded("update job.job set state = 'done', lease_owner = null, lease_until = null", ref);
    }

    /**
     * 이 임대가 받은 한도 예약을 푼다. DB 함수는 작업의 지금 단계로 풀므로 단계를 올리기 <b>전에</b>
     * 같은 트랜잭션에서 부른다. 임대를 잃었으면(늦은 쓰기 막기 조건이 0행) 아무것도 풀지 않고 0을 돌려준다.
     *
     * @return 푼 금액(달러). 예약이 없던 비 AI 작업이면 0
     */
    public BigDecimal settle(LeaseRef ref) {
        requireTx();
        return jdbc.sql("select billing.settle_lease(id, attempt) from job.job" + GUARD)
                .param(ref.jobId())
                .param(ref.leaseOwner())
                .param(ref.attempt())
                .query(BigDecimal.class)
                .optional()
                .orElse(BigDecimal.ZERO);
    }

    private boolean guarded(String update, LeaseRef ref) {
        requireTx();
        int changed = jdbc.sql(update + GUARD)
                .param(ref.jobId())
                .param(ref.leaseOwner())
                .param(ref.attempt())
                .update();
        return changed == 1;
    }

    private static void requireTx() {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("작업 행 쓰기는 그 작업의 OrgTx 안에서 부른다");
        }
    }
}
