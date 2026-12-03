package dev.deepseek.remote.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.LinkReferenceDefinition
import org.commonmark.node.ListBlock
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.Text as MarkdownText
import org.commonmark.node.ThematicBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.parser.Parser
import java.net.URI

private val markdownParser = Parser.builder()
    .maxOpenBlockParsers(20)
    .extensions(listOf(TablesExtension.create(), StrikethroughExtension.create(), TaskListItemsExtension.create()))
    .build()

internal fun parseMarkdownAnswer(source: String): Node = markdownParser.parse(source)

private fun Node.children(): Sequence<Node> = generateSequence(firstChild) { it.next }

internal fun safeMarkdownUrl(destination: String): String? =
    runCatching { URI(destination) }.getOrNull()
        ?.takeIf { it.host != null && it.userInfo == null && it.scheme.equals("https", ignoreCase = true) }
        ?.toASCIIString()

private val htmlTags = Regex("<!--[\\s\\S]*?-->|</?[A-Za-z][^>]*>")
private val htmlBreak = Regex("(?i)<br\\s*/?>")

private fun htmlText(source: String): String = htmlTags.replace(htmlBreak.replace(source, "\n"), "")

internal fun markdownInline(
    node: Node,
    codeStyle: SpanStyle = SpanStyle(fontFamily = FontFamily.Monospace),
    linkStyles: TextLinkStyles = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline)),
): AnnotatedString = buildAnnotatedString {
    appendInlines(node, codeStyle, linkStyles, 0)
}

private fun AnnotatedString.Builder.appendInlines(
    parent: Node,
    codeStyle: SpanStyle,
    linkStyles: TextLinkStyles,
    depth: Int,
) {
    // Extremely deep inline styles are flattened iteratively, keeping their text selectable.
    if (depth >= 24) {
        val remaining = ArrayDeque<Node>()
        for (child in parent.children().toList().asReversed()) remaining.addLast(child)
        while (remaining.isNotEmpty()) {
            when (val child = remaining.removeLast()) {
                is MarkdownText -> append(child.literal)
                is Code -> append(child.literal)
                is HardLineBreak, is SoftLineBreak -> append('\n')
                is HtmlInline -> append(htmlText(child.literal))
                else -> for (nested in child.children().toList().asReversed()) remaining.addLast(nested)
            }
        }
        return
    }
    for (child in parent.children()) {
        fun appendChildren() = appendInlines(child, codeStyle, linkStyles, depth + 1)
        when (child) {
            is MarkdownText -> append(child.literal)
            is Code -> withStyle(codeStyle) { append(child.literal) }
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { appendChildren() }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { appendChildren() }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { appendChildren() }
            is HardLineBreak, is SoftLineBreak -> append('\n')
            is HtmlInline -> append(htmlText(child.literal))
            is Image -> {
                if (child.firstChild == null) append("图片") else appendChildren()
            }
            is Link -> {
                val url = safeMarkdownUrl(child.destination)
                if (url == null) appendChildren()
                else withLink(LinkAnnotation.Url(url, linkStyles)) { appendChildren() }
            }
            else -> appendChildren()
        }
    }
}

@Composable
internal fun MarkdownAnswer(text: String) {
    val document = remember(text) { parseMarkdownAnswer(text) }
    MarkdownBlocks(document)
}

@Composable
private fun MarkdownBlocks(node: Node, spacing: Int = 10) {
    Column(verticalArrangement = Arrangement.spacedBy(spacing.dp)) {
        for (block in node.children()) MarkdownBlock(block)
    }
}

@Composable
private fun MarkdownBlock(node: Node) {
    when (node) {
        is Heading -> {
            val typography = MaterialTheme.typography
            val style = when (node.level) {
                1 -> typography.headlineSmall
                2 -> typography.titleLarge
                3 -> typography.titleMedium
                else -> typography.titleSmall
            }
            Text(markdownStyledText(node), Modifier.semantics { heading() }, style = style)
        }
        is Paragraph -> Text(markdownStyledText(node), style = MaterialTheme.typography.bodyLarge)
        is FencedCodeBlock -> CodeBlock(node.literal, node.info.orEmpty().substringBefore(' ').take(32))
        is IndentedCodeBlock -> CodeBlock(node.literal)
        is BlockQuote -> QuoteBlock(node)
        is OrderedList, is BulletList -> MarkdownList(node as ListBlock)
        is TableBlock -> MarkdownTable(node)
        is ThematicBreak -> HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        is HtmlBlock -> htmlText(node.literal).trim().takeIf(String::isNotEmpty)?.let {
            Text(it, style = MaterialTheme.typography.bodyLarge)
        }
        is LinkReferenceDefinition, is TaskListItemMarker -> Unit
        else -> MarkdownBlocks(node)
    }
}

