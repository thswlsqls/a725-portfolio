package com.bplatform.kernel.tx;

import java.util.function.Supplier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;

/**
 * 조직을 가로지르는 읽기 문맥. 쓰기 조건에는 이 값이 없으므로 작업 표 임대 말고는 읽기만 된다.
 * 원본에서는 이 클래스를 쓸 수 있는 곳을 아키텍처 시험으로 제한한다.
 */
public final class CrossOrgTx {

    private final TxRunner runner;

    public CrossOrgTx(PlatformTransactionManager transactionManager, JdbcClient jdbc) {
        this.runner = new TxRunner(transactionManager, jdbc);
    }

    public <T> T call(Supplier<T> work) {
        return runner.call("app.cross_org", "on", work);
    }
}
