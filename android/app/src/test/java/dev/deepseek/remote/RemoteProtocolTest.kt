package dev.deepseek.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import javax.crypto.AEADBadTagException

class RemoteProtocolTest {
    private val keyText = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    private val key = checkNotNull(RemoteCrypto.parseKey(keyText))

    @Test
    fun decryptsDesktopNodeFixtureAndBindsReplyToRequest() {
        val box = "ABEiM0RVZneImaq7oaSf2G1dP2wdBew-Hu32XBs4yHd7DlmNqPxzg-LZcdVVscpHny_MLRQz57Khl5ETrREJCLwVnk_avzrX_aMvbWWDO7LpvA"
        val response = RemoteCrypto.open(key, "response:00112233", box)
        assertEquals("session-1", response.getJSONObject("data").getString("id"))
        assertEquals("会话", response.getJSONObject("data").getString("title"))
        assertThrows(AEADBadTagException::class.java) { RemoteCrypto.open(key, "response:other", box) }
        assertThrows(AEADBadTagException::class.java) { RemoteCrypto.open(key, "request:00112233", box) }
    }

    @Test
    fun acceptsOnlyCanonicalUnpaddedKeyAndBareHttpsOrigin() {
        assertEquals(keyText, RemoteCrypto.encodeKey(key))
        assertNull(RemoteCrypto.parseKey("$keyText="))
        assertNull(RemoteCrypto.parseKey(keyText.dropLast(1) + "9"))
        assertEquals("https://150.158.155.182/", relayOrigin("https://150.158.155.182")?.toString())
        assertNull(relayOrigin("http://example.com"))
        assertNull(relayOrigin("https://example.com/other"))
        assertNull(relayOrigin("https://user:password@example.com"))
        assertNull(relayOrigin("https://example.com?redirect=evil"))
    }

    @Test
    fun androidRequestBoxUsesFreshIv() {
        val request = JSONObject().put("op", "sessions.list")
        val first = RemoteCrypto.seal(key, "request:1", request)
        val second = RemoteCrypto.seal(key, "request:1", request)
        check(first != second)
        assertEquals("sessions.list", RemoteCrypto.open(key, "request:1", second).getString("op"))
    }

    @Test
    fun derivesTheSameProofAndContentKeyAsDesktopWithUnicodePassword() {
        val id = checkNotNull(normalizeMatchId("  Desk-Lab_01\t"))
        assertEquals("desk-lab_01", id)
        val secrets = RemoteCrypto.deriveMatchSecrets(id, "远程办公🔑RedKey-2026")
        assertEquals("Ci4-lC2IfMNjjsDauopvZnqSiJ5SKie6unwVc9OpJ88", secrets.proof)
        assertEquals("pdBrVPxBNNuMxO3yam67klToVz4GYQAgMtjOMRaEfcY", RemoteCrypto.encodeKey(secrets.contentKey))
    }

    @Test
    fun validatesUnicodePasswordLengthWithoutNormalizingIt() {
        assertNull(normalizeMatchId("deſk"))
        assertNull(normalizeMatchId("桌面工作"))
        assertNull(normalizeMatchId("\u00a0desk"))
        assertFalse(validMatchPassword("a".repeat(11) + '\uD800'))
        assertFalse(validMatchPassword("a".repeat(129)))
        assertFalse(validMatchPassword("🔑".repeat(11)))
        check(validMatchPassword("🔑".repeat(12)))
        check(validMatchPassword("🔑".repeat(128)))
    }
}
