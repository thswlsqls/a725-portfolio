package com.bplatform.worker.handlers;

import com.bplatform.jobs.LeasedJob;

/** job_plan의 {@code handler} 이름 하나를 맡는 처리기. */
public interface JobHandler {

    /** job_plan.handler와 같은 이름. */
    String name();

    void handle(LeasedJob job);
}
