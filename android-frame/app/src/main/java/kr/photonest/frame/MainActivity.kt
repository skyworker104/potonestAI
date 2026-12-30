package kr.photonest.frame

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * PhotoNest 액자 앱 — 태블릿에서 PhotoNest 화면을 전체 화면으로 띄우는 셸 (이슈 #5 B1·B4).
 *
 * 왜(2026-12-29): 크롬으로 띄우면 페이지가 열린 지 정확히 12시간 25분째 크롬이 꺼져 홈 화면으로 돌아갔다(대화·대시보드
 * 기록, 메모리·사진 크기와 무관). 앱이 직접 화면을 잡고, 화면 엔진이 죽으면 다시 띄우고, 런처로 쓰면 앱이 꺼져도
 * 안드로이드가 다시 띄운다. 터치 없이도 소리·마이크가 켜져 새로 불러와도 '헤이 포토'가 바로 동작한다.
 *  - 서버 감시: 30초마다 /api/status, 두 번 연속 응답이 없으면 Termux에 restart.sh 실행을 요청(3분에 한 번까지)
 *  - 설정: 오른쪽 위 모서리를 3초 안에 5번 누르면 — 서버 주소, 런처로 쓰기, 서버 켜기, 새로고침
 */
class MainActivity : Activity() {

    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private lateinit var overlay: TextView
    private val main = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("frame", Context.MODE_PRIVATE) }
    private var pendingPermission: PermissionRequest? = null
    private var failures = 0
    private var lastStartRequest = 0L
    private var loadedOk = false
    private val cornerTaps = ArrayList<Long>()

    private val serverUrl: String
        get() = prefs.getString("server_url", DEFAULT_URL)!!.trimEnd('/')

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)   // 화면 켜짐은 앱이 직접 잡는다
        root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#0F1117")) }
        overlay = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 22f
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(Color.parseColor("#E60F1117"))
            visibility = View.GONE
        }
        setContentView(root)
        createWeb()
        root.addView(overlay, FrameLayout.LayoutParams(-1, -1))
        root.addView(cornerHotspot(), FrameLayout.LayoutParams(dp(72), dp(72), Gravity.TOP or Gravity.END))
        hideSystemBars()
        askPermissions()
        load()
        report("app_start")   // 앱 프로세스가 새로 떴는지(안드로이드가 앱째 죽였는지) 가른다
        main.postDelayed(watch, WATCH_MS)
    }

    // ---------- 화면(WebView) ----------
    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb() {
        web?.let { root.removeView(it); it.destroy() }
        val w = WebView(this)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false   // 새로고침 뒤 터치 없이도 소리·'헤이 포토'
            allowFileAccess = false
            setSupportZoom(false)
            builtInZoomControls = false
            userAgentString = userAgentString + " PhotoNestFrame/1.0"
        }
        w.setBackgroundColor(Color.parseColor("#0F1117"))
        w.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                main.post { grantOrAsk(request) }
            }
        }
        w.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                if (url.startsWith(serverUrl)) { loadedOk = true; overlay.visibility = View.GONE }
            }

            override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
                if (req.isForMainFrame) { loadedOk = false; showStarting(); maybeStartServer(force = true) }
            }

            // 화면 엔진이 죽거나 메모리 때문에 정리되면 새로 만들어 다시 띄운다(앱은 그대로)
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                Log.w(TAG, "render process gone, crashed=${detail.didCrash()}")
                report("render_gone", "\"crashed\": ${detail.didCrash()}")
                main.post { createWeb(); root.bringChildToFront(overlay); load() }
                return true
            }
        }
        root.addView(w, 0, FrameLayout.LayoutParams(-1, -1))
        web = w
    }

    private fun load() {
        loadedOk = false
        web?.loadUrl("$serverUrl/")
    }

    private fun grantOrAsk(request: PermissionRequest) {
        val need = mutableListOf<String>()
        if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) && !has(Manifest.permission.RECORD_AUDIO)) need += Manifest.permission.RECORD_AUDIO
        if (request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE) && !has(Manifest.permission.CAMERA)) need += Manifest.permission.CAMERA
        if (need.isEmpty()) request.grant(request.resources)
        else { pendingPermission = request; requestPermissions(need.toTypedArray(), REQ_MEDIA) }
    }

    private fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun askPermissions() {
        val want = mutableListOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA)
        if (termuxCommandSupported()) want += TERMUX_PERMISSION
        val need = want.filterNot(::has)
        if (need.isNotEmpty()) requestPermissions(need.toTypedArray(), REQ_START)
    }

    /** RUN_COMMAND는 F-Droid·GitHub판 Termux에만 있다 — 구글 플레이판에는 권한 자체가 없다(2026-12-29 태블릿 확인). */
    private fun termuxCommandSupported() = try {
        packageManager.getPermissionInfo(TERMUX_PERMISSION, 0); true
    } catch (e: PackageManager.NameNotFoundException) { false }

    /**
     * 명령을 보낼 수 없는 Termux(플레이판)면 Termux 앱을 잠깐 연다 — 열리면 ~/.bashrc가 ~/.photonest-autostart.sh를 읽어
     * 서버가 꺼져 있을 때만 켠다. 몇 초 뒤 액자 화면으로 돌아온다('다른 앱 위에 표시' 권한이 있어야 확실히 돌아온다).
     */
    private fun openTermuxToStart(quiet: Boolean): Boolean {
        val i = packageManager.getLaunchIntentForPackage("com.termux")
        if (i == null) { overlay.text = getString(R.string.no_termux); return false }
        startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        if (!quiet) Toast.makeText(this, R.string.server_start_sent, Toast.LENGTH_SHORT).show()
        main.postDelayed({
            try {
                startActivity(Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            } catch (e: Exception) { Log.w(TAG, "return to frame failed", e) }
        }, RETURN_MS)
        return true
    }

    override fun onRequestPermissionsResult(code: Int, perms: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, perms, results)
        if (code == REQ_MEDIA) {
            pendingPermission?.let { req ->
                val ok = req.resources.filter {
                    (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && has(Manifest.permission.RECORD_AUDIO)) ||
                        (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && has(Manifest.permission.CAMERA))
                }
                if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
            }
            pendingPermission = null
        }
    }

    // ---------- 서버 감시·켜기 ----------
    private val watch = object : Runnable {
        override fun run() {
            thread {
                val up = ping()
                main.post {
                    if (up) {
                        failures = 0
                        if (!loadedOk) load() else heartbeat()
                    } else {
                        failures++
                        if (failures >= 2) { showStarting(); maybeStartServer(force = false) }
                    }
                    main.postDelayed(this, WATCH_MS)
                }
            }
        }
    }

    /**
     * 화면이 살아 있는지 — 페이지에 짧은 계산을 시키고 HANG_MS 안에 답이 없으면 멈춘 것으로 보고 새로 띄운다.
     * 2026-12-30: 페이지가 열린 지 약 745분째 신호 없이 멈췄는데, '죽음'(onRenderProcessGone)이 아니라 '멈춤'이라
     * 앱이 알아채지 못해 35분 동안 그대로였다. 원인을 가리려고 멈춤·죽음·앱 시작을 서버 기록에 남긴다.
     */
    private fun heartbeat() {
        val w = web ?: return
        val sent = System.currentTimeMillis()
        var answered = false
        w.evaluateJavascript("(function(){return 1})()") { answered = true }
        main.postDelayed({
            if (!answered && web === w && loadedOk) {
                Log.w(TAG, "page not responding — recreate WebView")
                report("hang", "\"wait_ms\": ${System.currentTimeMillis() - sent}")
                createWeb(); root.bringChildToFront(overlay); load()
            }
        }, HANG_MS)
    }

    /** 서버 대시보드 기록(/api/dashboard/sensor)에 한 줄 — 앱 쪽에서 본 화면 상태. */
    private fun report(event: String, extra: String = "") {
        val body = "{\"event\": \"$event\"" + (if (extra.isNotEmpty()) ", $extra" else "") + "}"
        thread {
            try {
                val c = URL("$serverUrl/api/dashboard/sensor").openConnection() as HttpURLConnection
                c.requestMethod = "POST"; c.doOutput = true; c.connectTimeout = 5000; c.readTimeout = 5000
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toByteArray()) }
                c.responseCode; c.disconnect()
            } catch (_: Exception) {}
        }
    }

    private fun ping(): Boolean = try {
        val c = URL("$serverUrl/api/status").openConnection() as HttpURLConnection
        c.connectTimeout = 5000; c.readTimeout = 10000
        val ok = c.responseCode == 200
        c.disconnect(); ok
    } catch (e: Exception) { false }

    private fun maybeStartServer(force: Boolean) {
        val now = System.currentTimeMillis()
        if (!force && now - lastStartRequest < START_GAP_MS) return
        if (force && now - lastStartRequest < 30_000) return
        lastStartRequest = now
        startTermuxServer(quiet = true)
    }

    /** Termux에 restart.sh 실행을 요청한다 — Termux 쪽에 allow-external-apps=true가 있어야 받는다. */
    private fun startTermuxServer(quiet: Boolean): Boolean {
        if (!termuxCommandSupported()) return openTermuxToStart(quiet)
        if (!has(TERMUX_PERMISSION)) {
            if (!quiet) Toast.makeText(this, R.string.termux_perm, Toast.LENGTH_LONG).show()
            return openTermuxToStart(quiet = true)
        }
        return try {
            val i = Intent("com.termux.RUN_COMMAND").apply {
                setClassName("com.termux", "com.termux.app.RunCommandService")
                putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/bash")
                putExtra("com.termux.RUN_COMMAND_ARGUMENTS", arrayOf("-lc", RESTART_CMD))
                putExtra("com.termux.RUN_COMMAND_BACKGROUND", true)
            }
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
            if (!quiet) Toast.makeText(this, R.string.server_start_sent, Toast.LENGTH_SHORT).show()
            true
        } catch (e: Exception) {
            Log.w(TAG, "termux run_command failed", e)
            overlay.text = getString(R.string.no_termux)
            false
        }
    }

    private fun showStarting() {
        if (overlay.visibility != View.VISIBLE) {
            overlay.text = getString(R.string.starting) + "\n\n" + getString(R.string.starting_hint)
            overlay.visibility = View.VISIBLE
        }
    }

    // ---------- 설정(오른쪽 위 모서리 5번) ----------
    @SuppressLint("ClickableViewAccessibility")
    private fun cornerHotspot() = View(this).apply {
        setOnTouchListener { _, e ->
            if (e.action == MotionEvent.ACTION_DOWN) {
                val now = System.currentTimeMillis()
                cornerTaps.add(now)
                cornerTaps.removeAll { now - it > 3000 }
                if (cornerTaps.size >= 5) { cornerTaps.clear(); openSettings() }
            }
            false   // 아래 화면도 터치를 받는다
        }
    }

    private fun openSettings() {
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(8), dp(20), 0) }
        val url = EditText(this).apply { setText(serverUrl); hint = getString(R.string.settings_server) }
        val launcher = CheckBox(this).apply { text = getString(R.string.settings_launcher); isChecked = isLauncherOn() }
        val start = Button(this).apply { text = getString(R.string.settings_start_server); setOnClickListener { startTermuxServer(quiet = false) } }
        val reload = Button(this).apply { text = getString(R.string.settings_reload); setOnClickListener { load() } }
        // Termux를 열었다가 액자로 돌아오려면 백그라운드에서 화면을 띄울 수 있어야 한다
        val overlayPerm = Button(this).apply {
            text = getString(if (Settings.canDrawOverlays(this@MainActivity)) R.string.settings_overlay_ok else R.string.settings_overlay)
            isEnabled = !Settings.canDrawOverlays(this@MainActivity)
            setOnClickListener {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, android.net.Uri.parse("package:$packageName")))
            }
        }
        box.addView(TextView(this).apply { text = getString(R.string.settings_server) })
        box.addView(url); box.addView(launcher); box.addView(start); box.addView(reload); box.addView(overlayPerm)
        AlertDialog.Builder(this)
            .setTitle(R.string.settings)
            .setView(box)
            .setPositiveButton(R.string.settings_save) { _, _ ->
                prefs.edit().putString("server_url", url.text.toString().trim().ifEmpty { DEFAULT_URL }).apply()
                setLauncher(launcher.isChecked)
                load()
            }
            .setNegativeButton(R.string.settings_close, null)
            .show()
    }

    private fun homeAlias() = ComponentName(this, "$packageName.HomeAlias")

    private fun isLauncherOn() =
        packageManager.getComponentEnabledSetting(homeAlias()) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED

    private fun setLauncher(on: Boolean) {
        if (on == isLauncherOn()) return
        packageManager.setComponentEnabledSetting(
            homeAlias(),
            if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
        )
        prefs.edit().putBoolean("launcher", on).apply()
        if (on) {
            Toast.makeText(this, R.string.launcher_pick, Toast.LENGTH_LONG).show()
            try { startActivity(Intent(Settings.ACTION_HOME_SETTINGS)) } catch (_: Exception) {}
        }
    }

    // ---------- 그 밖 ----------
    @Suppress("DEPRECATION")
    private fun hideSystemBars() {
        window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
            View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack()
        else if (!isLauncherOn()) @Suppress("DEPRECATION") super.onBackPressed()   // 런처일 땐 뒤로 가기로 나가지 않는다
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        web?.destroy()
        super.onDestroy()
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    companion object {
        private const val TAG = "PhotoNestFrame"
        const val DEFAULT_URL = "http://localhost:8765"
        private const val WATCH_MS = 30_000L
        private const val START_GAP_MS = 3 * 60_000L
        private const val RETURN_MS = 7_000L   // Termux를 연 뒤 액자로 돌아오기까지
        private const val HANG_MS = 10_000L    // 페이지가 이 안에 답하지 않으면 멈춘 것으로 본다
        private const val REQ_START = 1
        private const val REQ_MEDIA = 2
        private const val TERMUX_PERMISSION = "com.termux.permission.RUN_COMMAND"
        private const val RESTART_CMD = "cd ~/photonestai/potonestai && bash scripts/restart.sh"
    }
}
