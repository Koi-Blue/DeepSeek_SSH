package dev.deepseek.remote.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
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

@Composable
internal fun ReplyQuestionSheet(
    request: QuestionRequest,
    state: RemoteState,
    model: RemoteModel,
    onDismiss: () -> Unit,
) {
    var answers by remember { mutableStateOf(emptyMap<String, QuestionAnswer>()) }
    val submitting = state.answeringCallId == request.callId
    val editable = !submitting && !state.needsReview
    val complete = request.questions.all { answers.containsKey(it.id) }

    DecisionSheet(
        title = "回答问题",
        submitLabel = if (submitting) "正在提交…" else "提交回答",
        submitting = submitting,
        canSubmit = state.canWrite && editable && complete && !state.mutationBusy,
        onDismiss = onDismiss,
        onSubmit = { model.answerQuestion(request, request.questions.map { answers.getValue(it.id) }) },
    ) {
        if (request.questions.size > 1) {
            Text(
                "已处理 ${answers.size} / ${request.questions.size}",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (!state.online) InlineNotice("电脑离线。你可以先填写，重新上线后再提交。", null)
        if (state.online) state.writePausedReason?.let { InlineNotice(it, null) }
        if (state.needsReview) SyncNotice(state, model)
        state.questionError?.let { InlineNotice(it, model::clearQuestionError) }
        request.questions.forEachIndexed { index, question ->
            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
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
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DecisionSheet(
    title: String,
    submitLabel: String,
    submitting: Boolean = false,
    canSubmit: Boolean,
    onDismiss: () -> Unit,
    onSubmit: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val isSubmitting by rememberUpdatedState(submitting)
    val sheet = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { !isSubmitting || it != SheetValue.Hidden },
    )
    ModalBottomSheet(
        onDismissRequest = { if (!submitting) onDismiss() },
        sheetState = sheet,
        containerColor = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
        shape = RoundedCornerShape(topStart = 30.dp, topEnd = 30.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding().padding(start = 20.dp, end = 20.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                GlassIconButton(Icons.Outlined.Close, "关闭", onDismiss, enabled = !submitting)
            }
            Column(
                Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = content,
            )
            Button(
                onClick = onSubmit,
                modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                enabled = canSubmit,
            ) {
                if (submitting) {
                    CircularProgressIndicator(Modifier.size(17.dp), color = LocalContentColor.current, strokeWidth = 2.dp)
                    Spacer(Modifier.width(8.dp))
                }
                Text(submitLabel)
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
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        question.heading?.let { Text(it, style = MaterialTheme.typography.labelLarge, color = colors.onSurfaceVariant) }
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
                    shape = MaterialTheme.shapes.medium,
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

@Composable
private fun QuestionOptionRow(
    option: QuestionOption,
    selected: Boolean,
    multiple: Boolean,
    enabled: Boolean,
    onChange: (Boolean) -> Unit,
) {
    val shape = MaterialTheme.shapes.medium
    val colors = MaterialTheme.colorScheme
    val select = if (multiple) {
        Modifier.toggleable(value = selected, enabled = enabled, role = Role.Checkbox, onValueChange = onChange)
    } else {
        Modifier.selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = { onChange(true) })
    }
    Surface(
        modifier = Modifier.fillMaxWidth().clip(shape).then(select),
        color = if (selected) colors.surfaceContainerHigh else colors.surfaceContainerLow,
        shape = shape,
    ) {
        Row(
            Modifier.heightIn(min = 52.dp).padding(horizontal = 15.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (multiple) Checkbox(checked = selected, enabled = enabled, onCheckedChange = null)
            else RadioButton(selected = selected, enabled = enabled, onClick = null)
            Column(Modifier.weight(1f)) {
                Text(option.label, style = MaterialTheme.typography.bodyLarge)
                option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant) }
            }
        }
    }
}
