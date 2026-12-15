package eu.kanade.tachiyomi.data.track.googledoc

import java.security.MessageDigest

fun stableRemoteId(sourceId: Long, mangaUrl: String): Long {
    val bytes = MessageDigest.getInstance("MD5")
        .digest("$sourceId:$mangaUrl".toByteArray())
    return (0..7).map { bytes[it].toLong() and 0xff shl 8 * (7 - it) }
        .reduce(Long::or)
        .and(Long.MAX_VALUE)
}
