package dev.deepseek.remote

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import java.util.Locale
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

internal data class RemoteCredentials(
    val relay: HttpUrl,
    val token: String,
    val desktopId: String,
    val key: SecretKey,
)

internal data class SavedConnection(val name: String, val credentials: RemoteCredentials) {
    val id: String = UUID.nameUUIDFromBytes(
        "${credentials.relay}\u0000${credentials.desktopId}".toByteArray(Charsets.UTF_8),
    ).toString()
}

internal data class SavedConnections(
    val entries: List<SavedConnection> = emptyList(),
    val activeId: String? = null,
) {
    val active get() = entries.firstOrNull { it.id == activeId }

    fun add(connection: SavedConnection): SavedConnections {
        val updated = entries.map { if (it.id == connection.id) connection else it }
        return SavedConnections(if (updated.any { it.id == connection.id }) updated else updated + connection, connection.id)
    }

    fun remove(id: String): SavedConnections {
        val remaining = entries.filterNot { it.id == id }
        return SavedConnections(remaining, if (activeId == id) remaining.firstOrNull()?.id else activeId)
    }
}

internal fun decodeSavedConnections(payload: JSONObject): SavedConnections {
    fun read(entry: JSONObject, name: String) = SavedConnection(
        name = name,
        credentials = RemoteCredentials(
            relay = checkNotNull(relayOrigin(entry.getString("relay"))),
            token = entry.getString("token").also { require(it.isNotBlank()) },
            desktopId = entry.getString("desktopId").also { require(it.isNotBlank()) },
            key = checkNotNull(RemoteCrypto.parseKey(entry.getString("key"))),
        ),
    )

    if (!payload.has("version")) {
        val previous = read(payload, "现有 DSH 连接")
        return SavedConnections(listOf(previous), previous.id)
    }
    require(payload.getInt("version") == 3)
    val rows = payload.getJSONArray("connections")
    val entries = List(rows.length()) { index ->
        val row = rows.getJSONObject(index)
        read(row, row.getString("name").also { require(it.isNotBlank() && it.length <= 80) })
    }
    require(entries.distinctBy { it.id }.size == entries.size)
    val active = payload.optString("activeId").ifBlank { null }
    require(if (entries.isEmpty()) active == null else entries.any { it.id == active })
    return SavedConnections(entries, active)
}

internal fun encodeSavedConnections(connections: SavedConnections): JSONObject = JSONObject()
    .put("version", 3)
    .put("activeId", connections.activeId)
    .put("connections", JSONArray(connections.entries.map { (name, credentials) ->
        JSONObject()
            .put("name", name)
            .put("relay", credentials.relay.toString())
            .put("token", credentials.token)
            .put("desktopId", credentials.desktopId)
            .put("key", RemoteCrypto.encodeKey(credentials.key))
    }))

internal fun relayOrigin(value: String): HttpUrl? = value.trim().toHttpUrlOrNull()?.takeIf {
    it.scheme == "https" && it.username.isEmpty() && it.password.isEmpty() &&
        it.encodedPath == "/" && it.query == null && it.fragment == null
}

private val matchId = Regex("[A-Za-z0-9][A-Za-z0-9._-]{2,63}")

internal fun normalizeMatchId(raw: String): String? =
    raw.trim { it == ' ' || it in '\t'..'\r' }.takeIf(matchId::matches)?.lowercase(Locale.ROOT)

internal fun validMatchPassword(password: String): Boolean {
    var position = 0
    var length = 0
    while (position < password.length) {
        val character = password[position++]
        if (character.isHighSurrogate()) {
            if (position == password.length || !password[position++].isLowSurrogate()) return false
        } else if (character.isLowSurrogate()) {
            return false
        }
        length++
    }
    return length in 12..128
}

internal data class MatchSecrets(val proof: String, val contentKey: SecretKey)

internal object RemoteCrypto {
    private val encoder = Base64.getUrlEncoder().withoutPadding()
    private val decoder = Base64.getUrlDecoder()
    private val canonicalKey = Regex("[A-Za-z0-9_-]{43}")

    fun parseKey(value: String): SecretKey? {
        val encoded = value.trim()
        if (!canonicalKey.matches(encoded)) return null
        val bytes = decoder.decode(encoded)
        if (bytes.size != 32 || encoder.encodeToString(bytes) != encoded) return null
        return SecretKeySpec(bytes, "AES")
    }

    fun encodeKey(key: SecretKey): String = encoder.encodeToString(key.encoded)

    fun deriveMatchSecrets(id: String, password: String): MatchSecrets {
        require(normalizeMatchId(id) == id && validMatchPassword(password))
        val chars = password.toCharArray()
        val spec = try {
            PBEKeySpec(chars, "dsh-remote-v2:$id".toByteArray(Charsets.UTF_8), 600_000, 512)
        } finally {
            chars.fill('\u0000')
        }
        val derived = try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
        val proof = derived.copyOfRange(0, 32)
        return try {
            MatchSecrets(encoder.encodeToString(proof), SecretKeySpec(derived, 32, 32, "AES"))
        } finally {
            proof.fill(0)
            derived.fill(0)
        }
    }

    fun seal(key: SecretKey, purpose: String, payload: JSONObject): String =
        encoder.encodeToString(encrypt(key, "dsh-remote-v1:$purpose", payload))

    fun open(key: SecretKey, purpose: String, value: String): JSONObject =
        decrypt(key, "dsh-remote-v1:$purpose", decoder.decode(value))

    fun encrypt(key: SecretKey, aad: String, payload: JSONObject): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val encrypted = cipher.doFinal(payload.toString().toByteArray(Charsets.UTF_8))
        return cipher.iv + encrypted
    }

    fun decrypt(key: SecretKey, aad: String, box: ByteArray): JSONObject {
        require(box.size >= 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, box, 0, 12))
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return JSONObject(cipher.doFinal(box, 12, box.size - 12).toString(Charsets.UTF_8))
    }
}

internal class CredentialStore(context: Context) {
    private val legacy = AtomicFile(File(context.noBackupFilesDir, "remote-credentials.bin"))
    private val file = AtomicFile(File(context.noBackupFilesDir, "remote-credentials-v2.bin"))
    private val alias = "dev.deepseek.remote.credentials.v2"

    @Synchronized
    fun load(): SavedConnections {
        // One-time-code credentials cannot open a shared-ID connection.
        legacy.delete()
        val box = try {
            file.readFully()
        } catch (error: java.io.FileNotFoundException) {
            if (file.baseFile.exists()) throw error
            return SavedConnections()
        }
        return decodeSavedConnections(RemoteCrypto.decrypt(key(), alias, box))
    }

    @Synchronized
    fun save(connections: SavedConnections) {
        val box = RemoteCrypto.encrypt(key(), alias, encodeSavedConnections(connections))
        val stream = file.startWrite()
        try {
            stream.write(box)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(
                KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build(),
            )
        }.generateKey()
    }
}
