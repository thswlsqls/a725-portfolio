package com.bplatform.jobs;

import java.util.UUID;

/** 늦은 쓰기 막기의 열쇠: 작업, 임대 주인, 시도 번호. */
public record LeaseRef(UUID jobId, String leaseOwner, int attempt) {}
