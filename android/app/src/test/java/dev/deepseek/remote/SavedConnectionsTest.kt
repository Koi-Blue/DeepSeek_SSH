package dev.deepseek.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import javax.crypto.spec.SecretKeySpec

class SavedConnectionsTest {
    private val key = SecretKeySpec(ByteArray(32) { it.toByte() }, "AES")

    private fun credentials(origin: String, desktopId: String, token: String) =
        RemoteCredentials(checkNotNull(relayOrigin(origin)), token, desktopId, key)

    @Test
    fun keepsTheExistingAuthorizationWhenAddingAndSwitchingConnections() {
        val dsh = credentials("https://relay.example", "desktop-dsh", "original-token")
        val legacyPayload = JSONObject()
            .put("relay", dsh.relay.toString())
            .put("desktopId", dsh.desktopId)
            .put("token", dsh.token)
            .put("key", RemoteCrypto.encodeKey(key))

        val initial = decodeSavedConnections(legacyPayload)
        assertEquals(dsh, initial.active?.credentials)
        val codex = SavedConnection("Codex", credentials("https://relay.example", "desktop-codex", "codex-token"))
        val added = initial.add(codex)
        assertEquals(codex, added.active)
        assertEquals(2, added.entries.size)

        val switched = added.copy(activeId = initial.activeId)
        val encoded = encodeSavedConnections(switched)
        assertFalse(encoded.toString().contains("password"))
        assertEquals(switched, decodeSavedConnections(JSONObject(encoded.toString())))
        assertEquals(dsh, switched.remove(codex.id).active?.credentials)
        assertEquals(codex, switched.remove(checkNotNull(initial.activeId)).active)
    }

    @Test
    fun rotatesAConnectionInPlaceAndKeepsOtherOriginsSeparate() {
        val first = SavedConnection("First", credentials("https://one.example", "desktop", "token-a"))
        val second = SavedConnection("Second", credentials("https://two.example", "desktop", "token-b"))
        assertNotEquals(first.id, second.id)

        val rotated = first.copy(credentials = first.credentials.copy(token = "token-c"))
        assertEquals(first.id, rotated.id)
        val stored = SavedConnections().add(first).add(second).add(rotated)
        assertEquals(listOf(rotated, second), stored.entries)
        assertEquals(rotated, stored.active)
        val empty = stored.remove(first.id).remove(second.id)
        assertNull(decodeSavedConnections(encodeSavedConnections(empty)).active)
    }
}
