package com.bplatform.jobs;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * 임대한 작업 한 건. 조직 ID는 처리기가 {@code OrgTx}를 열 때 쓰고, {@code handler}는 job_plan의 처리기 이름이다.
 *
 * @param budgetUsd 이 임대가 예약한 한도(달러). AI 작업이 아니면 {@code null}
 */
public record LeasedJob(
        UUID id,
        UUID orgId,
        @Nullable UUID requestId,
        @Nullable String profileId,
        String kind,
        String handler,
        int planVersion, int step, int attempt, String leaseOwner, Instant leaseUntil,
        @Nullable BigDecimal budgetUsd) {

    public LeaseRef ref() {
        return new LeaseRef(id, leaseOwner, attempt);
    }
}
