package com.igbot.mobile

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.util.Base64
import android.util.LruCache
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.EditorInfo
import android.widget.*
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.Future

class MainActivity : Activity() {
    private lateinit var settings: Settings
    private lateinit var backButton: ImageButton
    private lateinit var heading: TextView
    private lateinit var headingMeta: TextView
    private lateinit var headerBadge: TextView
    private lateinit var tabBar: LinearLayout
    private lateinit var tabButtons: Map<ReviewTab, TabViews>
    private lateinit var statusBanner: TextView
    private lateinit var list: RecyclerView
    private lateinit var livePanel: LinearLayout
    private lateinit var liveDot: View
    private lateinit var liveStatus: TextView
    private lateinit var liveImage: ImageView
    private lateinit var liveTapDot: View
    private lateinit var liveOverlay: LinearLayout
    private lateinit var liveSpinner: ProgressBar
    private lateinit var liveOverlayMessage: TextView
    private lateinit var liveActionButton: TextView
    private lateinit var liveInput: EditText
    private lateinit var swipe: SwipeRefreshLayout
    private lateinit var content: View
    private lateinit var connectionScreen: LinearLayout
    private lateinit var connectionSpinner: ProgressBar
    private lateinit var connectionMessage: TextView
    private val adapter = Cards()
    private val io = Executors.newSingleThreadExecutor()
    private val images = Executors.newFixedThreadPool(3)
    private val imageJobs = mutableMapOf<ImageView, Future<*>>()
    private val cache = object : LruCache<String, Bitmap>(20 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }
    private val drafts = mutableMapOf<String, String>()
    private val editDrafts = mutableMapOf<String, String>()
    private val variants = mutableMapOf<String, String>()
    private var account: String? = null
    private var activeTab: ReviewTab? = null
    private var busy = false
    private var generation = 0
    private var data: JSONObject? = null
    private var lastServerName: String = "igbot"
    private var liveSocket: MonitorSocket? = null
    private var liveReady = false
    private var liveGeneration = 0
    private var livePageW = 0
    private var livePageH = 0
    private var liveConnectedAccount: String? = null
    private var lastLiveResize: Pair<Int, Int>? = null
    private val liveResizeTask = Runnable { sendLiveResize() }
    private var editPollRunning = false
    private val editPollTask = Runnable { pollEdits() }

    private data class TabViews(val container: LinearLayout, val title: TextView, val count: TextView)

    // Color palette
    private val bgColor = Color.parseColor("#0D1117")
    private val surfaceColor = Color.parseColor("#161B22")
    private val surfaceAltColor = Color.parseColor("#0F141B")
    private val borderColor = Color.parseColor("#262F3D")
    private val textPrimary = Color.parseColor("#F0F4F8")
    private val textSecondary = Color.parseColor("#9AA5B4")
    private val textMuted = Color.parseColor("#6E7B8C")
    private val accent = Color.parseColor("#7CB3FF")
    private val accentBg = Color.parseColor("#182C46")
    private val accentBorder = Color.parseColor("#2E5584")
    private val approveBg = Color.parseColor("#173B2A")
    private val approveBorder = Color.parseColor("#2D6E4E")
    private val approveText = Color.parseColor("#8FF0B3")
    private val rejectBg = Color.parseColor("#2D191E")
    private val rejectBorder = Color.parseColor("#5A2A34")
    private val rejectText = Color.parseColor("#F5989D")
    private val warnBg = Color.parseColor("#332611")
    private val warnBorder = Color.parseColor("#66491C")
    private val warnText = Color.parseColor("#F7C670")
    private val ghostBg = Color.parseColor("#1F2633")
    private val ghostBorder = Color.parseColor("#303B4D")
    private val ghostText = Color.parseColor("#D7E0EC")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        settings = Settings(this)
        account = savedInstanceState?.getString("account")
        activeTab = ReviewTab.fromKind(savedInstanceState?.getString("activeTab"))
        savedInstanceState?.getBundle("drafts")?.let { bundle -> bundle.keySet().forEach { drafts[it] = bundle.getString(it).orEmpty() } }
        savedInstanceState?.getBundle("editDrafts")?.let { bundle -> bundle.keySet().forEach { editDrafts[it] = bundle.getString(it).orEmpty() } }
        savedInstanceState?.getBundle("variants")?.let { bundle -> bundle.keySet().forEach { variants[it] = bundle.getString(it).orEmpty() } }

        val root = column().apply {
            setBackgroundColor(bgColor)
        }

