package dev.deepseek.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingApprovalsTest {
    @Test
    fun preservesNativeDecisionIdsAndLabels() {
        val payload = JSONObject(
            """
            {"pendingApprovals":[
              {"id":"tool-1","kind":"tool","title":"运行构建","detail":"项目根目录",
               "choices":[{"id":"allow-once","label":"允许本次"},{"id":"decline","label":"拒绝"}]},
              {"id":"custom-1","kind":"native-category","title":"原生选择",
               "choices":[{"id":"host-value","label":"宿主决定"}]}
            ]}
            """.trimIndent(),
        )
        val approvals = decodePendingApprovals(payload)
        assertEquals(listOf("tool-1", "custom-1"), approvals.map { it.id })
        assertEquals("项目根目录", approvals[0].detail)
        assertEquals(listOf(ApprovalChoice("allow-once", "允许本次"), ApprovalChoice("decline", "拒绝")), approvals[0].choices)
        assertEquals("native-category", approvals[1].kind)
    }

    @Test
    fun hidesAmbiguousOrIncompleteDecisionsWithoutChangingOlderSessions() {
        assertTrue(decodePendingApprovals(JSONObject("""{"status":"waiting_for_approval"}""")).isEmpty())
        val payload = JSONObject(
            """
            {"pendingApprovals":[
              {"id":"duplicate","kind":"tool","title":"A","choices":[{"id":"a","label":"允许"}]},
              {"id":"duplicate","kind":"tool","title":"B","choices":[{"id":"b","label":"拒绝"}]},
              {"id":"invalid","kind":"tool","title":"运行构建",
               "choices":[{"id":"same","label":"允许"},{"id":"same","label":"拒绝"}]},
              {"id":"no-label","kind":"plan","title":"审查计划","choices":[{"id":"approve"}]}
            ]}
            """.trimIndent(),
        )
        assertTrue(decodePendingApprovals(payload).isEmpty())
    }
}
