package com.igbot.mobile

import org.junit.Assert.*
import org.junit.Test

class ReviewTabsTest {
    @Test fun defaultTabPicksFirstNonEmptyTab() {
        assertEquals(ReviewTab.POSTS, ReviewTabs.defaultTab(mapOf(ReviewTab.POSTS to 2, ReviewTab.COMMENTS to 5, ReviewTab.FOLLOWS to 1)))
        assertEquals(ReviewTab.COMMENTS, ReviewTabs.defaultTab(mapOf(ReviewTab.POSTS to 0, ReviewTab.COMMENTS to 3, ReviewTab.FOLLOWS to 1)))
        assertEquals(ReviewTab.FOLLOWS, ReviewTabs.defaultTab(mapOf(ReviewTab.POSTS to 0, ReviewTab.COMMENTS to 0, ReviewTab.FOLLOWS to 4)))
        assertEquals(ReviewTab.POSTS, ReviewTabs.defaultTab(emptyMap()))
    }

    @Test fun nextTabWithItemsWrapsAroundAndSkipsEmpty() {
        val counts = mapOf(ReviewTab.POSTS to 0, ReviewTab.COMMENTS to 2, ReviewTab.FOLLOWS to 1)
        assertEquals(ReviewTab.COMMENTS, ReviewTabs.nextTabWithItems(ReviewTab.POSTS, counts))
        assertEquals(ReviewTab.FOLLOWS, ReviewTabs.nextTabWithItems(ReviewTab.COMMENTS, counts))
        assertEquals(ReviewTab.COMMENTS, ReviewTabs.nextTabWithItems(ReviewTab.FOLLOWS, counts))
        assertNull(ReviewTabs.nextTabWithItems(ReviewTab.POSTS, mapOf(ReviewTab.POSTS to 3)))
    }

    @Test fun mediaStreamPathEncodesSegments() {
        assertEquals(
            "/review/cat%20acct/threads/t1/media/m1",
            ReviewTabs.mediaStreamPath("cat acct", "t1", "m1"),
        )
    }

    @Test fun originLabelsAreReadable() {
        assertEquals("Home feed", ReviewTabs.originLabel("feed"))
        assertEquals("Similar account", ReviewTabs.originLabel("similar"))
        assertEquals("Reply on own post", ReviewTabs.originLabel("reply"))
        assertEquals("Comment", ReviewTabs.originLabel(""))
    }
}
