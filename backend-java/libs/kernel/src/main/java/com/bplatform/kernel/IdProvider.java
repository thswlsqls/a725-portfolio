package com.bplatform.kernel;

import java.util.UUID;

/** 새 행 ID를 만든다. 시험에서 정한 값을 넣을 수 있게 직접 {@code UUID.randomUUID()}를 부르지 않는다. */
@FunctionalInterface
public interface IdProvider {

    UUID newId();

    static IdProvider random() {
        return UUID::randomUUID;
    }
}
