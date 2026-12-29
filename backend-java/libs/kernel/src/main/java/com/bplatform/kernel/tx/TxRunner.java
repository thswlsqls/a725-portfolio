package com.bplatform.kernel.tx;

import java.sql.SQLException;
import java.util.Set;
import java.util.function.Supplier;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

/** 트랜잭션을 열고 세션 변수 하나를 트랜잭션 범위로 세운 뒤 일을 한다. 교착·직렬화 실패는 한 번 다시 한다. */
final class TxRunner {

    /** 40P01 교착, 40001 직렬화 실패. */
    private static final Set<String> RETRYABLE = Set.of("40P01", "40001");

    private final TransactionTemplate tx;
    private final JdbcClient jdbc;

    TxRunner(PlatformTransactionManager transactionManager, JdbcClient jdbc) {
        this(transactionManager, jdbc, false);
    }

    /** {@code readOnly}: 트랜잭션을 READ ONLY로 연다. 문맥이 쓰기를 막아도 한 겹 더 막는다. */
    TxRunner(PlatformTransactionManager transactionManager, JdbcClient jdbc, boolean readOnly) {
        this.tx = new TransactionTemplate(transactionManager);
        this.tx.setReadOnly(readOnly);
        this.jdbc = jdbc;
    }

    <T> T call(String setting, String value, Supplier<T> work) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            // 바깥 트랜잭션에 다른 문맥이 이미 서 있을 수 있다. 섞지 않도록 새로 열 때만 허용한다.
            throw new IllegalStateException("OrgTx/AccountTx/CrossOrgTx는 이미 열린 트랜잭션 안에서 부를 수 없다");
        }
        try {
            return once(setting, value, work);
        } catch (DataAccessException e) {
            if (!retryable(e)) {
                throw e;
            }
            return once(setting, value, work);
        }
    }

    private <T> T once(String setting, String value, Supplier<T> work) {
        return tx.execute(status -> {
            // 세 번째 인자 true: 값은 이 트랜잭션에서만 산다. 풀로 돌아간 연결에 남지 않는다.
            jdbc.sql("select set_config(?, ?, true)").param(setting).param(value).query().singleValue();
            return work.get();
        });
    }

    private static boolean retryable(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof SQLException sql && RETRYABLE.contains(sql.getSQLState())) {
                return true;
            }
        }
        return false;
    }
}
