package com.igbot.mobile

enum class ReviewTab(val kind: String, val label: String) {
    POSTS("threads", "Posts"),
    COMMENTS("comments", "Comments"),
    FOLLOWS("suggestions", "Follows"),
    LIVE("live", "Live");

    companion object {
        val queueTabs: List<ReviewTab> = listOf(POSTS, COMMENTS, FOLLOWS)
        fun fromKind(kind: String?): ReviewTab? = values().firstOrNull { it.kind == kind }
    }
}

object ReviewTabs {
    fun defaultTab(counts: Map<ReviewTab, Int>): ReviewTab =
        ReviewTab.queueTabs.firstOrNull { (counts[it] ?: 0) > 0 } ?: ReviewTab.POSTS

    fun nextTabWithItems(current: ReviewTab, counts: Map<ReviewTab, Int>): ReviewTab? {
        val tabs = ReviewTab.queueTabs
        val start = tabs.indexOf(current).takeIf { it >= 0 } ?: 0
        for (offset in 1 until tabs.size) {
            val candidate = tabs[(start + offset) % tabs.size]
            if ((counts[candidate] ?: 0) > 0) return candidate
        }
        return null
    }

    fun mediaStreamPath(account: String, threadId: String, mediaId: String): String =
        "/review/${Api.segment(account)}/threads/${Api.segment(threadId)}/media/${Api.segment(mediaId)}"

    fun originLabel(origin: String): String = when (origin) {
        "similar" -> "Similar account"
        "feed" -> "Home feed"
        "reply" -> "Reply on own post"
        else -> origin.ifBlank { "Comment" }.replaceFirstChar { it.uppercase() }
    }
}
