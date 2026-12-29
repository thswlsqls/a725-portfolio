// 작업자 가운데 임대 루프만 옮긴 것. 실제 처리기(빌드·검증·배포)는 넣지 않았다.
dependencies {
    implementation(project(":libs:kernel"))
    implementation(project(":libs:jobs"))
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    compileOnly("com.fasterxml.jackson.core:jackson-annotations")    // 상태 확인 클래스의 애너테이션 경고를 없앤다
    testCompileOnly("com.fasterxml.jackson.core:jackson-annotations")
}
