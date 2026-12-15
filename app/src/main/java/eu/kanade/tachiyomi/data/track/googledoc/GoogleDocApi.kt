package eu.kanade.tachiyomi.data.track.googledoc

import eu.kanade.tachiyomi.data.track.googledoc.dto.GoogleDocEvent
import eu.kanade.tachiyomi.data.track.googledoc.dto.GoogleDocResponse
import eu.kanade.tachiyomi.network.POST
import eu.kanade.tachiyomi.network.awaitSuccess
import eu.kanade.tachiyomi.network.parseAs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody

class GoogleDocApi(
    private val client: OkHttpClient,
    private val json: Json,
) {

    suspend fun ping(scriptUrl: String, secret: String) {
        val response = post(
            scriptUrl,
            GoogleDocEvent(eventId = "ping", kind = "ping", secret = secret),
        )
        if (response.status != "ok") {
            throw Exception(response.reason ?: "GoogleDoc script rejected the connection")
        }
    }

    suspend fun postEvent(scriptUrl: String, event: GoogleDocEvent): GoogleDocResponse {
        val response = post(scriptUrl, event)
        if (response.status != "ok") {
            throw Exception(response.reason ?: "GoogleDoc script failed")
        }
        return response
    }

    private suspend fun post(scriptUrl: String, event: GoogleDocEvent): GoogleDocResponse {
        return withContext(Dispatchers.IO) {
            val body = json.encodeToString(event)
                .toRequestBody()
            val response = client.newCall(
                POST(scriptUrl.trim(), body = body, headers = headersOf("Content-Type", APP_JSON)),
            ).awaitSuccess()
            with(json) { response.parseAs<GoogleDocResponse>() }
        }
    }

    private companion object {
        const val APP_JSON = "application/json"
    }
}
