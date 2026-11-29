import org.gradle.api.file.FileSystemOperations
import javax.inject.Inject

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// Register generated assets through the variant API so merge, lint and packaging
// all depend on the current shared files, including on symlink-free checkouts.
abstract class PrepareMathAssets : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sourceDirectory: DirectoryProperty
    @get:OutputDirectory
    abstract val outputDirectory: DirectoryProperty
    @get:Inject
    abstract val fileSystemOperations: FileSystemOperations

    @TaskAction
    fun copyAssets() {
        fileSystemOperations.sync {
            from(sourceDirectory) { into("math") }
            into(outputDirectory)
        }
    }
}

androidComponents.onVariants { variant ->
    val prepare = tasks.register<PrepareMathAssets>("prepare${variant.name.replaceFirstChar { it.uppercaseChar() }}MathAssets") {
        sourceDirectory.set(rootProject.layout.projectDirectory.dir("../shared/math"))
        outputDirectory.set(layout.buildDirectory.dir("generated/math-assets/${variant.name}"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(prepare, PrepareMathAssets::outputDirectory)
}

android {
    namespace = "com.orbising.orbis"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.orbising.orbis"
        minSdk = 26
        targetSdk = 35
        versionCode = 64
        versionName = "0.1.63"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // QA 构建用独立包名：与手机上的发布版共存，装测试包不会顶掉发布版。
        // 只有显式传 -PorbisQaBuild=true 时生效，日常与发版构建完全不变。
        manifestPlaceholders["appLabel"] = "@string/app_name"
        if (providers.gradleProperty("orbisQaBuild").orNull == "true") {
            applicationIdSuffix = ".qa"
            versionNameSuffix = "-qa"
            // 两个图标并存时能一眼分清哪个是测试包。
            manifestPlaceholders["appLabel"] = "Orbis QA"
        }
    }

    // 发版签名密钥不进仓库：路径与密码从 ~/.gradle/gradle.properties（或同名 -P 参数）读取。
    // 缺任何一项时 release 直接构建失败，不会悄悄退回各机器各不相同的 debug 签名——
    // 签名一旦变化，已装用户无法覆盖升级。
    val releaseSigning = listOf(
        "ORBIS_RELEASE_STORE_FILE", "ORBIS_RELEASE_STORE_PASSWORD",
        "ORBIS_RELEASE_KEY_ALIAS", "ORBIS_RELEASE_KEY_PASSWORD",
    ).associateWith { providers.gradleProperty(it).orNull }
    signingConfigs {
        create("release") {
            if (releaseSigning.values.all { it != null }) {
                storeFile = file(releaseSigning.getValue("ORBIS_RELEASE_STORE_FILE")!!)
                storePassword = releaseSigning["ORBIS_RELEASE_STORE_PASSWORD"]
                keyAlias = releaseSigning["ORBIS_RELEASE_KEY_ALIAS"]
                keyPassword = releaseSigning["ORBIS_RELEASE_KEY_PASSWORD"]
            }
        }
    }

    buildTypes {
        release {
            val missing = releaseSigning.filterValues { it == null }.keys
            if (missing.isEmpty()) signingConfig = signingConfigs.getByName("release")
            else gradle.taskGraph.whenReady {
                if (allTasks.any { it.project == project && it.name.contains("Release") && it.name.startsWith("package") }) {
                    throw GradleException("Release signing not configured; missing: ${missing.joinToString()}")
                }
            }
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    // Release builds emit both an arm64-v8a primary APK (orbis.apk) and a universal
    // compatibility APK (orbis-universal.apk) with identical versionCode/versionName/signing.
    // Keep debug builds single-APK so existing local debug/smoke scripts keep app-debug.apk.
    val enableAbiSplits = providers.gradleProperty("orbisAbiSplits").orNull == "true" ||
        gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }
    splits {
        abi {
            isEnable = enableAbiSplits
            reset()
            include("arm64-v8a")
            isUniversalApk = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true }

    // 桌面单测与设备测试共用同一份夹具：两个源集互相看不见对方，各存一份拷贝必然漂移。
    sourceSets {
        getByName("test").resources.srcDir("../../shared")
        getByName("test").java.srcDir("src/sharedTest/java")
        getByName("androidTest").java.srcDir("src/sharedTest/java")
        getByName("androidTest").assets.srcDir("../../shared/file-preview-tests")
    }

    // 单测跑在桌面上，`android.util.Log` 这类平台静态方法默认会抛“not mocked”。APP 里
    // 有些排障日志就写在会被单测直接驱动的纯函数里（例如 session.list 的落地诊断），
    // 那是刻意的——手机出问题时 logcat 抓不到，只能靠这些日志定位。允许平台方法返回默认值，
    // 这些日志在单测里变成 no-op，不会把一条诊断变成测试失败。
    testOptions { unitTests.isReturnDefaultValues = true }
}

val relayQuicAar = layout.buildDirectory.file("generated/relayquic/relayquic.aar")
val buildRelayQuic by tasks.registering(Exec::class) {
    val root = rootProject.projectDir.parentFile
    inputs.dir(root.resolve("native/relayquic"))
    inputs.file(root.resolve("scripts/build-relay-quic.py"))
    outputs.file(relayQuicAar)
    commandLine("python3", root.resolve("scripts/build-relay-quic.py"), relayQuicAar.get().asFile, android.sdkDirectory)
}

dependencies {
    implementation(files(relayQuicAar).builtBy(buildRelayQuic))
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.activity:activity-compose:1.10.0")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui")
    implementation("org.commonmark:commonmark:0.24.0")
    implementation("org.mozilla:rhino:1.7.15")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.24.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.24.0")
    implementation("org.commonmark:commonmark-ext-task-list-items:0.24.0")
    implementation("org.commonmark:commonmark-ext-autolink:0.24.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.google.mlkit:barcode-scanning:17.3.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    // E2E 加密的 X25519：直接用 BC 的 RFC 7748 底层 API（不走 JCE provider，
    // 避免与 Android 系统自带的古董版 BC 冲突）。HKDF/HMAC/AES-GCM 用平台自带的 javax.crypto。
    implementation("org.bouncycastle:bcprov-jdk18on:1.79")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")

    debugImplementation("androidx.compose.ui:ui-test-manifest")
    androidTestImplementation(platform("androidx.compose:compose-bom:2024.12.01"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test:core-ktx:1.6.1")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
