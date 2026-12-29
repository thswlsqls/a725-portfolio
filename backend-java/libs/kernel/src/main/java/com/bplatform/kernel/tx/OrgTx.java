package com.bplatform.kernel.tx;

import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;

/**
 * 조직 하나의 문맥으로 트랜잭션을 연다. 열자마자 {@code app.org_id}를 트랜잭션 범위로 세운다.
 * 조직 ID는 세션이나 작업 행에서 꺼낸 값만 넘긴다. 사용자가 보낸 조직 ID는 쓰지 않는다.
 */
public final class OrgTx {

    private final TxRunner runner;

    public OrgTx(PlatformTransactionManager transactionManager, JdbcClient jdbc) {
        this.runner = new TxRunner(transactionManager, jdbc);
    }

    public <T> T call(UUID orgId, Supplier<T> work) {
        return runner.call("app.org_id", orgId.toString(), work);
    }

    public void run(UUID orgId, Runnable work) {
        call(orgId, () -> {
            work.run();
            return null;
        });
    }
}
