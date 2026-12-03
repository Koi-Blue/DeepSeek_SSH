package dev.deepseek.remote.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.QuestionAnswer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.QuestionAnswer
import dev.deepseek.remote.QuestionOption
import dev.deepseek.remote.QuestionRequest
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.SessionQuestion

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReplyQuestionSheet(
    request: QuestionRequest,
    state: RemoteState,
    model: RemoteModel,
    onDismiss: () -> Unit,
) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var answers by remember { mutableStateOf(emptyMap<String, QuestionAnswer>()) }
    val submitting = state.answeringCallId == request.callId
    val editable = !submitting && !state.needsReview
    val complete = request.questions.all { answers.containsKey(it.id) }

    ModalBottomSheet(
        onDismissRequest = { if (!submitting) onDismiss() },
        sheetState = sheet,
        containerColor = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.extraLarge,
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState())
                .padding(start = 22.dp, end = 22.dp, top = 5.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(17.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(11.dp), verticalAlignment = Alignment.CenterVertically) {
                SquareIcon(Icons.Outlined.QuestionAnswer)
                Column(Modifier.weight(1f)) {
                    Text("回答 DSH 的问题", style = MaterialTheme.typography.headlineSmall)
                    Text("选择选项、填写自己的答案，或跳过单个问题。", style = MaterialTheme.typography.bodySmall)
                }
            }
            if (!state.online) InlineNotice("电脑离线。你可以先填写，重新上线后再提交。", null)
            if (state.online) state.writePausedReason?.let { InlineNotice(it, null) }
            if (state.needsReview) SyncNotice(state, model)
            state.questionError?.let { InlineNotice(it, model::clearQuestionError) }
            request.questions.forEachIndexed { index, question ->
                key(question.id) {
                    QuestionCard(
                        question, index, request.questions.size, editable,
                        onChange = { answer ->
                            if (answer == null) answers = answers - question.id
                            else answers = answers + (question.id to answer)
                        },
                    )
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss, enabled = !submitting) { Text("关闭") }
                Button(
                    onClick = { model.answerQuestion(request, request.questions.map { answers.getValue(it.id) }) },
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                    shape = MaterialTheme.shapes.small,
                    enabled = state.canWrite && editable && complete && !state.mutationBusy,
                ) {
                    if (submitting) {
                        CircularProgressIndicator(Modifier.size(17.dp), color = LocalContentColor.current, strokeWidth = 2.dp)
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(if (submitting) "正在提交…" else "提交回答")
                }
            }
        }
    }
}

@Composable
private fun QuestionCard(
    question: SessionQuestion,
    index: Int,
    count: Int,
    enabled: Boolean,
    onChange: (QuestionAnswer?) -> Unit,
) {
    var labels by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var custom by rememberSaveable { mutableStateOf("") }
    var showCustom by rememberSaveable { mutableStateOf(question.options.isEmpty()) }
    var skipped by rememberSaveable { mutableStateOf(false) }
    val updateAnswer by rememberUpdatedState(onChange)
    LaunchedEffect(labels, custom, showCustom, skipped, question.id) {
        val note = custom.trim().takeIf { showCustom && it.isNotEmpty() }
        val answer = when {
            skipped -> QuestionAnswer(question.id, emptyList(), null)
            labels.isEmpty() && note == null -> null
            else -> QuestionAnswer(question.id, labels, note)
        }
        updateAnswer(answer)
    }

    val colors = MaterialTheme.colorScheme
    Surface(
        color = colors.surfaceContainerLow,
        border = BorderStroke(1.dp, colors.outlineVariant),
        shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(13.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            question.heading?.let { Text(it, style = MaterialTheme.typography.labelLarge, color = colors.primary) }
            val title = if (count == 1) question.title else "${index + 1}. ${question.title}"
            Text(title, style = MaterialTheme.typography.titleMedium)
            question.detail?.let { MarkdownAnswer(it) }
            if (!skipped) {
                if (question.options.isNotEmpty()) {
                    Text(
                        if (question.multiple) "可多选" else "单选",
                        style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant,
                    )
                }
                question.options.forEach { option ->
                    QuestionOptionRow(option, option.label in labels, question.multiple, enabled) { checked ->
                        if (question.multiple) {
                            labels = ArrayList(if (checked) labels + option.label else labels - option.label)
                        } else {
                            labels = arrayListOf(option.label)
                            showCustom = false
                        }
                    }
                }
                if (showCustom) {
                    OutlinedTextField(
                        value = custom,
                        onValueChange = { custom = it.take(4_000) },
                        enabled = enabled,
                        label = { Text("自定义回答") },
                        placeholder = { Text("输入你希望 DSH 采用的答案") },
                        modifier = Modifier.fillMaxWidth(),
                        maxLines = 5,
                        shape = MaterialTheme.shapes.small,
                    )
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!skipped && question.options.isNotEmpty()) {
                    TextButton(
                        onClick = {
                            showCustom = !showCustom
                            if (showCustom && !question.multiple) labels = arrayListOf()
                        },
                        enabled = enabled,
                    ) { Text(if (showCustom) "隐藏自定义回答" else "填写自定义回答") }
                }
                TextButton(onClick = { skipped = !skipped }, enabled = enabled) {
                    Text(if (skipped) "恢复回答" else "跳过此问题")
                }
            }
            if (skipped) Text("此问题会以跳过状态提交。", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
    }
}

@Composable
private fun QuestionOptionRow(
    option: QuestionOption,
    selected: Boolean,
    multiple: Boolean,
    enabled: Boolean,
    onChange: (Boolean) -> Unit,
) {
    val shape = MaterialTheme.shapes.small
    val colors = MaterialTheme.colorScheme
    val select = if (multiple) {
        Modifier.toggleable(value = selected, enabled = enabled, role = Role.Checkbox, onValueChange = onChange)
    } else {
        Modifier.selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = { onChange(true) })
    }
    Surface(
        modifier = Modifier.fillMaxWidth().clip(shape).then(select),
        color = if (selected) colors.primaryContainer else colors.surface,
        border = BorderStroke(1.dp, if (selected) colors.primary else colors.outlineVariant),
        shape = shape,
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (multiple) Checkbox(checked = selected, enabled = enabled, onCheckedChange = null)
            else RadioButton(selected = selected, enabled = enabled, onClick = null)
            Column(Modifier.weight(1f)) {
                Text(option.label, style = MaterialTheme.typography.bodyMedium)
                option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant) }
            }
        }
    }
}
