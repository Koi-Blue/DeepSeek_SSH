package dev.deepseek.remote

import okhttp3.OkHttpClient
import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

internal class LoginException(message: String) : IOException(message)

internal class RemoteTransport {
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(12, TimeUnit.SECONDS)
        .build()

    fun login(
        origin: HttpUrl,
        id: String,
        password: String,
    ): RemoteCredentials {
        val secrets = RemoteCrypto.deriveMatchSecrets(id, password)
        val modelName = android.os.Build.MODEL.orEmpty()
        val nameEnd = modelName.offsetByCodePoints(0, modelName.codePointCount(0, modelName.length).coerceAtMost(30))
        val body = JSONObject()
            .put("role", "phone")
            .put("id", id)
            .put("passwordProof", secrets.proof)
            .put("deviceName", modelName.substring(0, nameEnd).ifBlank { "Android" })
            .toString()
            .toRequestBody("application/json".toMediaType())
        val request = Request.Builder()
            .url(origin.newBuilder().encodedPath("/v2/login").build())
            .post(body)
            .build()
        val response = try {
            client.newCall(request).execute()
        } catch (_: SSLException) {
            throw LoginException("无法验证中继的 HTTPS 证书。请核对服务器地址与证书。")
        } catch (_: IOException) {
            throw LoginException("连不上中继。请检查手机网络和服务器地址。")
        }
        return response.use {
            if (!it.isSuccessful) {
                val message = when (it.code) {
                    in 300..399 -> "中继要求跳转。请填写中继实际使用的 HTTPS 地址。"
                    400 -> "登录信息无效。请核对连接 ID 和密码。"
                    401 -> "连接 ID 或密码不匹配，请核对电脑上的设置。"
                    403 -> "请先在主机的「共享本机」中点击「允许手机登录」，再在 3 分钟内重试。"
                    404 -> "尚未找到这个连接 ID。请先在主机的接力插件中登录。"
                    429 -> "登录尝试过多，请稍后再试。"
                    else -> "中继暂时无法处理登录。"
                }
                throw LoginException(message)
            }
            try {
                val payload = JSONObject(it.body?.string().orEmpty())
                val token = payload.getString("token")
                val desktopId = payload.getString("desktopId")
                require(token.isNotBlank() && desktopId.isNotBlank())
                RemoteCredentials(origin, token, desktopId, secrets.contentKey)
            } catch (_: Exception) {
                throw LoginException("中继返回了无效的登录信息。")
            }
        }
    }

    fun connect(credentials: RemoteCredentials, listener: Listener): WebSocket {
        val request = Request.Builder()
            .url(credentials.relay.newBuilder().encodedPath("/v2/socket").build())
            .header("Authorization", "Bearer ${credentials.token}")
            .build()
        return client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                listener.onOpen()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                listener.onMessage(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                listener.onDisconnect(code == 4001 || code == 4401 || code == 4403, false)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                listener.onDisconnect(code == 4001 || code == 4401 || code == 4403, false)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                listener.onDisconnect(response?.code in setOf(401, 403), t is SSLException)
            }
        })
    }

    fun revoke(credentials: RemoteCredentials): Boolean {
        val request = Request.Builder()
            .url(credentials.relay.newBuilder().encodedPath("/v2/forget").build())
            .header("Authorization", "Bearer ${credentials.token}")
            .post(ByteArray(0).toRequestBody())
            .build()
        return runCatching {
            client.newCall(request).execute().use { it.isSuccessful || it.code in setOf(401, 403) }
        }.getOrDefault(false)
    }

    interface Listener {
        fun onOpen()
        fun onMessage(text: String)
        fun onDisconnect(revoked: Boolean, securityError: Boolean)
    }
}
