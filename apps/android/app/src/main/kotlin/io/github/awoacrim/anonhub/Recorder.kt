package io.github.awoacrim.anonhub

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import java.io.File

/** One recording from the microphone into a file in the cache: speech for the site to turn into text. */
class Recorder(context: Context) {
  val file: File = File.createTempFile("speech", ".ogg", context.cacheDir)
  private val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else @Suppress("DEPRECATION") MediaRecorder()

  /** Throws when the microphone cannot be had: another app or a call holds it. */
  fun start() {
    recorder.setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
    recorder.setOutputFormat(MediaRecorder.OutputFormat.OGG)
    recorder.setAudioEncoder(MediaRecorder.AudioEncoder.OPUS)
    recorder.setAudioChannels(1)
    recorder.setAudioSamplingRate(16_000)
    recorder.setAudioEncodingBitRate(24_000)
    recorder.setOutputFile(file)
    recorder.prepare()
    recorder.start()
  }

  /** Ends the recording; false when nothing was recorded (stopped at once). */
  fun stop(): Boolean =
    try {
      recorder.stop()
      true
    } catch (_: RuntimeException) {
      false
    } finally {
      recorder.release()
    }

  /** Drops the recording. */
  fun discard() {
    recorder.release()
    file.delete()
  }
}
