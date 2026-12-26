package eu.kanade.domain.track.interactor

import android.content.Context
import dev.zacsweers.metro.Inject
import eu.kanade.domain.track.model.toDbTrack
import eu.kanade.domain.track.model.toDomainTrack
import eu.kanade.domain.track.service.DelayedTrackingUpdateWorker
import eu.kanade.domain.track.service.ReadEventWorker
import eu.kanade.domain.track.store.DelayedTrackingStore
import eu.kanade.domain.track.store.ReadEventStore
import eu.kanade.tachiyomi.data.track.EnhancedTracker
import eu.kanade.tachiyomi.data.track.ReadEventTracker
import eu.kanade.tachiyomi.data.track.Tracker
import eu.kanade.tachiyomi.data.track.TrackerManager
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import logcat.LogPriority
import tachiyomi.core.common.util.system.logcat
import tachiyomi.domain.manga.interactor.GetManga
import tachiyomi.domain.source.service.SourceManager
import tachiyomi.domain.track.interactor.GetTracks
import tachiyomi.domain.track.interactor.UpsertTrack
import java.util.UUID
import kotlin.time.Clock
import kotlin.time.Instant
import tachiyomi.domain.track.model.Track as DomainTrack

@Inject
class TrackChapter(
    private val getTracks: GetTracks,
    private val trackerManager: TrackerManager,
    private val upsertTrack: UpsertTrack,
    private val delayedTrackingStore: DelayedTrackingStore,
    private val readEventStore: ReadEventStore,
    private val getManga: GetManga,
    private val sourceManager: SourceManager,
    private val addTracks: AddTracks,
) {

    suspend fun await(
        context: Context,
        mangaId: Long,
        chapterNumber: Double,
        setupJobOnFailure: Boolean = true,
        readAt: Instant = Clock.System.now(),
    ) {
        if (setupJobOnFailure && readEventStore.getItems().isNotEmpty()) {
            ReadEventWorker.setupTask(context)
        }
        coroutineScope {
            var tracks = getTracks.await(mangaId)
            tracks = enrollReadEventTrackersIfNeeded(mangaId, tracks)
            if (tracks.isEmpty()) return@coroutineScope

            tracks.mapNotNull { track ->
                val service = trackerManager.get(track.trackerId)
                if (service == null || !service.isLoggedIn) {
                    return@mapNotNull null
                }

                if (service is ReadEventTracker) {
                    return@mapNotNull async {
                        runCatching {
                            recordReadEvent(context, track, mangaId, chapterNumber, readAt, setupJobOnFailure)
                        }
                    }
                }

                if (chapterNumber <= track.lastChapterRead) {
                    return@mapNotNull null
                }

                async {
                    runCatching {
                        try {
                            val updatedTrack = service.refresh(track.toDbTrack())
                                .toDomainTrack(idRequired = true)!!
                                .copy(lastChapterRead = chapterNumber)
                                .toDbTrack()
                            // Trackers apply changes such as the status to this track; some return a search result
                            val _ = service.update(updatedTrack, true)
                            upsertTrack.await(updatedTrack.toDomainTrack(idRequired = true)!!)
                            delayedTrackingStore.remove(track.id)
                        } catch (e: Exception) {
                            delayedTrackingStore.add(track.id, chapterNumber)
                            if (setupJobOnFailure) {
                                DelayedTrackingUpdateWorker.setupTask(context)
                            }
                            throw e
                        }
                    }
                }
            }
                .awaitAll()
                .mapNotNull { it.exceptionOrNull() }
                .forEach { logcat(LogPriority.WARN, it) }
        }
    }

    suspend fun flushReadEvents() = flushMutex.withLock {
        for (event in readEventStore.getItems()) {
            val track = getTracks.awaitOne(event.trackId)
            if (track == null || track.mangaId != event.mangaId) {
                readEventStore.remove(event.eventId)
                continue
            }

            val tracker = trackerManager.get(track.trackerId)
            val service = tracker as? ReadEventTracker
            if (tracker == null || !tracker.isLoggedIn || service == null) {
                // Login clears the queue, so events for logged-out trackers can never deliver.
                readEventStore.remove(event.eventId)
                continue
            }

            try {
                val updatedTrack = service.onChapterReadEvent(
                    track.toDbTrack(),
                    event.chapterNumber,
                    Instant.fromEpochMilliseconds(event.readAt),
                    eventId = event.eventId,
                )
                upsertTrack.await(updatedTrack.toDomainTrack(idRequired = true)!!)
                readEventStore.remove(event.eventId)
            } catch (e: Exception) {
                logcat(LogPriority.WARN, e) { "Failed to flush read event ${event.eventId}" }
                // Preserve strict FIFO order: never send a newer event past a failed older one.
                return@withLock
            }
        }
    }

    private suspend fun enrollReadEventTrackersIfNeeded(
        mangaId: Long,
        tracks: List<DomainTrack>,
    ): List<DomainTrack> {
        val unenrolled = trackerManager.loggedInTrackers()
            .filterIsInstance<EnhancedTracker>()
            .filter { it is ReadEventTracker }
            .filter { service -> tracks.none { it.trackerId == (service as Tracker).id } }
        if (unenrolled.isEmpty()) {
            return tracks
        }

        val manga = getManga.await(mangaId) ?: return tracks
        val source = sourceManager.getOrStub(manga.source)
        unenrolled
            .filter { it.accept(source) }
            .forEach { service ->
                runCatching { addTracks.bindEnhancedTracker(manga, service) }
            }
        return getTracks.await(mangaId)
    }

    private suspend fun recordReadEvent(
        context: Context,
        track: DomainTrack,
        mangaId: Long,
        chapterNumber: Double,
        readAt: Instant,
        setupJobOnFailure: Boolean,
    ) {
        val event = ReadEventStore.ReadEventItem(
            eventId = UUID.randomUUID().toString(),
            trackId = track.id,
            mangaId = mangaId,
            chapterNumber = chapterNumber,
            readAt = readAt.toEpochMilliseconds(),
        )
        readEventStore.add(event)

        // Drain in FIFO order so an older queued read is never delivered after a newer one.
        flushReadEvents()

        if (readEventStore.getItems().any { it.eventId == event.eventId }) {
            if (setupJobOnFailure) {
                ReadEventWorker.setupTask(context)
            }
            throw Exception("Failed to sync read event for chapter $chapterNumber")
        }
    }

    private companion object {
        val flushMutex = Mutex()
    }
}
