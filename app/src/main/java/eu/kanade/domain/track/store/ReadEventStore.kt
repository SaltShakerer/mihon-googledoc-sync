// Adapted from https://github.com/mihonapp/mihon (DelayedTrackingStore.kt)
// Copyright 2026 Mihon Contributors, Apache-2.0

package eu.kanade.domain.track.store

import android.content.Context
import androidx.core.content.edit
import dev.zacsweers.metro.AppScope
import dev.zacsweers.metro.Inject
import dev.zacsweers.metro.SingleIn
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import logcat.LogPriority
import tachiyomi.core.common.util.system.logcat

@Inject
@SingleIn(AppScope::class)
class ReadEventStore(
    context: Context,
    private val json: Json,
) {

    private val preferences by lazy { context.getSharedPreferences("read_event_queue", Context.MODE_PRIVATE) }

    @Synchronized
    fun add(item: ReadEventItem) {
        val items = getItems()
        if (items.any {
                it.trackId == item.trackId && it.chapterNumber == item.chapterNumber && it.readAt == item.readAt
            }
        ) {
            return
        }
        logcat(LogPriority.DEBUG) { "Queuing read event: ${item.trackId}, chapter ${item.chapterNumber}" }
        save(items + item)
    }

    @Synchronized
    fun remove(eventId: String) {
        save(getItems().filterNot { it.eventId == eventId })
    }

    @Synchronized
    fun clear() {
        preferences.edit { remove(KEY_EVENTS) }
    }

    @Synchronized
    fun getItems(): List<ReadEventItem> {
        val raw = preferences.getString(KEY_EVENTS, null) ?: return emptyList()
        return runCatching { json.decodeFromString<List<ReadEventItem>>(raw) }.getOrDefault(emptyList())
    }

    private fun save(items: List<ReadEventItem>) {
        preferences.edit {
            if (items.isEmpty()) {
                remove(KEY_EVENTS)
            } else {
                putString(KEY_EVENTS, json.encodeToString(items))
            }
        }
    }

    @Serializable
    data class ReadEventItem(
        val eventId: String,
        val trackId: Long,
        val mangaId: Long,
        val chapterNumber: Double,
        val readAt: Long,
    )

    private companion object {
        const val KEY_EVENTS = "events"
    }
}