@Composable
private fun markdownStyledText(node: Node): AnnotatedString {
    val colors = MaterialTheme.colorScheme
    return remember(node, colors.primary, colors.surfaceVariant) {
        markdownInline(
            node,
            codeStyle = SpanStyle(fontFamily = FontFamily.Monospace, background = colors.surfaceVariant),
            linkStyles = TextLinkStyles(style = SpanStyle(color = colors.primary, textDecoration = TextDecoration.Underline)),
        )
    }
}

@Composable
private fun CodeBlock(literal: String, language: String = "") {
    val colors = MaterialTheme.colorScheme
    Surface(color = colors.surfaceContainerHigh, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (language.isNotBlank()) {
                Text(language, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
            }
            Text(
                literal.removeSuffix("\n"),
                Modifier.horizontalScroll(rememberScrollState()),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                softWrap = false,
            )
        }
    }
}

@Composable
private fun QuoteBlock(node: BlockQuote) {
    val colors = MaterialTheme.colorScheme
    val stripe = colors.outline
    Surface(
        color = colors.surfaceContainerLow,
        contentColor = colors.onSurfaceVariant,
        shape = MaterialTheme.shapes.small,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Box(
            Modifier.drawBehind { drawRect(stripe, size = Size(3.dp.toPx(), size.height)) }
                .padding(start = 13.dp, end = 10.dp, top = 7.dp, bottom = 7.dp),
        ) { MarkdownBlocks(node, spacing = 6) }
    }
}

@Composable
private fun MarkdownList(node: ListBlock) {
    val colors = MaterialTheme.colorScheme
    val start = (node as? OrderedList)?.markerStartNumber
    val delimiter = (node as? OrderedList)?.markerDelimiter ?: "."
    Column(verticalArrangement = Arrangement.spacedBy(if (node.isTight) 4.dp else 8.dp)) {
        for ((index, item) in node.children().filterIsInstance<ListItem>().withIndex()) {
            val task = item.firstChild as? TaskListItemMarker
            Row(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalAlignment = Alignment.Top,
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (task != null) {
                    val state = if (task.isChecked) "已完成" else "未完成"
                    Text(
                        if (task.isChecked) "☑" else "☐",
                        Modifier.semantics { stateDescription = state },
                        style = MaterialTheme.typography.bodyLarge,
                        color = colors.primary,
                    )
                } else {
                    Text(
                        if (start == null) "•" else "${start + index}$delimiter",
                        style = MaterialTheme.typography.bodyLarge,
                        color = colors.onSurfaceVariant,
                    )
                }
                Box(Modifier.weight(1f)) { MarkdownBlocks(item, spacing = 5) }
            }
        }
    }
}

@Composable
private fun MarkdownTable(node: TableBlock) {
    val rows = remember(node) {
        node.children().flatMap { it.children().filterIsInstance<TableRow>() }.map { row ->
            row.children().filterIsInstance<TableCell>().toList()
        }.toList()
    }
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = MaterialTheme.shapes.small,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Column(Modifier.horizontalScroll(rememberScrollState())) {
            for ((index, row) in rows.withIndex()) {
                if (index > 0) HorizontalDivider(color = colors.outlineVariant)
                Row {
                    for (cell in row) {
                        val textAlign = when (cell.alignment) {
                            TableCell.Alignment.RIGHT -> TextAlign.End
                            TableCell.Alignment.CENTER -> TextAlign.Center
                            else -> TextAlign.Start
                        }
                        val style = if (cell.isHeader) MaterialTheme.typography.labelLarge else MaterialTheme.typography.bodySmall
                        Text(
                            markdownStyledText(cell),
                            Modifier.width(134.dp)
                                .background(if (cell.isHeader) colors.surfaceContainerHigh else colors.surface)
                                .padding(horizontal = 9.dp, vertical = 8.dp),
                            style = style,
                            textAlign = textAlign,
                        )
                    }
                }
            }
        }
    }
}
