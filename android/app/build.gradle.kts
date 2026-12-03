plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val defaultRelay = providers.gradleProperty("DSH_REMOTE_RELAY").orElse("").get()
require(defaultRelay.isEmpty() || defaultRelay.matches(Regex("https://[A-Za-z0-9.\\-:\\[\\]]+/?"))) {
    "DSH_REMOTE_RELAY must be a bare HTTPS origin."
}

android {
    namespace = "dev.deepseek.remote"
    compileSdk = 36
    compileSdkMinor = 1
    defaultConfig {
        applicationId = "dev.deepseek.pocket.remote"
        minSdk = 26
        targetSdk = 36
        versionCode = 6
        versionName = "1.4.0"
        buildConfigField("String", "DEFAULT_RELAY", "\"$defaultRelay\"")
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildTypes {
        release {
            val keyStore = providers.environmentVariable("DSH_REMOTE_KEYSTORE")
            if (keyStore.isPresent) {
                signingConfigs.create("dshRemote") {
                    storeFile = file(keyStore.get())
                    storePassword = providers.environmentVariable("DSH_REMOTE_STORE_PASSWORD").get()
                    keyAlias = providers.environmentVariable("DSH_REMOTE_KEY_ALIAS").orElse("dsh-remote").get()
                    keyPassword = providers.environmentVariable("DSH_REMOTE_KEY_PASSWORD").get()
                }
                signingConfig = signingConfigs.getByName("dshRemote")
            }
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-compose:1.9.0")
    implementation("androidx.compose.material3:material3:1.4.0")
    implementation("androidx.compose.foundation:foundation:1.10.4")
    implementation("androidx.compose.material:material-icons-extended-android:1.7.8") {
        exclude(group = "androidx.compose.material", module = "material-icons-core")
    }
    implementation("androidx.compose.material:material-icons-core-android:1.7.8")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
    implementation("androidx.lifecycle:lifecycle-viewmodel:2.9.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0") {
        exclude(group = "com.squareup.okio", module = "okio")
    }
    implementation("com.squareup.okio:okio-jvm:3.9.0")
    implementation("org.commonmark:commonmark:0.32.0")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.32.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.32.0")
    implementation("org.commonmark:commonmark-ext-task-list-items:0.32.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
