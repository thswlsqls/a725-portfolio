import net.ltgt.gradle.errorprone.errorprone

plugins {
    alias(libs.plugins.errorprone) apply false
}

// 모든 Java 프로젝트의 공통 규칙: Java 25, BOM으로 버전 고정, 정적 분석(javac lint + Error Prone).
configure(subprojects.filter { it.childProjects.isEmpty() }) {
    apply(plugin = "java-library")
    apply(plugin = "net.ltgt.errorprone")

    group = "com.bplatform"

    repositories {
        mavenCentral()
    }

    extensions.configure<JavaPluginExtension> {
        toolchain.languageVersion = JavaLanguageVersion.of(25)
    }

    val catalog = rootProject.extensions.getByType<VersionCatalogsExtension>().named("libs")
    dependencies {
        for (bom in listOf("spring-boot-bom", "testcontainers-bom")) {
            "implementation"(platform(catalog.findLibrary(bom).get()))
            "testImplementation"(platform(catalog.findLibrary(bom).get()))
        }
        "errorprone"(catalog.findLibrary("errorprone-core").get())
        "testImplementation"("org.springframework.boot:spring-boot-starter-test")
        "testRuntimeOnly"("org.junit.platform:junit-platform-launcher")
    }

    tasks.withType<JavaCompile>().configureEach {
        options.encoding = "UTF-8"
        options.compilerArgs.addAll(listOf("-parameters", "-Xlint:all,-processing,-serial", "-Werror"))
        options.errorprone {
            disableWarningsInGeneratedCode = true
            // 테스트 코드는 경고만, 본 코드는 Error Prone 경고도 실패로 본다.
            allErrorsAsWarnings = name.contains("Test")
        }
    }

    tasks.withType<Test>().configureEach {
        useJUnitPlatform()
    }
}
