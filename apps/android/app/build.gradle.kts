import java.util.Properties

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.plugin.compose")
}

// The release key stays on the machine that publishes, never in the repository (like the device client's signing key).
val releaseKey =
  file("${System.getProperty("user.home")}/.config/yesimbot/android-release.properties").takeIf { it.isFile }?.let { source ->
    Properties().apply { source.inputStream().use(::load) }
  }

android {
  namespace = "io.github.awoacrim.anonhub"
  // Compose 1.13 and Coil 3.7 compile against Android 37.1.
  compileSdk { version = release(37) { minorApiLevel = 1 } }

  defaultConfig {
    applicationId = "io.github.awoacrim.anonhub"
    minSdk = 29
    targetSdk = 36
    // The app ships with each AnonHub release (.github/workflows/release.yml passes -PappVersion=<tag without v>):
    // 0.1.25 is versionCode 1025. Local builds without it are 0.0.0, which every release updates.
    val version = providers.gradleProperty("appVersion").orNull ?: "0.0.0"
    val parts = Regex("""^(\d+)\.(\d+)\.(\d+)$""").matchEntire(version)?.groupValues?.drop(1)?.map(String::toInt) ?: error("appVersion is x.y.z, got $version")
    versionCode = maxOf(1, parts[0] * 1_000_000 + parts[1] * 1_000 + parts[2])
    versionName = version
    buildConfigField("String", "RELEASES", "\"https://github.com/awoaCrim/AnonHub/releases\"")
  }

  buildFeatures {
    buildConfig = true
    compose = true
  }

  signingConfigs {
    if (releaseKey != null) {
      create("release") {
        storeFile = file(releaseKey.getProperty("storeFile"))
        storePassword = releaseKey.getProperty("storePassword")
        keyAlias = releaseKey.getProperty("keyAlias")
        keyPassword = releaseKey.getProperty("keyPassword")
      }
    }
  }

  buildTypes {
    debug {
      applicationIdSuffix = ".debug"
      versionNameSuffix = "-debug"
    }
    release {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
      signingConfig = signingConfigs.findByName("release")
    }
  }
}

dependencies {
  implementation(platform("androidx.compose:compose-bom:2026.12.00"))
  implementation("androidx.compose.material3:material3")
  implementation("androidx.compose.ui:ui")
  implementation("androidx.activity:activity-compose:1.13.0")
  implementation("androidx.core:core:1.19.1")
  implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
  implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
  implementation("androidx.webkit:webkit:1.18.0")
  implementation("com.squareup.okhttp3:okhttp:5.5.1")
  implementation("com.squareup.okhttp3:okhttp-sse:5.5.1")
  implementation("io.coil-kt.coil3:coil-compose:3.7.0")
  implementation("io.coil-kt.coil3:coil-network-okhttp:3.7.0")
  implementation("com.mikepenz:multiplatform-markdown-renderer-m3:0.46.0")
}
