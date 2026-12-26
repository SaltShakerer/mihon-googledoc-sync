package eu.kanade.tachiyomi.data.track

import eu.kanade.tachiyomi.data.database.models.Track
import kotlin.time.Instant

/**
 * A tracker that needs every chapter read event, including rereads of chapters
 * below its last recorded chapter, with the time the chapter was actually read.
 */
interface ReadEventTracker {

    suspend fun onChapterReadEvent(
        track: Track,
        chapterNumber: Double,
        readAt: Instant,
        eventId: String? = null,
    ): Track
}
