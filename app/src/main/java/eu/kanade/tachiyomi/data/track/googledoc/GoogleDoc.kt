package eu.kanade.tachiyomi.data.track.googledoc

import dev.icerock.moko.resources.StringResource
import dev.zacsweers.metro.AppScope
import dev.zacsweers.metro.Inject
import dev.zacsweers.metro.SingleIn
import eu.kanade.domain.track.interactor.AddTracks
import eu.kanade.domain.track.store.ReadEventStore
import eu.kanade.tachiyomi.R
import eu.kanade.tachiyomi.data.database.models.Track
import eu.kanade.tachiyomi.data.track.BaseTracker
import eu.kanade.tachiyomi.data.track.EnhancedTracker
import eu.kanade.tachiyomi.data.track.ReadEventTracker
import eu.kanade.tachiyomi.data.track.TrackerDependencies
import eu.kanade.tachiyomi.data.track.googledoc.dto.GoogleDocEvent
import eu.kanade.tachiyomi.data.track.model.TrackSearch
import eu.kanade.tachiyomi.source.Source
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import logcat.LogPriority
import mihon.core.metro.AppCoroutineScope
import tachiyomi.core.common.util.system.logcat
import tachiyomi.domain.chapter.interactor.GetChaptersByMangaId
import tachiyomi.domain.manga.interactor.GetFavorites
import tachiyomi.domain.manga.interactor.GetManga
import tachiyomi.domain.manga.model.Manga
import tachiyomi.domain.source.service.SourceManager
import tachiyomi.domain.track.interactor.GetTracks
import tachiyomi.i18n.MR
import kotlin.time.Instant
import tachiyomi.domain.track.model.Track as DomainTrack

