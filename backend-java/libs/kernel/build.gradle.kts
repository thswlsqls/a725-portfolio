// 조직 문맥 트랜잭션, ID·시각, 오류 형식, 로그 필드, 가짜 빈 시작 검사.
// JDBC·트랜잭션은 compileOnly: DB를 쓰지 않는 서비스도 이 라이브러리를 쓰기 때문이다.
dependencies {
    api("org.springframework.boot:spring-boot-autoconfigure")
    compileOnly("org.springframework:spring-jdbc")

    testImplementation("org.springframework:spring-jdbc")
}
