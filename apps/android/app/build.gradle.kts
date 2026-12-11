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
    versionCode = 5
    versionName = "2.0"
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
}
