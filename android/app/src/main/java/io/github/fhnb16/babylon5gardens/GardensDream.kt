package io.github.fhnb16.babylon5gardens

import android.service.dreams.DreamService
import android.view.KeyEvent

class GardensDream : DreamService() {
    private var station: StationView? = null

    override fun onCreate() {
        super.onCreate()
        // Start loading as early as possible: the WebView begins fetching and compiling the page
        // here, before the dream window is attached (rendering starts once it is).
        station = StationView(this, true, true) { finish() }
        active = true
        station?.resumeTimers() // timers are process-wide; the Activity may have paused them
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        isInteractive = true
        isFullscreen = true
        isScreenBright = true
        station?.let { setContentView(it) }
        Updates.schedule(this)
    }

    override fun dispatchKeyEvent(event: KeyEvent) =
        station?.routeKey(event) == true || super.dispatchKeyEvent(event)

    override fun onDetachedFromWindow() {
        releaseStation()
        super.onDetachedFromWindow()
    }

    override fun onDestroy() {
        releaseStation()
        super.onDestroy()
    }

    private fun releaseStation() {
        station?.release()
        station = null
        active = false
    }

    companion object {
        /** True while a screensaver WebView exists in this process (the Activity must not pause shared timers). */
        @Volatile var active = false
            private set
    }
}
