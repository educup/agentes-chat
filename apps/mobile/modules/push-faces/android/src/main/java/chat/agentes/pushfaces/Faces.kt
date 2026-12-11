package chat.agentes.pushfaces

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.min

/**
 * The face a push from someone shows (ADR 0071, addendum of 2026-12-10), round: the one the app saved for them
 * (`push-faces/<id>.png`: an agent's still face on its night sky, a person's photo), else a person's photo at an
 * outside address, else their initial on the app's neutral tile, as `PersonAvatar` draws a person with no photo.
 */
internal object Faces {
  private const val FOLDER = "push-faces"

  /** The side in pixels: a conversation's avatar at the densest screens' 48 dp. */
  private const val PX = 192

  /** A photo fetched for a push is a person's picture: past this it is something else, and the initial shows. */
  private const val MAX_BYTES = 2 * 1024 * 1024
  private const val TIMEOUT_MS = 5_000

  fun directory(context: Context) = File(context.filesDir, FOLDER)

  fun of(context: Context, from: Sender): Bitmap {
    val square = saved(context, from.id) ?: from.photo?.let { fetched(it) } ?: initial(from.name)
    return round(square)
  }

  private fun saved(context: Context, id: String): Bitmap? {
    val file = File(directory(context), "$id.png")
    if (!file.isFile) return null
    return BitmapFactory.decodeFile(file.path)?.let { squared(it) }
  }

  private fun fetched(address: String): Bitmap? {
    return runCatching {
      val connection = URL(address).openConnection() as HttpURLConnection
      try {
        connection.connectTimeout = TIMEOUT_MS
        connection.readTimeout = TIMEOUT_MS
        if (connection.url.protocol != "https" || connection.responseCode !in 200..299) return null
        val out = ByteArrayOutputStream()
        connection.inputStream.use { input ->
          val chunk = ByteArray(16 * 1024)
          while (true) {
            val n = input.read(chunk)
            if (n < 0) break
            out.write(chunk, 0, n)
            if (out.size() > MAX_BYTES) return null
          }
        }
        val bytes = out.toByteArray()
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { squared(it) }
      } finally {
        connection.disconnect()
      }
    }.getOrNull()
  }

  /** The middle square, `PX` a side. */
  private fun squared(source: Bitmap): Bitmap {
    val side = min(source.width, source.height)
    val crop = Bitmap.createBitmap(source, (source.width - side) / 2, (source.height - side) / 2, side, side)
    return Bitmap.createScaledBitmap(crop, PX, PX, true)
  }

  /** Their first letter on the neutral tile of a person with no photo, in its dark scheme (light ink). */
  private fun initial(name: String): Bitmap {
    val bitmap = Bitmap.createBitmap(PX, PX, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val side = PX.toFloat()
    val tile = Paint(Paint.ANTI_ALIAS_FLAG)
    tile.shader =
      LinearGradient(side * 0.3f, 0f, side * 0.7f, side, 0xFF3A3A37.toInt(), 0xFF2A2A28.toInt(), Shader.TileMode.CLAMP)
    canvas.drawRect(0f, 0f, side, side, tile)
    val ink = Paint(Paint.ANTI_ALIAS_FLAG)
    ink.color = 0xFFEFEFEC.toInt()
    ink.textSize = side * 0.42f
    ink.textAlign = Paint.Align.CENTER
    ink.typeface =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        Typeface.create(Typeface.DEFAULT, 600, false)
      } else {
        Typeface.DEFAULT_BOLD
      }
    canvas.drawText(firstLetter(name), side / 2, side / 2 - (ink.descent() + ink.ascent()) / 2, ink)
    return bitmap
  }

  /** The first letter or digit, upper case (an emoji before the name gives way to it); "?" with none. */
  private fun firstLetter(name: String): String {
    var at = 0
    while (at < name.length) {
      val code = name.codePointAt(at)
      if (Character.isLetterOrDigit(code)) return String(Character.toChars(code)).uppercase()
      at += Character.charCount(code)
    }
    return "?"
  }

  private fun round(square: Bitmap): Bitmap {
    val out = Bitmap.createBitmap(PX, PX, Bitmap.Config.ARGB_8888)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    paint.shader = BitmapShader(square, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
    Canvas(out).drawCircle(PX / 2f, PX / 2f, PX / 2f, paint)
    return out
  }
}
