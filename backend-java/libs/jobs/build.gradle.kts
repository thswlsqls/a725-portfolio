// 작업 표 접근: 임대, 임대 연장, 늦은 쓰기 막기, 한도 예약 풀기.
dependencies {
    api(project(":libs:kernel"))
    api("org.springframework:spring-jdbc")

    testImplementation("org.testcontainers:testcontainers-postgresql")
    testRuntimeOnly("org.postgresql:postgresql")
}
