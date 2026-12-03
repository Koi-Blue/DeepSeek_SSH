package dev.deepseek.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingQuestionsTest {
    @Test
    fun acceptsOnlyOpenAndContinuableQuestions() {
        val payload = JSONObject(
            """
            {
              "pendingQuestions": [
                {"callId":"call-1", "state":"open", "questions":[
                  {"id":"q1","question":"选择输出格式","header":"格式","multiSelect":true,
                  "options":[{"label":"Markdown","description":"保留标题"},{"label":"纯文本"}]}
                ]},
                {"callId":"call-2", "state":"continued", "questions":[
                  {"id":"q2","question":"填写主题","detail":"按本次会议内容回答"}
                ]},
                {"callId":"call-3", "state":"closed", "questions":[{"id":"q3","question":"旧问题"}]},
                {"callId":"call-4", "state":"open", "questions":[{"id":"q4","question":"正常"},{"id":"q5"}]}
              ]
            }
            """.trimIndent(),
        )
        val result = decodePendingQuestions(payload)
        assertEquals(listOf("call-1", "call-2"), result.map { it.callId })
        val first = result.first().questions.single()
        assertTrue(first.multiple)
        assertEquals("q1", first.id)
        assertEquals("格式", first.heading)
        assertEquals(listOf(QuestionOption("Markdown", "保留标题"), QuestionOption("纯文本", null)), first.options)
        assertEquals("按本次会议内容回答", result.last().questions.single().detail)
    }

    @Test
    fun toleratesAnOlderDesktopWithoutQuestionData() {
        assertTrue(decodePendingQuestions(JSONObject("""{"status":"waiting"}""")).isEmpty())
    }
}