        // Top app bar
        val topBar = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(8))
        }
        backButton = iconButton(R.drawable.ic_back, "Back to inbox") {
            if (!busy && account != null) goInbox()
        }.apply {
            visibility = View.GONE
            (layoutParams as? LinearLayout.LayoutParams)?.marginEnd = dp(10)
        }
        topBar.addView(backButton, LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginEnd = dp(10) })

        val titleStack = column().apply {
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        val titleRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        heading = TextView(this).apply {
            text = "igbot"
            textSize = 21f
            setTextColor(textPrimary)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        titleRow.addView(heading, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { weight = 0f })
        headerBadge = pill("", accentBg, accentBorder, accent).apply {
            visibility = View.GONE
        }
        titleRow.addView(headerBadge, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) })
        titleStack.addView(titleRow)

        headingMeta = TextView(this).apply {
            textSize = 12.5f
            setTextColor(textSecondary)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            visibility = View.GONE
        }
        titleStack.addView(headingMeta, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) })
        topBar.addView(titleStack)

        val refreshBtn = iconButton(R.drawable.ic_refresh, "Refresh") {
            if (!busy) {
                if (activeTab == ReviewTab.LIVE && account != null) {
                    disconnectLive()
                    connectLive(account!!)
                }
                refresh()
            }
        }
        val settingsBtn = iconButton(R.drawable.ic_settings, "Settings") { if (!busy) settingsDialog() }
        topBar.addView(refreshBtn, LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginStart = dp(8) })
        topBar.addView(settingsBtn, LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginStart = dp(6) })
        root.addView(topBar)

        // Segmented review tab bar (Posts / Comments / Follows / Live)
        tabBar = row().apply {
            visibility = View.GONE
            background = roundedBox(surfaceAltColor, borderColor, 12)
            setPadding(dp(4), dp(4), dp(4), dp(4))
        }
        val tabWeights = mapOf(
            ReviewTab.POSTS to 0.95f,
            ReviewTab.COMMENTS to 1.22f,
            ReviewTab.FOLLOWS to 1.05f,
            ReviewTab.LIVE to 0.78f,
        )
        val tabsMap = linkedMapOf<ReviewTab, TabViews>()
        for (tab in ReviewTab.values()) {
            val container = row().apply {
                gravity = Gravity.CENTER
                setPadding(dp(3), dp(9), dp(3), dp(9))
                isClickable = true
                isFocusable = true
                setOnClickListener { if (!busy) selectTab(tab) }
            }
            val titleView = TextView(this).apply {
                text = tab.label
                textSize = 12.5f
                setTextColor(textSecondary)
                maxLines = 1
            }
            val countView = TextView(this).apply {
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(5), dp(1), dp(5), dp(1))
                visibility = View.GONE
            }
            container.addView(titleView)
            container.addView(countView, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(4) })
            tabBar.addView(container, LinearLayout.LayoutParams(0, WRAP_CONTENT, tabWeights[tab] ?: 1f))
            tabsMap[tab] = TabViews(container, titleView, countView)
        }
        tabButtons = tabsMap
        root.addView(tabBar, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            setMargins(dp(16), dp(2), dp(16), dp(8))
        })

        // Status / error banner
        statusBanner = TextView(this).apply {
            textSize = 13f
            setTextColor(textSecondary)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            visibility = View.GONE
        }
        root.addView(statusBanner, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            setMargins(dp(16), 0, dp(16), dp(8))
        })

        // Main card list
        list = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@MainActivity)
            adapter = this@MainActivity.adapter
            itemAnimator = null
            clipToPadding = false
            setPadding(dp(16), dp(4), dp(16), dp(24))
        }
        root.addView(list, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))

        // Native live browser panel (shown when Live tab is selected)
        livePanel = buildLivePanel().apply { visibility = View.GONE }
        root.addView(livePanel, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        content = root

        // First-load connection screen
        connectionSpinner = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(accent)
        }
        connectionMessage = TextView(this).apply {
            text = "Connecting to igbot…"
            textSize = 16f
            setTextColor(textSecondary)
            gravity = Gravity.CENTER
            setLineSpacing(0f, 1.25f)
            setPadding(0, dp(20), 0, dp(20))
        }
        val connectionTitle = TextView(this).apply {
            text = "igbot"
            textSize = 28f
            setTextColor(textPrimary)
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, dp(16))
        }
        connectionScreen = column().apply {
            setBackgroundColor(bgColor)
            gravity = Gravity.CENTER
            setPadding(dp(32), 0, dp(32), 0)
            addView(connectionTitle)
            addView(connectionSpinner)
            addView(connectionMessage)
            addView(styledButton("Server settings", ghostBg, ghostBorder, ghostText) { if (!busy) settingsDialog() },
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(6) })
        }

        val frame = FrameLayout(this).apply {
            setBackgroundColor(bgColor)
            addView(root, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(connectionScreen, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }
        swipe = SwipeRefreshLayout(this).apply {
            setColorSchemeColors(accent)
            setProgressBackgroundColorSchemeColor(surfaceColor)
            addView(frame, ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            setOnChildScrollUpCallback { _, _ ->
                busy ||
                    (content.visibility == View.VISIBLE && (livePanel.visibility == View.VISIBLE || list.canScrollVertically(-1)))
            }
            setOnRefreshListener { refresh() }
        }
        setContentView(swipe)
        refresh()
    }

    override fun onStart() {
        super.onStart()
        InboxWorker.foreground = true
        val acc = account
        if (acc != null && activeTab == ReviewTab.LIVE && settings.server.isNotBlank() && liveSocket == null) {
            connectLive(acc)
        }
        if (acc != null && hasRunningEdits(data)) scheduleEditPoll()
    }
    override fun onStop() {
        InboxWorker.foreground = false
        stopEditPoll()
        disconnectLive()
        super.onStop()
    }
    override fun onDestroy() {
        generation++
        stopEditPoll()
        disconnectLive()
        io.shutdownNow()
        images.shutdownNow()
        super.onDestroy()
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // Do not discard a draft or an in-flight approval when a notification is tapped.
        if (!busy && account == null) refresh()
    }
    override fun onSaveInstanceState(out: Bundle) {
        out.putString("account", account)
        out.putString("activeTab", activeTab?.kind)
        out.putBundle("drafts", Bundle().apply { drafts.forEach { (k, v) -> putString(k, v) } })
        out.putBundle("editDrafts", Bundle().apply { editDrafts.forEach { (k, v) -> putString(k, v) } })
        out.putBundle("variants", Bundle().apply { variants.forEach { (k, v) -> putString(k, v) } })
        super.onSaveInstanceState(out)
    }
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (busy) return
        if (account != null) goInbox() else super.onBackPressed()
    }

    private fun goInbox() {
        stopEditPoll()
        disconnectLive()
        account = null
        activeTab = null
        adapter.submitList(emptyList())
        refresh()
    }

    private fun openAccount(username: String, initialTab: ReviewTab? = null) {
        if (busy) return
        stopEditPoll()
        disconnectLive()
        account = username
        activeTab = initialTab
        adapter.submitList(emptyList())
        refresh()
    }

    private fun selectTab(tab: ReviewTab) {
        if (activeTab == tab) return
        if (tab != ReviewTab.LIVE) disconnectLive()
        activeTab = tab
        val name = account ?: return
        val currentData = data ?: return
        renderReview(currentData, name)
        if (tab != ReviewTab.LIVE) list.scrollToPosition(0)
    }

    private enum class BannerKind { MUTED, INFO, WARN, ERROR }

    private fun showBanner(text: String?, kind: BannerKind = BannerKind.MUTED) {
        if (text.isNullOrBlank()) {
            statusBanner.visibility = View.GONE
            return
        }
        statusBanner.visibility = View.VISIBLE
        statusBanner.text = text
        when (kind) {
            BannerKind.MUTED -> {
                statusBanner.background = null
                statusBanner.setPadding(dp(2), 0, dp(2), dp(2))
                statusBanner.setTextColor(textMuted)
            }
            BannerKind.INFO -> {
                statusBanner.background = roundedBox(accentBg, accentBorder, 10)
                statusBanner.setPadding(dp(12), dp(8), dp(12), dp(8))
                statusBanner.setTextColor(accent)
            }
            BannerKind.WARN -> {
                statusBanner.background = roundedBox(warnBg, warnBorder, 10)
                statusBanner.setPadding(dp(12), dp(8), dp(12), dp(8))
                statusBanner.setTextColor(warnText)
            }
            BannerKind.ERROR -> {
                statusBanner.background = roundedBox(rejectBg, rejectBorder, 10)
                statusBanner.setPadding(dp(12), dp(8), dp(12), dp(8))
                statusBanner.setTextColor(rejectText)
            }
        }
    }

    private fun <T> request(
        message: String,
        work: () -> T,
        onFailure: (Throwable) -> Unit = {
            showBanner("${it.message ?: "Couldn't reach igbot."}\nYour drafts are safe. Swipe down to reconnect before retrying.", BannerKind.ERROR)
        },
        done: (T) -> Unit,
    ) {
        if (busy) return
        val token = ++generation
        busy = true
        if (data != null) showBanner(message, BannerKind.INFO)
        io.execute {
            val result = runCatching(work)
            runOnUiThread {
                if (isDestroyed || token != generation) return@runOnUiThread
                busy = false
                swipe.isEnabled = true
                swipe.isRefreshing = false
                result.onSuccess(done).onFailure(onFailure)
            }
        }
    }

    private data class Loaded(val server: ServerConnection, val account: String?, val data: JSONObject)

    private fun refresh() {
        if (busy) return
        val saved = settings.server
        val name = account
        if (data == null) {
            content.visibility = View.GONE
            connectionScreen.visibility = View.VISIBLE
            connectionSpinner.visibility = if (swipe.isRefreshing) View.GONE else View.VISIBLE
            connectionMessage.text = "Finding igbot on your Wi-Fi…"
        } else {
            swipe.isRefreshing = true
        }
        request("Refreshing…", {
            val server = Api.connect(this, saved)
            val selected = if (saved.isNotBlank() && saved != server.url) null else name
            val result = Api(this, server.url).json(if (selected == null) "/mobile/inbox" else "/review/${Api.segment(selected)}")
            Loaded(server, selected, result)
        }, onFailure = {
            connectionSpinner.visibility = View.GONE
            val message = "${it.message ?: "Couldn't connect to igbot."}\n\nSwipe down to retry"
            if (data == null) connectionMessage.text = message else showBanner(message, BannerKind.ERROR)
        }) { loaded ->
            if (saved != loaded.server.url) {
                synchronized(InboxWorker.lock) { settings.save(loaded.server.url, settings.threshold, settings.enabled) }
                cache.evictAll()
                adapter.submitList(emptyList())
            }
            lastServerName = loaded.server.name
            account = loaded.account
            val selected = loaded.account
            val result = loaded.data
            data = result
            connectionScreen.visibility = View.GONE
            content.visibility = View.VISIBLE
            InboxWorker.schedule(this)
            if (settings.enabled && Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
                !settings.prefs.getBoolean("notificationAsked", false)
            ) {
                settings.prefs.edit().putBoolean("notificationAsked", true).apply()
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            }
            if (selected == null) renderInbox(result) else renderReview(result, selected)
        }
    }

    private fun renderInbox(result: JSONObject) {
        disconnectLive()
        livePanel.visibility = View.GONE
        list.visibility = View.VISIBLE
        backButton.visibility = View.GONE
        tabBar.visibility = View.GONE
        if (result.optString("service") != "igbot" || result.optInt("apiVersion") != 1) {
            heading.text = "igbot"
            headerBadge.visibility = View.GONE
            headingMeta.visibility = View.GONE
            showBanner("Update the igbot server to use the Android app.", BannerKind.ERROR)
            return
        }
        val total = result.getInt("total")
        heading.text = "igbot"
        headerBadge.visibility = View.VISIBLE
        if (total > 0) {
            headerBadge.text = "$total waiting"
            headerBadge.background = roundedBox(accentBg, accentBorder, 999)
            headerBadge.setTextColor(accent)
        } else {
            headerBadge.text = "All caught up"
            headerBadge.background = roundedBox(approveBg, approveBorder, 999)
            headerBadge.setTextColor(approveText)
        }
        headingMeta.visibility = View.VISIBLE
        headingMeta.text = "$lastServerName · notify at ${settings.threshold}"

        when {
            !settings.enabled -> showBanner("Queue reminders are paused in Settings.", BannerKind.WARN)
            !InboxWorker.allowed(this) -> showBanner("Notifications are off. Enable them in Settings to get alerts.", BannerKind.WARN)
            else -> showBanner(null)
        }
        synchronized(InboxWorker.lock) {
            if (total < settings.threshold) {
                settings.reminder(ReminderPolicy.State())
                getSystemService(NotificationManager::class.java).cancel(InboxWorker.NOTIFICATION)
            }
        }
        val rows = result.getJSONArray("accounts").objects()
            .sortedByDescending { it.getInt("total") }
            .map { Card("account", it.getString("username"), it.toString()) }
        if (rows.isEmpty()) {
            adapter.submitList(listOf(Card("empty", "inbox", JSONObject()
                .put("title", "No accounts yet")
                .put("subtitle", "Add an Instagram account on your computer to start reviewing here.")
                .toString())))
        } else {
            adapter.submitList(rows)
        }
    }

    private fun renderReview(result: JSONObject, name: String) {
        backButton.visibility = View.VISIBLE
        tabBar.visibility = View.VISIBLE
        headerBadge.visibility = View.GONE
        heading.text = "@$name"
        showBanner(null)

        val queued = result.optJSONArray("queue")?.objects()?.map { it.optString("key") }.orEmpty().toSet()
        val editsObj = result.optJSONObject("edits")
        if (hasRunningEdits(result)) scheduleEditPoll() else stopEditPoll()

        val waitingByTab = linkedMapOf<ReviewTab, List<Card>>()
        for (tab in ReviewTab.queueTabs) {
            val items = result.optJSONArray(tab.kind)?.objects().orEmpty().filter {
                it.optString("status", "pending") in listOf("pending", "uncertain") &&
                    (tab != ReviewTab.FOLLOWS || "follow:${it.getString("username")}" !in queued)
            }.map {
                val id = it.optString("id", it.optString("username"))
                val editJson = if (tab == ReviewTab.POSTS) editsObj?.optJSONObject(id)?.toString().orEmpty() else ""
                Card(tab.kind, id, it.toString(), editJson)
            }
            waitingByTab[tab] = items
        }

        val counts = waitingByTab.mapValues { it.value.size }
        val totalWaiting = counts.values.sum()
        val approvedPosts = result.optJSONArray("threads")?.objects()?.count { it.optString("status") == "approved" } ?: 0
        val approvedComments = result.optJSONArray("comments")?.objects()?.count { it.optString("status") == "approved" } ?: 0

        val currentTab = activeTab ?: ReviewTabs.defaultTab(counts).also { activeTab = it }
        updateTabBar(currentTab, counts)

        headingMeta.visibility = View.VISIBLE
        headingMeta.text = when (currentTab) {
            ReviewTab.POSTS -> "${counts[ReviewTab.POSTS] ?: 0} waiting · $approvedPosts approved for carousel"
            ReviewTab.COMMENTS -> "${counts[ReviewTab.COMMENTS] ?: 0} waiting · $approvedComments approved"
            ReviewTab.FOLLOWS -> "${counts[ReviewTab.FOLLOWS] ?: 0} follow suggestions"
            ReviewTab.LIVE -> "Live account browser · tap to click, drag to scroll"
        }

        if (currentTab == ReviewTab.LIVE) {
            list.visibility = View.GONE
            livePanel.visibility = View.VISIBLE
            if (liveSocket == null || liveConnectedAccount != name) connectLive(name)
            return
        }

        disconnectLive()
        livePanel.visibility = View.GONE
        list.visibility = View.VISIBLE

        val visible = waitingByTab[currentTab].orEmpty()
        if (visible.isEmpty()) {
            val next = ReviewTabs.nextTabWithItems(currentTab, counts)
            val emptyPayload = JSONObject().apply {
                if (totalWaiting == 0) {
                    put("title", "All caught up")
                    put("subtitle", "Approved items stay on their posting schedule.")
                    put("action", "inbox")
                    put("actionLabel", "Back to Inbox")
                } else if (next != null) {
                    val nextCount = counts[next] ?: 0
                    put("title", "No ${currentTab.label.lowercase()} waiting")
                    put("subtitle", "You still have $nextCount ${next.label.lowercase()} waiting to review.")
                    put("action", next.kind)
                    put("actionLabel", "Review $nextCount ${next.label.lowercase()} →")
                } else {
                    put("title", "Nothing waiting here")
                    put("subtitle", "Swipe down to refresh.")
                }
            }
            adapter.submitList(listOf(Card("empty", currentTab.kind, emptyPayload.toString())))
        } else {
            adapter.submitList(visible)
        }
    }

    private fun updateTabBar(selected: ReviewTab, counts: Map<ReviewTab, Int>) {
        for ((tab, views) in tabButtons) {
            val isSelected = tab == selected
            val n = counts[tab] ?: 0
            views.container.background = if (isSelected) roundedBox(Color.parseColor("#24344B"), Color.parseColor("#3B5A84"), 9) else null
            views.title.setTextColor(if (isSelected) textPrimary else textSecondary)
            views.title.setTypeface(null, if (isSelected) Typeface.BOLD else Typeface.NORMAL)
            if (n > 0) {
                views.count.visibility = View.VISIBLE
                views.count.text = n.toString()
                views.count.background = roundedBox(
                    if (isSelected) Color.parseColor("#355074") else Color.parseColor("#212936"),
                    0,
                    999,
                )
                views.count.setTextColor(if (isSelected) Color.WHITE else accent)
            } else {
                views.count.visibility = View.GONE
            }
        }
    }

    private fun hasRunningEdits(result: JSONObject?): Boolean {
        val edits = result?.optJSONObject("edits") ?: return false
        val keys = edits.keys()
        while (keys.hasNext()) {
            if (edits.optJSONObject(keys.next())?.optBoolean("running") == true) return true
        }
        return false
    }

    private fun scheduleEditPoll() {
        if (editPollRunning) return
        editPollRunning = true
        list.postDelayed(editPollTask, 3000L)
    }

    private fun stopEditPoll() {
        editPollRunning = false
        if (::list.isInitialized) list.removeCallbacks(editPollTask)
    }

    private fun pollEdits() {
        editPollRunning = false
        val name = account ?: return
        val base = settings.server
        if (isDestroyed || base.isBlank()) return
        if (busy) {
            scheduleEditPoll()
            return
        }
        val token = generation
        io.execute {
            val fresh = runCatching { Api(this, base).json("/review/${Api.segment(name)}") }.getOrNull()
            runOnUiThread {
                if (isDestroyed || account != name || token != generation) return@runOnUiThread
                if (fresh != null) {
                    data = fresh
                    renderReview(fresh, name)
                } else if (hasRunningEdits(data)) {
                    scheduleEditPoll()
                }
            }
        }
    }

    private fun startClaudeEdit(card: Card, mediaId: String, instruction: String) {
        val name = account ?: return
        val variantKey = "${settings.server}/$name/${card.kind}/${card.id}"
        variants[variantKey] = "modified"
        val api = Api(this, settings.server)
        request("Asking Claude to edit…", {
            api.json(
                "/review/${Api.segment(name)}/threads/${Api.segment(card.id)}/edit",
                "POST",
                JSONObject().put("mediaId", mediaId).put("instruction", instruction),
            )
            api.json("/review/${Api.segment(name)}")
        }) {
            editDrafts.remove(card.id)
            data = it
            renderReview(it, name)
        }
    }

    private fun editPostDialog(card: Card, mediaId: String, hasModified: Boolean) {
        val box = column().apply {
            setBackgroundColor(surfaceColor)
            setPadding(dp(20), dp(14), dp(20), dp(8))
        }
        box.addView(
            label(
                "Describe what to change (optional). Leave blank and Claude will pick a different punchline.",
                13.5f,
                textSecondary,
            ),
        )
        val input = styledInput(
            initial = editDrafts[card.id].orEmpty(),
            placeholder = "e.g. punchline about exams",
            description = "Edit instruction",
            singleLine = false,
            type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES,
        ).apply {
            minLines = 3
            maxLines = 6
            filters = arrayOf(InputFilter.LengthFilter(500))
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { editDrafts[card.id] = s.toString() }
                override fun afterTextChanged(s: Editable?) {}
            })
        }
        box.addView(input, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })

        val dialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle(if (hasModified) "Edit again with Claude" else "Edit with Claude")
            .setView(box)
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Ask Claude") { _, _ ->
                if (!busy) startClaudeEdit(card, mediaId, input.text.toString().trim())
            }
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(accent)
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(textSecondary)
        }
        dialog.show()
    }

    private fun mutate(card: Card, suffix: String, body: JSONObject = JSONObject()) {
        val name = account ?: return
        val api = Api(this, settings.server)
        request("Saving…", {
            api.json("/review/${Api.segment(name)}/${card.kind}/${Api.segment(card.id)}$suffix", "POST", body)
            api.json("/review/${Api.segment(name)}")
        }) {
            data = it
            renderReview(it, name)
        }
    }

    private fun settingsDialog() {
        val box = column().apply {
            setBackgroundColor(surfaceColor)
            setPadding(dp(20), dp(16), dp(20), dp(8))
        }
        box.addView(label("Wi-Fi connection", 16f, textPrimary, bold = true))
        box.addView(label("Swipe down in the app to connect automatically. A manual address is optional.", 13f, textSecondary))
        val url = styledInput(
            initial = settings.server,
            placeholder = "http://192.168.1.20:5000",
            description = "Server address",
            singleLine = true,
            type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI,
        )
        box.addView(url, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) })
        val hint = label("Leave blank to auto-find igbot on this Wi-Fi (port 5000).", 12f, textMuted)
        box.addView(hint, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(4); bottomMargin = dp(14) })

        box.addView(label("Queue reminders", 16f, textPrimary, bold = true))
        box.addView(label("Notify when waiting items reach this count", 13f, textSecondary))
        val threshold = styledInput(
            initial = settings.threshold.toString(),
            placeholder = "10",
            description = "Notification threshold",
            singleLine = true,
            type = InputType.TYPE_CLASS_NUMBER,
        )
        box.addView(threshold, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8); bottomMargin = dp(10) })

        val enabled = Switch(this).apply {
            text = "Enable reminders"
            setTextColor(textPrimary)
            textSize = 14.5f
            isChecked = settings.enabled
            setPadding(0, dp(4), 0, dp(4))
        }
        box.addView(enabled)
        box.addView(label("Alerts at the threshold, then backs off 1h, 2h, 4h, and 8h apart. Resets when the queue drops below the threshold.", 12f, textMuted))

        if (!InboxWorker.allowed(this)) {
            box.addView(
                styledButton("Enable Android notifications", warnBg, warnBorder, warnText) {
                    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
                    } else {
                        startActivity(Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName))
                    }
                },
                LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) },
            )
        }

        val dialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Settings")
            .setView(ScrollView(this).apply { setBackgroundColor(surfaceColor); addView(box) })
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Save", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(accent)
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(textSecondary)
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val base = runCatching { url.text.toString().trim().let { if (it.isBlank()) "" else Api.normalize(it) } }
                    .getOrElse { hint.text = it.message; hint.setTextColor(rejectText); return@setOnClickListener }
                val count = threshold.text.toString().toIntOrNull()
                if (count == null || count !in 1..10000) {
                    threshold.error = "Choose 1–10000"
                    return@setOnClickListener
                }
                val changedServer = base != settings.server
                synchronized(InboxWorker.lock) { settings.save(base, count, enabled.isChecked) }
                InboxWorker.schedule(this)
                dialog.dismiss()
                if (changedServer) {
                    disconnectLive()
                    account = null
                    activeTab = null
                    data = null
                    cache.evictAll()
                    adapter.submitList(emptyList())
                }
                refresh()
            }
        }
        dialog.show()
    }

    private data class Card(val kind: String, val id: String, val json: String, val editJson: String = "")
    private inner class Holder(val box: LinearLayout) : RecyclerView.ViewHolder(box)

    private inner class Cards : ListAdapter<Card, Holder>(object : DiffUtil.ItemCallback<Card>() {
        override fun areItemsTheSame(a: Card, b: Card) = a.kind == b.kind && a.id == b.id
        override fun areContentsTheSame(a: Card, b: Card) = a == b
    }) {
        override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(column().apply {
            layoutParams = RecyclerView.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = dp(12) }
            setPadding(dp(16), dp(14), dp(16), dp(14))
            background = roundedBox(surfaceColor, borderColor, 16)
        })

        override fun onViewRecycled(holder: Holder) {
            cancelImages(holder.box)
            super.onViewRecycled(holder)
        }

        override fun onBindViewHolder(holder: Holder, position: Int) {
            cancelImages(holder.box)
            val card = getItem(position)
            val item = JSONObject(card.json)
            val box = holder.box
            box.removeAllViews()
            box.setOnClickListener(null)
            box.isClickable = false
            box.background = roundedBox(surfaceColor, borderColor, 16)

            when (card.kind) {
                "empty" -> bindEmpty(box, item)
                "account" -> bindAccount(box, card.id, item)
                "threads" -> bindPost(holder, box, card, item)
                "comments" -> bindComment(box, card, item)
                "suggestions" -> bindFollow(box, card, item)
            }
        }
    }

    private fun bindEmpty(box: LinearLayout, item: JSONObject) {
        box.gravity = Gravity.CENTER_HORIZONTAL
        box.setPadding(dp(24), dp(36), dp(24), dp(36))
        box.addView(TextView(this).apply {
            text = item.optString("title", "All caught up")
            textSize = 18f
            setTextColor(textPrimary)
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
        })
        item.optString("subtitle").takeIf { it.isNotBlank() }?.let { sub ->
            box.addView(TextView(this).apply {
                text = sub
                textSize = 14f
                setTextColor(textSecondary)
                gravity = Gravity.CENTER
                setLineSpacing(0f, 1.2f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(6) })
        }
        val actionKind = item.optString("action")
        val actionLabel = item.optString("actionLabel")
        if (actionKind.isNotBlank() && actionLabel.isNotBlank()) {
            box.addView(
                styledButton(actionLabel, accentBg, accentBorder, accent) {
                    if (busy) return@styledButton
                    if (actionKind == "inbox") goInbox()
                    else ReviewTab.fromKind(actionKind)?.let { selectTab(it) }
                },
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(18) },
            )
        }
    }

    private fun bindAccount(box: LinearLayout, username: String, item: JSONObject) {
        box.gravity = Gravity.START
        box.setPadding(dp(16), dp(14), dp(16), dp(14))
        box.background = rippleBox(surfaceColor, borderColor, 16)
        box.isClickable = true
        box.setOnClickListener { openAccount(username) }

        val total = item.getInt("total")
        val posts = item.getInt("posts")
        val comments = item.getInt("comments")
        val follows = item.getInt("follows")
        val rawStatus = item.optString("status", "STOPPED")
        val needsHuman = item.optBoolean("needsHuman")

        // Header row: @username + total badge + chevron
        val head = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val nameStack = column().apply {
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        nameStack.addView(TextView(this).apply {
            text = "@$username"
            textSize = 17.5f
            setTextColor(textPrimary)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        })
        val statusRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val dotColor = when (rawStatus) {
            "IDLE" -> Color.parseColor("#4ADE80")
            "NEEDS_HUMAN" -> Color.parseColor("#FBBF24")
            "ERROR" -> Color.parseColor("#F87171")
            "STARTING", "BUSY" -> accent
            else -> textMuted
        }
        statusRow.addView(View(this).apply {
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dotColor) }
        }, LinearLayout.LayoutParams(dp(7), dp(7)).apply { marginEnd = dp(6) })
        statusRow.addView(TextView(this).apply {
            text = when (rawStatus) {
                "NEEDS_HUMAN" -> "Needs security check"
                "STOPPED" -> "Not running"
                "STARTING" -> "Starting…"
                "BUSY" -> "Working"
                "IDLE" -> "Running"
                else -> rawStatus.lowercase().replace('_', ' ')
            }
            textSize = 12.5f
            setTextColor(if (needsHuman) warnText else textSecondary)
        })
        nameStack.addView(statusRow, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(3) })
        head.addView(nameStack)

        val countPill = if (total > 0) {
            pill("$total waiting", accentBg, accentBorder, accent)
        } else {
            pill("Caught up", approveBg, approveBorder, approveText)
        }
        head.addView(countPill, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) })
        head.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_chevron_right)
            contentDescription = null
        }, LinearLayout.LayoutParams(dp(20), dp(20)).apply { marginStart = dp(4) })
        box.addView(head, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Quick-jump category chips
        val chipsScroll = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false }
        val chips = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val categories = listOf(
            Triple(ReviewTab.POSTS, posts, if (posts == 1) "post" else "posts"),
            Triple(ReviewTab.COMMENTS, comments, if (comments == 1) "comment" else "comments"),
            Triple(ReviewTab.FOLLOWS, follows, if (follows == 1) "follow" else "follows"),
        )
        var addedChip = false
        for ((tab, count, unit) in categories) {
            val active = count > 0
            val chip = pill(
                "$count $unit",
                if (active) ghostBg else surfaceAltColor,
                if (active) ghostBorder else borderColor,
                if (active) textPrimary else textMuted,
            ).apply {
                if (active) {
                    background = rippleBox(ghostBg, ghostBorder, 999)
                    setOnClickListener { openAccount(username, tab) }
                }
            }
            chips.addView(chip, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                if (addedChip) marginStart = dp(6)
            })
            addedChip = true
        }
        if (rawStatus != "STOPPED") {
            val liveChip = pill(
                "● Live",
                if (needsHuman) warnBg else approveBg,
                if (needsHuman) warnBorder else approveBorder,
                if (needsHuman) warnText else approveText,
            ).apply {
                background = rippleBox(
                    if (needsHuman) warnBg else approveBg,
                    if (needsHuman) warnBorder else approveBorder,
                    999,
                )
                setOnClickListener { openAccount(username, ReviewTab.LIVE) }
            }
            chips.addView(liveChip, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                if (addedChip) marginStart = dp(6)
            })
        }
        chipsScroll.addView(chips)
        box.addView(chipsScroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })

        if (needsHuman) {
            val alertBox = row().apply {
                gravity = Gravity.CENTER_VERTICAL
                background = roundedBox(warnBg, warnBorder, 12)
                setPadding(dp(12), dp(10), dp(10), dp(10))
            }
            alertBox.addView(TextView(this).apply {
                text = "Security check required"
                textSize = 13f
                setTextColor(warnText)
                setTypeface(null, Typeface.BOLD)
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            alertBox.addView(
                compactButton("Open live view →", Color.parseColor("#4B3616"), warnBorder, warnText) {
                    openAccount(username, ReviewTab.LIVE)
                },
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) },
            )
            box.addView(alertBox, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })
        }
    }

    private fun bindPost(holder: Holder, box: LinearLayout, card: Card, item: JSONObject) {
        box.gravity = Gravity.START
        box.setPadding(dp(16), dp(14), dp(16), dp(14))

        val acc = account ?: return
        val version = item.optInt("version")
        val key = "${settings.server}/$acc/${card.kind}/${card.id}/$version"
        val variantKey = "${settings.server}/$acc/${card.kind}/${card.id}"
        val uncertain = item.optString("status") == "uncertain"
        val modified = item.optJSONObject("modified")
        var variant = variants[variantKey] ?: item.optString("published").takeIf { it == "modified" } ?: "original"
        if (modified == null) variant = "original"

        val mediaList = if (variant == "modified") modified!!.optJSONArray("media") else item.optJSONArray("media")
        val media = mediaList?.optJSONObject(0)
        val isVideo = media?.optString("kind") == "video"

        // Top metadata bar: badge + source link
        val topRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val badgeLabel = if (isVideo) "REEL" else "POST"
        topRow.addView(
            pill(
                badgeLabel,
                if (isVideo) Color.parseColor("#251D3A") else ghostBg,
                if (isVideo) Color.parseColor("#4C387A") else ghostBorder,
                if (isVideo) Color.parseColor("#C9B2FF") else ghostText,
            ),
        )
        if (uncertain) {
            topRow.addView(
                pill("CHECK RESULT", warnBg, warnBorder, warnText),
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(6) },
            )
        }
        topRow.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        item.optString("source").takeIf { it.isNotBlank() }?.let { src ->
            topRow.addView(compactButton("Source ↗", ghostBg, ghostBorder, accent) { browse(src) })
        }
        box.addView(topRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Segmented Original / Modified toggle when a modified version exists
        if (modified != null) {
            val toggleTray = row().apply {
                background = roundedBox(surfaceAltColor, borderColor, 10)
                setPadding(dp(3), dp(3), dp(3), dp(3))
            }
            for ((value, labelText) in listOf("original" to "Original", "modified" to "Modified")) {
                val selected = variant == value
                val seg = TextView(this).apply {
                    text = labelText
                    textSize = 13f
                    gravity = Gravity.CENTER
                    setTextColor(if (selected) textPrimary else textSecondary)
                    setTypeface(null, if (selected) Typeface.BOLD else Typeface.NORMAL)
                    setPadding(dp(10), dp(7), dp(10), dp(7))
                    background = if (selected) roundedBox(Color.parseColor("#24344B"), Color.parseColor("#3B5A84"), 8) else null
                    setOnClickListener {
                        if (variant != value) {
                            variants[variantKey] = value
                            val index = holder.bindingAdapterPosition
                            if (index != RecyclerView.NO_POSITION) adapter.notifyItemChanged(index)
                        }
                    }
                }
                toggleTray.addView(seg, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            }
            box.addView(toggleTray, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })

            if (variant == "modified") {
                modified.optString("note").takeIf { it.isNotBlank() }?.let { note ->
                    box.addView(TextView(this).apply {
                        text = note
                        textSize = 12.5f
                        setTextColor(accent)
                        background = roundedBox(surfaceAltColor, accentBorder, 10)
                        setPadding(dp(10), dp(8), dp(10), dp(8))
                        setLineSpacing(0f, 1.2f)
                    }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) })
                }
            }
        }

        // Media preview (image or inline video thumbnail + play overlay)
        if (media != null) {
            val mediaId = media.getString("id")
            val streamPath = ReviewTabs.mediaStreamPath(acc, card.id, mediaId)

            val mediaFrame = FrameLayout(this).apply {
                background = roundedBox(Color.parseColor("#080B10"), borderColor, 14)
                clipToOutline = true
            }
            val preview = ImageView(this).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                contentDescription = if (isVideo) "Video thumbnail. Tap to play." else "Post preview. Tap for full size."
            }
            mediaFrame.addView(preview, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

            val spinner = ProgressBar(this).apply {
                indeterminateTintList = ColorStateList.valueOf(accent)
            }
            mediaFrame.addView(spinner, FrameLayout.LayoutParams(dp(30), dp(30), Gravity.CENTER))

            if (isVideo) {
                val scrim = View(this).apply { setBackgroundColor(Color.argb(72, 0, 0, 0)) }
                mediaFrame.addView(scrim, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

                val playCircle = FrameLayout(this).apply {
                    background = GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(Color.argb(200, 13, 17, 23))
                        setStroke(dp(1.5f), Color.argb(200, 255, 255, 255))
                    }
                    addView(ImageView(this@MainActivity).apply {
                        setImageResource(R.drawable.ic_play)
                        contentDescription = null
                    }, FrameLayout.LayoutParams(dp(30), dp(30), Gravity.CENTER).apply { leftMargin = dp(2) })
                }
                mediaFrame.addView(playCircle, FrameLayout.LayoutParams(dp(58), dp(58), Gravity.CENTER))

                val tapHint = pill("Tap to play", Color.argb(190, 13, 17, 23), Color.argb(90, 255, 255, 255), textPrimary)
                mediaFrame.addView(tapHint, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.START).apply {
                    setMargins(dp(10), dp(10), dp(10), dp(10))
                })

                mediaFrame.setOnClickListener { playVideo(settings.server + streamPath) }
                loadInlineThumbnail(preview, "thumb:${settings.server}$streamPath", media.optString("thumbnail"), spinner)
            } else {
                loadImage(preview, streamPath, spinner)
            }

            if (variant == "modified") {
                val modBadge = pill("MODIFIED", Color.argb(220, 24, 44, 70), accentBorder, accent)
                mediaFrame.addView(modBadge, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.END).apply {
                    setMargins(dp(10), dp(10), dp(10), dp(10))
                })
            }

            box.addView(mediaFrame, LinearLayout.LayoutParams(MATCH_PARENT, dp(290)).apply { topMargin = dp(12) })
        }

        // Source note (brief description of what the meme/reel is)
        item.optString("note").takeIf { it.isNotBlank() }?.let { note ->
            box.addView(TextView(this).apply {
                text = note
                textSize = 13f
                setTextColor(textSecondary)
                setLineSpacing(0f, 1.2f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }

        bindResultBanner(box, item)

        if (uncertain) {
            bindUncertainActions(box, card, version)
        } else {
            val edit = styledInput(
                initial = drafts[key] ?: item.optString("caption"),
                placeholder = "Caption (optional)",
                description = "Caption",
                singleLine = false,
                type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES,
            ).apply {
                minLines = 2
                maxLines = 5
                filters = arrayOf(InputFilter.LengthFilter(2200))
                addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { drafts[key] = s.toString() }
                    override fun afterTextChanged(s: Editable?) {}
                })
            }
            box.addView(edit, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })

            val actions = row()
            actions.addView(
                styledButton("Reject", rejectBg, rejectBorder, rejectText) {
                    if (!busy) mutate(card, "/reject", JSONObject().put("version", version))
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(8) },
            )
            actions.addView(
                styledButton("Approve", approveBg, approveBorder, approveText) {
                    if (!busy) {
                        mutate(
                            card,
                            "/approve",
                            JSONObject().put("version", version).put("caption", edit.text.toString()).put("variant", variant),
                        )
                    }
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.25f),
            )
            box.addView(actions, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })

            // Claude AI edit status / trigger
            val origMedia = item.optJSONArray("media")?.optJSONObject(0)
            val editState = card.editJson.takeIf { it.isNotBlank() }?.let { runCatching { JSONObject(it) }.getOrNull() }
            if (editState?.optBoolean("running") == true) {
                val runningRow = row().apply {
                    gravity = Gravity.CENTER_VERTICAL
                    background = roundedBox(accentBg, accentBorder, 10)
                    setPadding(dp(12), dp(10), dp(12), dp(10))
                }
                runningRow.addView(ProgressBar(this).apply {
                    indeterminateTintList = ColorStateList.valueOf(accent)
                }, LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginEnd = dp(10) })
                val msg = editState.optString("message").ifBlank { "Claude is editing…" }
                val instr = editState.optString("instruction").takeIf { it.isNotBlank() }
                runningRow.addView(TextView(this).apply {
                    text = if (instr != null) "$msg (“$instr”)" else msg
                    textSize = 13f
                    setTextColor(accent)
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                box.addView(runningRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
            } else if (origMedia != null) {
                val errMsg = editState?.optString("message")?.takeIf { it.isNotBlank() }
                if (errMsg != null) {
                    box.addView(TextView(this).apply {
                        text = errMsg
                        textSize = 12.5f
                        setTextColor(rejectText)
                        background = roundedBox(rejectBg, rejectBorder, 10)
                        setPadding(dp(10), dp(8), dp(10), dp(8))
                    }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
                }
                val origMediaId = origMedia.getString("id")
                box.addView(
                    styledButton(
                        if (modified != null) "Ask Claude for another edit" else "Edit with Claude",
                        ghostBg,
                        ghostBorder,
                        accent,
                    ) {
                        if (!busy) editPostDialog(card, origMediaId, modified != null)
                    },
                    LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) },
                )
            }
        }
    }

    private fun bindComment(box: LinearLayout, card: Card, item: JSONObject) {
        box.gravity = Gravity.START
        box.setPadding(dp(16), dp(14), dp(16), dp(14))

        val acc = account ?: return
        val version = item.optInt("version")
        val key = "${settings.server}/$acc/${card.kind}/${card.id}/$version"
        val uncertain = item.optString("status") == "uncertain"

        // Top metadata bar: origin pill + View post link
        val topRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val originLabel = ReviewTabs.originLabel(item.optString("origin"))
        topRow.addView(pill(originLabel, ghostBg, ghostBorder, ghostText))
        if (uncertain) {
            topRow.addView(
                pill("CHECK RESULT", warnBg, warnBorder, warnText),
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(6) },
            )
        }
        topRow.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        item.optString("target").takeIf { it.isNotBlank() }?.let { target ->
            topRow.addView(compactButton("View post ↗", ghostBg, ghostBorder, accent) { browse(target) })
        }
        box.addView(topRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Post context
        item.optString("context").takeIf { it.isNotBlank() }?.let { ctx ->
            box.addView(TextView(this).apply {
                text = ctx
                textSize = 14f
                setTextColor(Color.parseColor("#C7D1DE"))
                setLineSpacing(0f, 1.28f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }

        // Quoted comment if replying to someone
        item.optJSONObject("replyTo")?.let { reply ->
            val quoteRow = row().apply {
                background = roundedBox(surfaceAltColor, borderColor, 10)
                setPadding(dp(10), dp(10), dp(12), dp(10))
            }
            quoteRow.addView(View(this).apply {
                background = roundedBox(accent, 0, 2)
            }, LinearLayout.LayoutParams(dp(3), MATCH_PARENT).apply { marginEnd = dp(10) })
            val quoteText = column().apply { layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f) }
            quoteText.addView(TextView(this).apply {
                text = "@${reply.optString("author")}"
                textSize = 12.5f
                setTextColor(accent)
                setTypeface(null, Typeface.BOLD)
            })
            quoteText.addView(TextView(this).apply {
                text = reply.optString("text")
                textSize = 13.5f
                setTextColor(textPrimary)
                setLineSpacing(0f, 1.22f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) })
            quoteRow.addView(quoteText)
            box.addView(quoteRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }

        bindResultBanner(box, item)

        if (uncertain) {
            bindUncertainActions(box, card, version)
        } else {
            val edit = styledInput(
                initial = drafts[key] ?: item.optString("text"),
                placeholder = "Write a comment…",
                description = "Comment",
                singleLine = false,
                type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES,
            ).apply {
                minLines = 2
                maxLines = 5
                filters = arrayOf(InputFilter.LengthFilter(2200))
                addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { drafts[key] = s.toString() }
                    override fun afterTextChanged(s: Editable?) {}
                })
            }
            box.addView(edit, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })

            val actions = row()
            actions.addView(
                styledButton("Reject", rejectBg, rejectBorder, rejectText) {
                    if (!busy) mutate(card, "/reject", JSONObject().put("version", version))
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(8) },
            )
            actions.addView(
                styledButton("Approve", approveBg, approveBorder, approveText) {
                    if (!busy) mutate(card, "/approve", JSONObject().put("version", version).put("text", edit.text.toString()))
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.25f),
            )
            box.addView(actions, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })
        }
    }

    private fun bindFollow(box: LinearLayout, card: Card, item: JSONObject) {
        box.gravity = Gravity.START
        box.setPadding(dp(16), dp(14), dp(16), dp(14))

        val head = row().apply { gravity = Gravity.CENTER_VERTICAL }
        val whoStack = column().apply { layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f) }
        whoStack.addView(TextView(this).apply {
            text = "@${card.id}"
            textSize = 17.5f
            setTextColor(textPrimary)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        })
        item.optString("via").takeIf { it.isNotBlank() }?.let { via ->
            whoStack.addView(TextView(this).apply {
                text = "Found via $via"
                textSize = 12.5f
                setTextColor(textMuted)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) })
        }
        head.addView(whoStack)
        head.addView(
            compactButton("Profile ↗", ghostBg, ghostBorder, accent) {
                browse("https://www.instagram.com/${Api.segment(card.id)}/")
            },
            LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) },
        )
        box.addView(head, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        item.optString("reason").takeIf { it.isNotBlank() }?.let { reason ->
            box.addView(TextView(this).apply {
                text = reason
                textSize = 14f
                setTextColor(Color.parseColor("#C7D1DE"))
                setLineSpacing(0f, 1.25f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }

        item.optJSONArray("evidence")?.takeIf { it.length() > 0 }?.let { evidence ->
            val scroll = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false }
            val chipRow = row()
            for (i in 0 until evidence.length()) {
                val url = evidence.getString(i)
                chipRow.addView(
                    compactButton("Post ${i + 1} ↗", surfaceAltColor, borderColor, textSecondary) { browse(url) },
                    LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { if (i > 0) marginStart = dp(6) },
                )
            }
            scroll.addView(chipRow)
            box.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }

        bindResultBanner(box, item)

        val actions = row()
        actions.addView(
            styledButton("Dismiss", rejectBg, rejectBorder, rejectText) { if (!busy) mutate(card, "/dismiss") },
            LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(8) },
        )
        actions.addView(
            styledButton("Follow", accentBg, accentBorder, accent) { if (!busy) mutate(card, "/follow") },
            LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.25f),
        )
        box.addView(actions, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })
    }

    private fun bindResultBanner(box: LinearLayout, item: JSONObject) {
        item.optString("result").takeIf { it.isNotBlank() }?.let { res ->
            box.addView(TextView(this).apply {
                text = res
                textSize = 12.5f
                setTextColor(warnText)
                background = roundedBox(warnBg, warnBorder, 10)
                setPadding(dp(10), dp(8), dp(10), dp(8))
                setLineSpacing(0f, 1.2f)
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
        }
    }

    private fun bindUncertainActions(box: LinearLayout, card: Card, version: Int) {
        box.addView(TextView(this).apply {
            text = "Check Instagram before deciding whether this was posted."
            textSize = 13.5f
            setTextColor(warnText)
        }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })

        val actions = row()
        for ((index, pair) in listOf("Not posted" to false, "It posted" to true).withIndex()) {
            val (title, posted) = pair
            actions.addView(
                styledButton(
                    title,
                    if (posted) approveBg else ghostBg,
                    if (posted) approveBorder else ghostBorder,
                    if (posted) approveText else ghostText,
                ) {
                    if (!busy) {
                        AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                            .setMessage("Confirm: $title? For a carousel, this resolves all its items.")
                            .setNegativeButton("Cancel", null)
                            .setPositiveButton("Confirm") { _, _ ->
                                mutate(card, "/resolve", JSONObject().put("version", version).put("posted", posted))
                            }
                            .show()
                    }
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { if (index == 0) marginEnd = dp(8) },
            )
        }
        box.addView(actions, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })
    }

    private fun cancelImages(view: View) {
        if (view is ImageView) {
            view.tag = null
            imageJobs.remove(view)?.cancel(true)
        } else if (view is ViewGroup) {
            for (i in 0 until view.childCount) cancelImages(view.getChildAt(i))
        }
    }

    private fun loadInlineThumbnail(view: ImageView, key: String, base64: String, spinner: ProgressBar) {
        imageJobs.remove(view)?.cancel(true)
        view.tag = key
        if (base64.isBlank()) {
            spinner.visibility = View.GONE
            return
        }
        cache.get(key)?.let {
            spinner.visibility = View.GONE
            view.setImageBitmap(it)
            return
        }
        spinner.visibility = View.VISIBLE
        imageJobs[view] = images.submit {
            val bitmap = runCatching {
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            }.getOrNull()
            if (bitmap != null) cache.put(key, bitmap)
            runOnUiThread {
                if (!isDestroyed && view.tag == key) {
                    imageJobs.remove(view)
                    spinner.visibility = View.GONE
                    if (bitmap != null) view.setImageBitmap(bitmap)
                }
            }
        }
    }

    private fun loadImage(view: ImageView, path: String, spinner: ProgressBar) {
        imageJobs.remove(view)?.cancel(true)
        val base = settings.server
        val key = base + path
        view.tag = key

        view.setOnClickListener {
            cache.get(key)?.let { bitmap ->
                val wrapper = FrameLayout(this).apply {
                    setBackgroundColor(Color.BLACK)
                    setPadding(dp(8), dp(8), dp(8), dp(8))
                    addView(ImageView(this@MainActivity).apply {
                        setImageBitmap(bitmap)
                        adjustViewBounds = true
                        contentDescription = "Full post preview"
                    }, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER))
                }
                AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                    .setView(wrapper)
                    .setPositiveButton("Close", null)
                    .show()
            }
        }

        cache.get(key)?.let {
            spinner.visibility = View.GONE
            view.setImageBitmap(it)
            return
        }

        spinner.visibility = View.VISIBLE
        imageJobs[view] = images.submit {
            val bitmap = runCatching {
                val bytes = Api(this, base).image(path)
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1280) sample *= 2
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
            }.getOrNull()
            if (bitmap != null) cache.put(key, bitmap)
            runOnUiThread {
                if (!isDestroyed && view.tag == key) {
                    imageJobs.remove(view)
                    spinner.visibility = View.GONE
                    if (bitmap != null) {
                        view.setImageBitmap(bitmap)
                    } else {
                        view.contentDescription = "Preview unavailable. Tap to retry."
                        view.setImageResource(android.R.drawable.ic_menu_report_image)
                        view.setOnClickListener { loadImage(view, path, spinner) }
                    }
                }
            }
        }
    }

    private fun playVideo(url: String) {
        if (runCatching { Api(this, settings.server).wifi() }.isFailure) {
            showBanner("Connect to Wi-Fi to play this video.", BannerKind.WARN)
            return
        }
        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }
        val video = VideoView(this)
        val loading = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(accent)
        }
        container.addView(video, FrameLayout.LayoutParams(MATCH_PARENT, dp(420), Gravity.CENTER))
        container.addView(loading, FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER))

        val dialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setView(container)
            .setNegativeButton("Close", null)
            .create()
        dialog.setOnDismissListener { video.stopPlayback() }
        dialog.show()
        video.setMediaController(MediaController(this).apply { setAnchorView(video) })
        video.setOnPreparedListener { mp ->
            loading.visibility = View.GONE
            mp.isLooping = true
            video.start()
        }
        video.setOnErrorListener { _, _, _ ->
            showBanner("Couldn't play this video. Check Wi-Fi and try again.", BannerKind.ERROR)
            dialog.dismiss()
            true
        }
        video.setVideoURI(Uri.parse(url))
    }

    private fun browse(url: String) {
        val uri = Uri.parse(url)
        if (uri.scheme !in listOf("https", "http")) return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            .onFailure { showBanner("No browser is available to open this link.", BannerKind.WARN) }
    }

    // ---- Native live browser view ----

    private fun buildLivePanel(): LinearLayout {
        val panel = column().apply {
            setPadding(dp(16), dp(2), dp(16), dp(12))
        }

        // Compact status bar
        val bar = row().apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(4), dp(2), dp(4), dp(8))
        }
        liveDot = View(this).apply {
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(textMuted) }
        }
        bar.addView(liveDot, LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(7) })
        liveStatus = TextView(this).apply {
            text = "Connecting…"
            textSize = 12.5f
            setTextColor(textSecondary)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        bar.addView(liveStatus, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        bar.addView(
            compactButton("Reconnect", ghostBg, ghostBorder, ghostText) {
                val acc = account ?: return@compactButton
                disconnectLive()
                connectLive(acc)
            },
            LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) },
        )
        panel.addView(bar, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Live screen container
        val viewport = FrameLayout(this).apply {
            background = roundedBox(Color.parseColor("#080B10"), borderColor, 14)
            clipToOutline = true
        }
        liveImage = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Live account browser"
            addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                if (liveReady) {
                    removeCallbacks(liveResizeTask)
                    postDelayed(liveResizeTask, 150L)
                }
            }
        }
        installLiveTouch(liveImage)
        viewport.addView(liveImage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

        liveTapDot = View(this).apply {
            visibility = View.GONE
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(90, 124, 179, 255))
                setStroke(dp(2), accent)
            }
        }
        viewport.addView(liveTapDot, FrameLayout.LayoutParams(dp(26), dp(26)))

        liveSpinner = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(accent)
        }
        liveOverlayMessage = TextView(this).apply {
            text = "Connecting to browser…"
            textSize = 14.5f
            setTextColor(textSecondary)
            gravity = Gravity.CENTER
            setLineSpacing(0f, 1.25f)
        }
        liveActionButton = styledButton("Start account", accentBg, accentBorder, accent) {}
        liveActionButton.visibility = View.GONE
        liveOverlay = column().apply {
            gravity = Gravity.CENTER
            setBackgroundColor(Color.argb(215, 8, 11, 16))
            setPadding(dp(24), dp(24), dp(24), dp(24))
            addView(liveSpinner)
            addView(liveOverlayMessage, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) })
            addView(liveActionButton, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = dp(14) })
        }
        viewport.addView(liveOverlay, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        panel.addView(viewport, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))

        // Keyboard input row
        val inputRow = row().apply { gravity = Gravity.CENTER_VERTICAL }
        liveInput = styledInput(
            initial = "",
            placeholder = "Type into browser…",
            description = "Type text into the live browser",
            singleLine = true,
            type = InputType.TYPE_CLASS_TEXT,
        ).apply {
            imeOptions = EditorInfo.IME_ACTION_SEND
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_SEND || actionId == EditorInfo.IME_ACTION_DONE) {
                    sendLiveInputText()
                    true
                } else false
            }
        }
        inputRow.addView(liveInput, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(8) })
        inputRow.addView(
            styledButton("Send", accentBg, accentBorder, accent) { sendLiveInputText() },
            LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT),
        )
        panel.addView(inputRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(10) })

        // Quick-key chips row
        val keyScroll = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false }
        val keysRow = row()
        val quickKeys = listOf(
            "Enter" to "Enter",
            "⌫" to "Backspace",
            "Tab" to "Tab",
            "Esc" to "Escape",
            "↑" to "ArrowUp",
            "↓" to "ArrowDown",
            "PgUp" to "PageUp",
            "PgDn" to "PageDown",
        )
        for ((index, pair) in quickKeys.withIndex()) {
            val (labelText, keyName) = pair
            keysRow.addView(
                compactButton(labelText, surfaceColor, borderColor, ghostText) {
                    sendLive(JSONObject().put("type", "key").put("key", keyName))
                },
                LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { if (index > 0) marginStart = dp(6) },
            )
        }
        keyScroll.addView(keysRow)
        panel.addView(keyScroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) })

        return panel
    }

    private fun sendLiveInputText() {
        val value = liveInput.text.toString()
        if (value.isEmpty()) return
        sendLive(JSONObject().put("type", "text").put("text", value))
        liveInput.setText("")
    }

    @android.annotation.SuppressLint("ClickableViewAccessibility")
    private fun installLiveTouch(view: ImageView) {
        val slop = ViewConfiguration.get(this).scaledTouchSlop
        var downX = 0f
        var downY = 0f
        var lastX = 0f
        var lastY = 0f
        var dragging = false
        var lastScrollAt = 0L

        view.setOnTouchListener { v, event ->
            if (liveSocket == null || livePageW <= 0 || livePageH <= 0) return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    v.parent?.requestDisallowInterceptTouchEvent(true)
                    downX = event.x
                    downY = event.y
                    lastX = event.x
                    lastY = event.y
                    dragging = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dxTotal = event.x - downX
                    val dyTotal = event.y - downY
                    if (!dragging && (kotlin.math.abs(dxTotal) > slop || kotlin.math.abs(dyTotal) > slop)) {
                        dragging = true
                    }
                    if (dragging) {
                        val now = System.currentTimeMillis()
                        if (now - lastScrollAt >= 45L) {
                            val rect = liveImageRect(view)
                            val scaleX = if (rect != null && rect.width() > 0f) livePageW.toDouble() / rect.width() else 1.0
                            val scaleY = if (rect != null && rect.height() > 0f) livePageH.toDouble() / rect.height() else 1.0
                            val scrollX = (lastX - event.x) * scaleX
                            val scrollY = (lastY - event.y) * scaleY
                            lastX = event.x
                            lastY = event.y
                            lastScrollAt = now
                            sendLive(JSONObject().put("type", "scroll").put("x", scrollX).put("y", scrollY))
                        }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragging) {
                        val mapped = mapLivePoint(view, event.x, event.y)
                        if (mapped != null) {
                            flashTapDot(event.x, event.y)
                            sendLive(JSONObject().put("type", "click").put("x", mapped.first).put("y", mapped.second))
                        }
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun liveImageRect(view: ImageView): RectF? {
        val drawable = view.drawable ?: return null
        val rect = RectF(0f, 0f, drawable.intrinsicWidth.toFloat(), drawable.intrinsicHeight.toFloat())
        view.imageMatrix.mapRect(rect)
        return rect.takeIf { it.width() > 0f && it.height() > 0f }
    }

    private fun mapLivePoint(view: ImageView, touchX: Float, touchY: Float): Pair<Double, Double>? {
        val rect = liveImageRect(view) ?: return null
        if (!rect.contains(touchX, touchY)) return null
        val pageX = ((touchX - rect.left) / rect.width()) * livePageW
        val pageY = ((touchY - rect.top) / rect.height()) * livePageH
        return pageX.toDouble() to pageY.toDouble()
    }

    private fun sendLiveResize() {
        val sock = liveSocket ?: return
        if (!liveReady) return
        val wPx = liveImage.width
        val hPx = liveImage.height
        if (wPx <= 0 || hPx <= 0) return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val w = (wPx / density).toInt().coerceIn(360, 1280)
        val h = (hPx / density).toInt().coerceIn(400, 1600)
        val dpr = density.coerceIn(1f, 3f).toDouble()
        val size = w to h
        if (lastLiveResize == size) return
        lastLiveResize = size
        sock.send(JSONObject().put("type", "resize").put("width", w).put("height", h).put("dpr", dpr).toString())
    }

    private fun flashTapDot(x: Float, y: Float) {
        val half = dp(13).toFloat()
        liveTapDot.x = x - half
        liveTapDot.y = y - half
        liveTapDot.alpha = 1f
        liveTapDot.scaleX = 0.7f
        liveTapDot.scaleY = 0.7f
        liveTapDot.visibility = View.VISIBLE
        liveTapDot.animate().cancel()
        liveTapDot.animate()
            .scaleX(1.35f)
            .scaleY(1.35f)
            .alpha(0f)
            .setDuration(260)
            .withEndAction { liveTapDot.visibility = View.GONE }
            .start()
    }

    private fun sendLive(payload: JSONObject) {
        liveSocket?.send(payload.toString())
    }

    private fun setLiveIndicator(dotColor: Int, text: String) {
        liveDot.background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dotColor) }
        liveStatus.text = text
    }

    private fun showLiveOverlay(message: String, loading: Boolean, buttonLabel: String? = null, onClick: (() -> Unit)? = null) {
        liveOverlay.visibility = View.VISIBLE
        liveSpinner.visibility = if (loading) View.VISIBLE else View.GONE
        liveOverlayMessage.text = message
        if (buttonLabel != null && onClick != null) {
            liveActionButton.visibility = View.VISIBLE
            liveActionButton.text = buttonLabel
            liveActionButton.setOnClickListener { onClick() }
        } else {
            liveActionButton.visibility = View.GONE
        }
    }

    private fun connectLive(name: String) {
        disconnectLive()
        val base = settings.server
        if (base.isBlank()) {
            setLiveIndicator(rejectText, "No server connected")
            showLiveOverlay("Connect to igbot on Wi-Fi first.", loading = false)
            return
        }
        val token = ++liveGeneration
        liveConnectedAccount = name
        livePageW = 0
        livePageH = 0
        liveImage.setImageDrawable(null)
        setLiveIndicator(accent, "Connecting to @$name…")
        showLiveOverlay("Connecting to @$name's browser…", loading = true)

        val wsBase = when {
            base.startsWith("https://") -> "wss://" + base.removePrefix("https://")
            base.startsWith("http://") -> "ws://" + base.removePrefix("http://")
            else -> "ws://$base"
        }
        val uri = URI("$wsBase/monitor/${Api.segment(name)}")
        val api = Api(this, base)
        val socket = MonitorSocket(
            uri = uri,
            openSocket = { host, port, tls -> api.openLocalSocket(host, port, tls) },
            onOpen = {
                runOnUiThread {
                    if (isDestroyed || token != liveGeneration) return@runOnUiThread
                    liveReady = true
                    setLiveIndicator(accent, "Waiting for frame…")
                    if (liveImage.width > 0 && liveImage.height > 0) sendLiveResize()
                    else liveImage.post { sendLiveResize() }
                }
            },
            onMessage = { raw ->
                val parsed = runCatching { JSONObject(raw) }.getOrNull() ?: return@MonitorSocket
                val b64 = parsed.optString("data")
                if (b64.isEmpty()) return@MonitorSocket
                val w = parsed.optInt("width", 0)
                val h = parsed.optInt("height", 0)
                val bitmap = runCatching {
                    val bytes = Base64.decode(b64, Base64.DEFAULT)
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }.getOrNull() ?: return@MonitorSocket
                runOnUiThread {
                    if (isDestroyed || token != liveGeneration) return@runOnUiThread
                    livePageW = if (w > 0) w else bitmap.width
                    livePageH = if (h > 0) h else bitmap.height
                    liveImage.setImageBitmap(bitmap)
                    liveOverlay.visibility = View.GONE
                    setLiveIndicator(Color.parseColor("#4ADE80"), "Live · ${livePageW}×${livePageH}")
                }
            },
            onClosed = { code, reason ->
                runOnUiThread {
                    if (isDestroyed || token != liveGeneration) return@runOnUiThread
                    liveReady = false
                    liveSocket = null
                    if (code == 1008 || reason.contains("not running", ignoreCase = true)) {
                        setLiveIndicator(textMuted, "@$name isn't running")
                        showLiveOverlay("@$name isn't running right now.", loading = false, buttonLabel = "Start @$name") {
                            startLiveAccount(name)
                        }
                    } else {
                        setLiveIndicator(warnText, "Disconnected")
                        showLiveOverlay(reason.ifBlank { "Live stream disconnected." }, loading = false, buttonLabel = "Reconnect") {
                            connectLive(name)
                        }
                    }
                }
            },
            onError = { err ->
                runOnUiThread {
                    if (isDestroyed || token != liveGeneration) return@runOnUiThread
                    liveReady = false
                    liveSocket = null
                    setLiveIndicator(rejectText, "Connection error")
                    showLiveOverlay(err.message ?: "Couldn't open live view.", loading = false, buttonLabel = "Retry") {
                        connectLive(name)
                    }
                }
            },
        )
        liveSocket = socket
        socket.start()
    }

    private fun startLiveAccount(name: String) {
        if (busy) return
        setLiveIndicator(accent, "Starting @$name…")
        showLiveOverlay("Starting @$name… logging in can take up to a minute.", loading = true)
        val base = settings.server
        val token = ++generation
        busy = true
        io.execute {
            val result = runCatching { Api(this, base).postText("/agents/start", JSONObject().put("username", name), timeout = 90000) }
            runOnUiThread {
                if (isDestroyed || token != generation) return@runOnUiThread
                busy = false
                result.onSuccess {
                    if (account == name && activeTab == ReviewTab.LIVE) connectLive(name)
                }.onFailure { err ->
                    if (account == name && activeTab == ReviewTab.LIVE) {
                        setLiveIndicator(rejectText, "Start failed")
                        showLiveOverlay(err.message ?: "Couldn't start @$name.", loading = false, buttonLabel = "Try again") {
                            startLiveAccount(name)
                        }
                    }
                }
            }
        }
    }

    private fun disconnectLive() {
        liveGeneration++
        liveReady = false
        liveConnectedAccount = null
        lastLiveResize = null
        if (::liveImage.isInitialized) liveImage.removeCallbacks(liveResizeTask)
        val sock = liveSocket
        liveSocket = null
        sock?.close()
    }

    // ---- UI helpers ----

    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
    private fun dp(n: Float) = (n * resources.displayMetrics.density).toInt()
    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }

    private fun roundedBox(fill: Int, stroke: Int, radiusDp: Int): GradientDrawable = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radiusDp).toFloat()
        if (stroke != 0) setStroke(dp(1), stroke)
    }

    private fun rippleBox(fill: Int, stroke: Int, radiusDp: Int): RippleDrawable = RippleDrawable(
        ColorStateList.valueOf(Color.argb(44, 255, 255, 255)),
        roundedBox(fill, stroke, radiusDp),
        roundedBox(Color.WHITE, 0, radiusDp),
    )

    private fun iconButton(drawableRes: Int, description: String, onClick: () -> Unit) = ImageButton(this).apply {
        setImageResource(drawableRes)
        contentDescription = description
        scaleType = ImageView.ScaleType.CENTER_INSIDE
        setPadding(dp(9), dp(9), dp(9), dp(9))
        background = rippleBox(surfaceColor, borderColor, 999)
        setOnClickListener { onClick() }
    }

    private fun label(value: String, size: Float, color: Int = textPrimary, bold: Boolean = false) = TextView(this).apply {
        text = value
        textSize = size
        setTextColor(color)
        if (bold) setTypeface(null, Typeface.BOLD)
        setPadding(0, dp(2), 0, dp(2))
    }

    private fun pill(value: String, fill: Int, stroke: Int, textColor: Int) = TextView(this).apply {
        text = value
        textSize = 11.5f
        setTextColor(textColor)
        setTypeface(null, Typeface.BOLD)
        background = roundedBox(fill, stroke, 999)
        setPadding(dp(9), dp(4), dp(9), dp(4))
        maxLines = 1
    }

    private fun styledButton(value: String, fill: Int, stroke: Int, textColor: Int, onClick: () -> Unit) = TextView(this).apply {
        text = value
        textSize = 14.5f
        setTextColor(textColor)
        setTypeface(null, Typeface.BOLD)
        gravity = Gravity.CENTER
        background = rippleBox(fill, stroke, 12)
        setPadding(dp(14), dp(12), dp(14), dp(12))
        isClickable = true
        isFocusable = true
        setOnClickListener { onClick() }
    }

    private fun compactButton(value: String, fill: Int, stroke: Int, textColor: Int, onClick: () -> Unit) = TextView(this).apply {
        text = value
        textSize = 12.5f
        setTextColor(textColor)
        setTypeface(null, Typeface.BOLD)
        gravity = Gravity.CENTER
        background = rippleBox(fill, stroke, 999)
        setPadding(dp(11), dp(6), dp(11), dp(6))
        isClickable = true
        isFocusable = true
        maxLines = 1
        setOnClickListener { onClick() }
    }

    private fun styledInput(
        initial: String,
        placeholder: String,
        description: String,
        singleLine: Boolean,
        type: Int,
    ) = EditText(this).apply {
        setText(initial)
        hint = placeholder
        contentDescription = description
        setTextColor(textPrimary)
        setHintTextColor(textMuted)
        textSize = 14.5f
        background = roundedBox(surfaceAltColor, borderColor, 12)
        setPadding(dp(12), dp(10), dp(12), dp(10))
        inputType = type
        isSingleLine = singleLine
        gravity = if (singleLine) Gravity.CENTER_VERTICAL or Gravity.START else Gravity.TOP or Gravity.START
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
    }
}

private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
