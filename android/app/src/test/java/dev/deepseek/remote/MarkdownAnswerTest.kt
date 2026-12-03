package dev.deepseek.remote

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import dev.deepseek.remote.ui.markdownInline
import dev.deepseek.remote.ui.parseMarkdownAnswer
import dev.deepseek.remote.ui.safeMarkdownUrl
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.ListItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownAnswerTest {
    @Test
    fun formattingDoesNotExposeMarkdownDelimiters() {
        val document = parseMarkdownAnswer("## 结果\n\n**重要**、*斜体*、~~作废~~和 `code #1`。")
        val heading = document.firstChild as Heading
        assertEquals(2, heading.level)
        assertEquals("结果", markdownInline(heading).text)

        val paragraph = markdownInline(heading.next)
        assertEquals("重要、斜体、作废和 code #1。", paragraph.text)
        assertTrue(paragraph.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        assertTrue(paragraph.spanStyles.any { it.item.fontStyle == FontStyle.Italic })
        assertTrue(paragraph.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough })
        assertTrue(paragraph.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })
    }

    @Test
    fun codeListsAndTablesRetainTheirStructure() {
        val source = listOf(
            "- [x] 已完成",
            "- [ ] 待处理",
            "",
            "```kotlin",
            "val markdown = \"# 代码里的井号和 **星号**\"",
            "```",
            "",
            "| 状态 | 数量 |",
            "| --- | ---: |",
            "| 运行中 | 2 |",
        ).joinToString("\n")
        val list = parseMarkdownAnswer(source).firstChild
        val first = list.firstChild as ListItem
        val second = first.next as ListItem
        assertTrue((first.firstChild as TaskListItemMarker).isChecked)
        assertFalse((second.firstChild as TaskListItemMarker).isChecked)
        assertEquals("已完成", markdownInline(first.lastChild).text)

        val code = list.next as FencedCodeBlock
        assertEquals("kotlin", code.info)
        assertEquals("val markdown = \"# 代码里的井号和 **星号**\"\n", code.literal)
        assertTrue(code.next is TableBlock)
    }

    @Test
    fun linksAreOnlyExplicitHttpsAndImagesKeepTheirAltText() {
        val paragraph = parseMarkdownAnswer(
            "[文档](https://example.org/docs) [脚本](javascript:alert) ![示意图](https://example.org/image.png) <em>行内</em>",
        ).firstChild
        val styled = markdownInline(paragraph)
        assertEquals("文档 脚本 示意图 行内", styled.text)
        val links = styled.getLinkAnnotations(0, styled.length).map { it.item }
        assertEquals("https://example.org/docs", (links.single() as LinkAnnotation.Url).url)
        assertNull(safeMarkdownUrl("javascript:alert"))
        assertNull(safeMarkdownUrl("content://local/secret"))
        assertNull(safeMarkdownUrl("https://other@example.org"))
        assertNull(safeMarkdownUrl("//example.org"))
    }
}
