package eu.kanade.tachiyomi.data.track.googledoc.dto

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class GoogleDocEvent(
    @SerialName("event_id") val eventId: String,
    val kind: String,
    val secret: String,
    val title: String = "",
    @SerialName("alt_titles") val altTitles: List<String> = emptyList(),
    val chapter: Double? = null,
    @SerialName("latest_chapter") val latestChapter: Double? = null,
    @SerialName("read_at") val readAt: Long? = null,
)

@Serializable
data class GoogleDocResponse(
    val status: String,
    val reason: String? = null,
    @SerialName("current_chapter") val currentChapter: Double? = null,
)
