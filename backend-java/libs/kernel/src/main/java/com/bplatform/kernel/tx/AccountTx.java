package com.bplatform.kernel.tx;

import java.util.UUID;
import java.util.function.Supplier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;

/**
 * 계정 하나의 읽기 전용 문맥. 로그인처럼 조직을 고르기 전에 그 계정의 멤버십을 읽을 때만 쓴다.
 * {@code app.account_id}를 트랜잭션 범위로 세우고 트랜잭션을 READ ONLY로 연다. DB 정책은 이 문맥에
 * {@code account.membership}의 그 계정 행 읽기만 허락하고, 다른 조직 표는 비어 보인다.
 * 계정 ID는 로그인 공급자가 확인한 계정에서 꺼낸 값만 넘긴다.
 */
public final class AccountTx {

    private final TxRunner runner;

    public AccountTx(PlatformTransactionManager transactionManager, JdbcClient jdbc) {
        this.runner = new TxRunner(transactionManager, jdbc, true);
    }

    public <T> T call(UUID accountId, Supplier<T> work) {
        return runner.call("app.account_id", accountId.toString(), work);
    }
}
