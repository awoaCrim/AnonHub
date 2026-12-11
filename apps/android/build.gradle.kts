plugins {
  id("com.android.application") version "9.5.3" apply false
  // AGP's built-in Kotlin compiles with the Kotlin Gradle plugin on this classpath: 2.5, which the Compose, OkHttp and
  // Coil libraries are built with. The Compose compiler plugin always matches it.
  id("org.jetbrains.kotlin.android") version "2.5.0" apply false
  id("org.jetbrains.kotlin.plugin.compose") version "2.5.0" apply false
}