@Inject
@SingleIn(AppScope::class)
class GoogleDoc(
    dependencies: TrackerDependencies,
    private val json: Json,
    private val getManga: Lazy<GetManga>,
    private val getChaptersByMangaId: Lazy<GetChaptersByMangaId>,
    private val getFavorites: Lazy<GetFavorites>,
    private val getTracks: Lazy<GetTracks>,
    private val sourceManager: Lazy<SourceManager>,
    private val readEventStore: Lazy<ReadEventStore>,
    private val addTracks: Lazy<AddTracks>,
    @AppCoroutineScope private val appScope: CoroutineScope,
) : BaseTracker(13L, "GoogleDoc", dependencies),
    EnhancedTracker,
    ReadEventTracker {

    private val api by lazy { GoogleDocApi(client, json) }

    override fun getLogo() = R.drawable.brand_googledoc

    override fun getStatusList(): List<Long> = listOf(READING, COMPLETED, PLAN_TO_READ)

    override fun getStatus(status: Long): StringResource? = when (status) {
        READING -> MR.strings.reading
        COMPLETED -> MR.strings.completed
        PLAN_TO_READ -> MR.strings.plan_to_read
        else -> null
    }

    override fun getReadingStatus(): Long = READING

    override fun getRereadingStatus(): Long = READING

    override fun getCompletionStatus(): Long = COMPLETED

    override fun getScoreList(): List<String> = listOf()

    override fun displayScore(track: DomainTrack): String = ""

    override suspend fun update(track: Track, didReadChapter: Boolean): Track {
        if (track.last_chapter_read <= 0.0) {
            return track
        }
        applyProgressStatus(track, track.last_chapter_read)
        // Enrollment and status changes must not rewrite the Doc's historical read date.
        postEvent(track, KIND_PROGRESS, track.last_chapter_read, readAt = null)
        return track
    }

    override suspend fun onChapterReadEvent(
        track: Track,
        chapterNumber: Double,
        readAt: Instant,
        eventId: String?,
    ): Track {
        track.last_chapter_read = chapterNumber
        applyProgressStatus(track, chapterNumber)
        postEvent(track, KIND_READ, chapterNumber, readAt.toEpochMilliseconds(), eventId)
        return track
    }

    override suspend fun bind(track: Track, hasReadChapters: Boolean): Track {
        return track
    }

    override suspend fun search(query: String): List<TrackSearch> {
        return emptyList()
    }

    // The document is a sink; the local track row stays authoritative.
    override suspend fun refresh(track: Track): Track {
        return track
    }

    override suspend fun login(username: String, password: String) {
        saveCredentials(username, password)
        try {
            api.ping(username, password)
        } catch (e: Exception) {
            logout()
            throw e
        }
        readEventStore.value.clear()
        appScope.launch { enrollLibrary() }
    }

    // Credentials are entered through the services login, not the enhanced-services noop login.
    override val supportsNoopLogin: Boolean = false

    override fun loginNoop() = Unit

    override fun getAcceptedSources(): List<Long> = emptyList()

    // Not source-bound: entries are matched by manga identity, so every source is accepted.
    override fun accept(source: Source): Boolean = true

    override suspend fun match(manga: Manga): TrackSearch? {
        val chapters = getChaptersByMangaId.value.await(manga.id)
        // Continuous prefix only: seeding with the furthest read chapter would let
        // SyncChapterProgressWithTrack mark intentionally skipped chapters as read.
        val lastReadChapter = chapters
            .filter { it.isRecognizedNumber }
            .sortedBy { it.chapterNumber }
            .takeWhile { it.read }
            .lastOrNull()
            ?.chapterNumber ?: 0.0
        val latestChapter = chapters.filter { it.isRecognizedNumber }.maxOfOrNull { it.chapterNumber } ?: 0.0

        return TrackSearch.create(id).apply {
            title = manga.title
            remote_id = stableRemoteId(manga.source, manga.url)
            tracking_url = manga.url
            last_chapter_read = lastReadChapter
            total_chapters = latestChapter.toLong()
            status = if (lastReadChapter > 0.0) READING else PLAN_TO_READ
        }
    }

    override fun isTrackFrom(track: DomainTrack, manga: Manga, source: Source?): Boolean {
        return track.trackerId == id &&
            track.remoteId == stableRemoteId(manga.source, manga.url)
    }

    override fun migrateTrack(track: DomainTrack, manga: Manga, newSource: Source): DomainTrack? {
        return if (accept(newSource)) {
            track.copy(
                remoteId = stableRemoteId(manga.source, manga.url),
                remoteUrl = manga.url,
            )
        } else {
            null
        }
    }

    override suspend fun updateUserConfig() {
        api.ping(getUsername(), getPassword())
    }

    private suspend fun enrollLibrary() {
        getFavorites.value.await().forEach { manga ->
            val alreadyEnrolled = getTracks.value.await(manga.id).any { it.trackerId == id }
            if (!alreadyEnrolled) {
                addTracks.value.bindEnhancedTracker(manga, this)
            }
        }
    }

    private fun applyProgressStatus(track: Track, chapterNumber: Double) {
        track.status = when {
            track.total_chapters > 0 && chapterNumber.toLong() == track.total_chapters -> COMPLETED
            chapterNumber > 0.0 -> READING
            else -> track.status
        }
    }

    private suspend fun postEvent(
        track: Track,
        kind: String,
        chapterNumber: Double,
        readAt: Long?,
        eventId: String? = null,
    ) {
        val manga = getManga.value.await(track.manga_id)
        val chapters = manga?.let { getChaptersByMangaId.value.await(it.id) }.orEmpty()
        val latestChapter = chapters.filter { it.isRecognizedNumber }.maxOfOrNull { it.chapterNumber }

        val event = GoogleDocEvent(
            eventId = eventId ?: "${track.remote_id}-$kind-$chapterNumber-${readAt ?: 0}",
            kind = kind,
            secret = getPassword(),
            title = manga?.title ?: track.title,
            altTitles = manga?.altTitles.orEmpty(),
            chapter = chapterNumber,
            latestChapter = latestChapter,
            readAt = readAt,
        )

        val response = api.postEvent(getUsername(), event)
        if (response.reason == "unparsed" || response.reason == "ambiguous") {
            logcat(LogPriority.WARN) { "GoogleDoc ${response.reason} entry for ${event.title}" }
        }
    }

    private companion object {
        const val READING = 1L
        const val COMPLETED = 2L
        const val PLAN_TO_READ = 3L

        const val KIND_PROGRESS = "progress"
        const val KIND_READ = "read"
    }
}
