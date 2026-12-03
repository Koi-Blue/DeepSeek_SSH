package dev.deepseek.remote.ui

import android.content.ClipData
import android.os.PersistableBundle
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.QuestionAnswer
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.ApprovalRequest
import dev.deepseek.remote.Link
import dev.deepseek.remote.Message
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SessionConversation(state: RemoteState, model: RemoteModel, notice: @Composable () -> Unit) {
    val session = state.selected
    val messages = session?.messages.orEmpty()
    val workspaceName = state.workspaces.firstOrNull { it.id == session?.workspaceId }?.name
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val snackbars = remember { SnackbarHostState() }
    val pullState = rememberPullToRefreshState()
    var draft by rememberSaveable(state.selectedId) { mutableStateOf("") }
    var lastMessage by remember { mutableStateOf<String?>(null) }
    var following by remember { mutableStateOf(true) }
    var observedScroll by remember { mutableStateOf(false) }
    var historyAnchor by remember { mutableStateOf<HistoryAnchor?>(null) }
    var questionDialog by rememberSaveable { mutableStateOf<String?>(null) }
    var approvalDialog by rememberSaveable { mutableStateOf<String?>(null) }
    val requiresDesktop = session?.status in setOf("waiting_for_approval", "waiting_for_desktop")
    val questions = if (requiresDesktop) emptyList() else session?.pendingQuestions.orEmpty()
    val approvals = if (state.approvalsAvailable) session?.pendingApprovals.orEmpty() else emptyList()
    val nextApproval = approvals.firstOrNull { it.id !in state.submittedApprovalIds }
    val connectionName = state.activeConnectionName ?: "当前连接"
    LaunchedEffect(approvals) {
        if (approvals.none { it.id == approvalDialog }) approvalDialog = null
    }
    val latestMessage = messages.lastOrNull()
    val hasHistoryRow = session?.hasMore == true
    val lastIndex = messages.lastIndex + if (hasHistoryRow) 1 else 0
    val atEnd by remember { derivedStateOf { !list.canScrollForward } }
    val historyEnabled = state.online && hasHistoryRow && session?.cursor != null
    val loadEarlier = {
        if (historyEnabled && !state.loadingEarlier) {
            following = false
            val anchor = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key.toString().startsWith("msg:") }
            historyAnchor = anchor?.let {
                HistoryAnchor(it.key.toString(), list.layoutInfo.viewportStartOffset - it.offset, session?.cursor)
            }
            model.loadEarlier()
        }
    }
    suspend fun scrollToLatest() {
        if (messages.isEmpty()) return
        list.scrollToItem(lastIndex)
        val tail = list.layoutInfo.visibleItemsInfo.lastOrNull() ?: return
        val hidden = tail.offset + tail.size - list.layoutInfo.viewportEndOffset + list.layoutInfo.afterContentPadding
        if (hidden > 0) list.scrollBy(hidden.toFloat())
    }
    LaunchedEffect(list.isScrollInProgress) {
        if (list.isScrollInProgress) {
            observedScroll = true
        } else if (observedScroll) {
            following = atEnd
            observedScroll = false
        }
    }
    LaunchedEffect(latestMessage?.id, latestMessage?.text?.length, latestMessage?.queued) {
        if (latestMessage == null) return@LaunchedEffect
        if (lastMessage == null || following) scrollToLatest()
        lastMessage = latestMessage.id
    }
    LaunchedEffect(state.loadingEarlier, session?.cursor) {
        val anchor = historyAnchor
        if (anchor != null && !state.loadingEarlier) {
            historyAnchor = null
            if (session?.cursor != anchor.cursor) {
                val index = messages.indexOfFirst { "msg:${it.id}" == anchor.key }
                if (index >= 0) list.requestScrollToItem(index + if (hasHistoryRow) 1 else 0, anchor.scrollOffset)
            }
        }
    }
    LaunchedEffect(questions.map { it.callId }) {
        if (questions.none { it.callId == questionDialog }) questionDialog = null
    }
    val sendable = state.canWrite && !state.mutationBusy && !state.needsReview && session != null

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 790.dp).fillMaxSize()) {
            Row(
                Modifier.fillMaxWidth().padding(end = 9.dp, top = 4.dp, bottom = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = { model.openSession(null) }) {
                    Icon(Icons.AutoMirrored.Outlined.ArrowBack, "返回会话")
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        session?.title ?: "会话", style = MaterialTheme.typography.titleMedium,
                        maxLines = 2, overflow = TextOverflow.Ellipsis,
                    )
                    if (workspaceName != null) {
                        Text(
                            workspaceName, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        connectionName, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    SessionStatus(session?.status.orEmpty())
                }
                IconButton(onClick = model::refresh, enabled = state.online) { Icon(Icons.Outlined.Refresh, "同步会话") }
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Column(Modifier.padding(horizontal = 16.dp)) {
                notice()
            }
            Box(
                Modifier.fillMaxWidth().weight(1f).pullToRefresh(
                    isRefreshing = state.loadingEarlier,
                    state = pullState,
                    enabled = historyEnabled,
                    onRefresh = loadEarlier,
                ),
            ) {
                if (messages.isEmpty() && !hasHistoryRow) {
                    Column(Modifier.align(Alignment.Center).fillMaxWidth().padding(20.dp)) {
                        if (state.online && session?.isDetailsLoaded != true) {
                            CenteredProgress("正在同步会话")
                        } else {
                            EmptyPanel(
                                Icons.Outlined.ChatBubbleOutline,
                                if (state.online) "还没有消息" else "暂无已同步的消息",
                                if (state.online) "输入消息后，电脑会继续处理。" else "电脑上线后会自动同步。",
                            )
                        }
                    }
                } else {
                    LazyColumn(
                        Modifier.fillMaxSize(),
                        state = list,
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(13.dp),
                    ) {
                        if (hasHistoryRow) {
                            item(key = "history") {
                                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                    if (session?.cursor == null) {
                                        Text(
                                            "仅显示最近同步的消息",
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                    } else {
                                        TextButton(
                                            onClick = loadEarlier,
                                            enabled = historyEnabled && !state.loadingEarlier,
                                        ) {
                                            if (!state.loadingEarlier) {
                                                Icon(Icons.Outlined.ExpandLess, null, Modifier.size(18.dp))
                                                Spacer(Modifier.width(5.dp))
                                            }
                                            Text(
                                                when {
                                                    state.loadingEarlier -> "正在加载历史消息…"
                                                    state.historyError != null -> "历史消息加载失败，点击重试"
                                                    !state.online -> "电脑上线后可查看更早消息"
                                                    else -> "下拉或点击加载更早的消息"
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        items(messages, key = { "msg:${it.id}" }) { message ->
                            ConversationMessage(message, onCopy = { scope.launch { snackbars.showSnackbar("已复制回答") } })
                        }
                    }
                    if (!atEnd && messages.isNotEmpty()) {
                        SmallFloatingActionButton(
                            onClick = {
                                following = true
                                scope.launch { scrollToLatest() }
                            },
                            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 10.dp),
                            containerColor = MaterialTheme.colorScheme.surface,
                            contentColor = MaterialTheme.colorScheme.primary,
                        ) { Icon(Icons.Outlined.ArrowDownward, "跳到最新消息", Modifier.size(20.dp)) }
                    }
                }
                if (historyEnabled || state.loadingEarlier) {
                    PullToRefreshDefaults.Indicator(
                        state = pullState,
                        isRefreshing = state.loadingEarlier,
                        modifier = Modifier.align(Alignment.TopCenter),
                    )
                }
                SnackbarHost(snackbars, Modifier.align(Alignment.BottomCenter).padding(horizontal = 16.dp))
            }
            if (approvals.isNotEmpty()) {
                PendingReplyCard(
                    title = "${approvals.size} 项待审批",
                    hint = when {
                        !state.online -> "$connectionName 已离线"
                        nextApproval == null -> "正在同步 $connectionName 的审批状态"
                        else -> "审批对象为 $connectionName"
                    },
                    approval = true,
                    actionLabel = nextApproval?.let { "查看审批" },
                    onClick = {
                        model.clearApprovalNotice()
                        approvalDialog = nextApproval?.id
                    },
                )
            } else if (requiresDesktop) {
                PendingReplyCard(
                    title = when {
                        session?.status == "waiting_for_approval" -> "请在电脑上审批"
                        session?.waitingReason != null -> "请在电脑上回答"
                        else -> "请在电脑上继续"
                    },
                    hint = if (session?.status == "waiting_for_approval") {
                        state.approvalsUnavailableReason ?: "请在 $connectionName 的电脑端确认此操作。"
                    } else session?.waitingReason ?: "请在 $connectionName 的电脑端处理。",
                    approval = session?.status == "waiting_for_approval",
                )
            }
            state.approvalNotice?.let { message ->
                Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                    InlineNotice(message, model::clearApprovalNotice)
                }
            }
            if (questions.isNotEmpty()) {
                PendingReplyCard(
                    title = "等待你的回答",
                    hint = when {
                        !state.online -> "电脑重新上线后可以提交回答"
                        state.writePausedReason != null -> "当前手机无法提交，请在电脑上回答。"
                        else -> "有 ${questions.sumOf { it.questions.size }} 个问题待回答"
                    },
                    actionLabel = "查看问题",
                    onClick = {
                        model.clearQuestionError()
                        questionDialog = questions.first().callId
                    },
                )
            }
            MessageComposer(
                draft = draft,
                onDraft = { draft = it.take(16_000) },
                enabled = sendable,
                isBusy = state.busy,
                disabledLabel = when {
                    state.needsReview -> "核对消息状态后可继续发送"
                    state.link == Link.Offline -> "电脑离线，重新上线后可发送"
                    !state.online -> "中继连接恢复后可发送"
                    state.writePausedReason != null -> state.writePausedReason
                    else -> null
                },
                onSend = {
                    val sent = draft
                    following = true
                    model.send(null, sent) { if (draft == sent) draft = "" }
                },
            )
        }
    }
    questions.firstOrNull { it.callId == questionDialog }?.let { call ->
        key(call.callId) {
            ReplyQuestionSheet(
                call, state, model,
                onDismiss = { questionDialog = null },
            )
        }
    }
    val connectionId = state.activeConnectionId
    if (connectionId != null && session != null) {
        approvals.firstOrNull { it.id == approvalDialog && it.id !in state.submittedApprovalIds }?.let { approval ->
            key(approval.id) {
                ApprovalDialog(
                    approval = approval,
                    connectionName = connectionName,
                    sessionName = session.title,
                    enabled = state.canWrite && !state.mutationBusy,
                    onDismiss = { approvalDialog = null },
                    onResolve = { decision ->
                        approvalDialog = null
                        model.resolveApproval(connectionId, session.id, approval, decision)
                    },
                )
            }
        }
    }
}

private data class HistoryAnchor(val key: String, val scrollOffset: Int, val cursor: Long?)

@Composable
private fun ApprovalDialog(
    approval: ApprovalRequest,
    connectionName: String,
    sessionName: String,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onResolve: (String) -> Unit,
) {
    var decision by remember(approval) { mutableStateOf<String?>(null) }
    AlertDialog(
        onDismissRequest = onDismiss,
        icon = { Icon(Icons.Outlined.VerifiedUser, null) },
        title = {
            Text(when (approval.kind) {
                "tool" -> "工具审批"
                "plan" -> "计划审批"
                "permission" -> "权限审批"
                else -> "会话审批"
            })
        },
        text = {
            Column(
                Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("$connectionName · $sessionName", style = MaterialTheme.typography.labelMedium)
                Text(approval.title, style = MaterialTheme.typography.titleSmall)
                approval.detail?.let { detail -> SelectionContainer { Text(detail) } }
                Column(Modifier.selectableGroup()) {
                    approval.choices.forEach { choice ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(
                                selected = decision == choice.id,
                                enabled = enabled,
                                role = Role.RadioButton,
                                onClick = { decision = choice.id },
                            ),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            RadioButton(selected = decision == choice.id, enabled = enabled, onClick = null)
                            Text(choice.label, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(onClick = { decision?.let(onResolve) }, enabled = enabled && decision != null) { Text("提交决定") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("关闭") } },
    )
}

@Composable
private fun PendingReplyCard(
    title: String,
    hint: String,
    approval: Boolean = false,
    actionLabel: String? = null,
    onClick: () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 6.dp),
        shape = MaterialTheme.shapes.medium,
        color = if (actionLabel == null) colors.tertiaryContainer else colors.secondaryContainer,
        contentColor = if (actionLabel == null) colors.onTertiaryContainer else colors.onSecondaryContainer,
    ) {
        Row(
            Modifier.padding(start = 12.dp, end = if (actionLabel == null) 12.dp else 4.dp, top = 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (approval) Icons.Outlined.VerifiedUser else Icons.Outlined.QuestionAnswer,
                null, Modifier.size(21.dp),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                Text(hint, style = MaterialTheme.typography.bodySmall)
            }
            if (actionLabel != null) {
                TextButton(
                    onClick = onClick,
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.onSecondaryContainer),
                ) { Text(actionLabel) }
            }
        }
    }
}

@Composable
private fun ConversationMessage(message: Message, onCopy: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val outgoing = message.role in setOf("user", "human")
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val ownShape = RoundedCornerShape(topStart = 18.dp, topEnd = 5.dp, bottomEnd = 18.dp, bottomStart = 18.dp)
    val answerShape = RoundedCornerShape(topStart = 5.dp, topEnd = 18.dp, bottomEnd = 18.dp, bottomStart = 18.dp)
    if (outgoing) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(
                if (message.queued) "你 · 已排队" else "你",
                style = MaterialTheme.typography.labelMedium,
                color = colors.onSurfaceVariant,
                modifier = Modifier.padding(end = 2.dp),
            )
            Surface(
                color = colors.primaryContainer, contentColor = colors.onPrimaryContainer,
                shape = ownShape, modifier = Modifier.fillMaxWidth(0.86f),
            ) {
                SelectionContainer(Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
                    Text(message.text, style = MaterialTheme.typography.bodyLarge)
                }
            }
        }
    } else {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                BrandMark(Modifier.size(27.dp))
                Text(if (message.role == "tool") "工具" else "助手", style = MaterialTheme.typography.labelMedium)
            }
            Surface(
                color = colors.surface, shape = answerShape,
                border = BorderStroke(1.dp, colors.outlineVariant),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(start = 14.dp, end = 14.dp, top = 13.dp, bottom = 2.dp)) {
                    SelectionContainer { MarkdownAnswer(message.text) }
                    TextButton(
                        modifier = Modifier.align(Alignment.End),
                        onClick = {
                            scope.launch {
                                val clip = ClipData.newPlainText("助手回答", message.text)
                                clip.description.extras = PersistableBundle().apply {
                                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                                }
                                clipboard.setClipEntry(ClipEntry(clip))
                                onCopy()
                            }
                        },
                        contentPadding = PaddingValues(horizontal = 6.dp),
                    ) {
                        Icon(Icons.Outlined.ContentCopy, null, Modifier.size(15.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("复制", style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}

@Composable
private fun MessageComposer(
    draft: String,
    onDraft: (String) -> Unit,
    enabled: Boolean,
    isBusy: Boolean,
    disabledLabel: String?,
    onSend: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Surface(color = colors.background) {
        Column(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 9.dp, top = 7.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (disabledLabel != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Outlined.Lock, null, Modifier.size(15.dp), tint = colors.onSurfaceVariant)
                    Text(disabledLabel, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                }
            }
            Surface(
                shape = MaterialTheme.shapes.medium, color = colors.surface,
                border = BorderStroke(1.dp, colors.outlineVariant),
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(end = 6.dp, top = 2.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.Bottom,
                ) {
                    TextField(
                        value = draft, onValueChange = onDraft,
                        modifier = Modifier.weight(1f), minLines = 1, maxLines = 5,
                        enabled = enabled, placeholder = { Text("输入消息…") },
                        keyboardOptions = KeyboardOptions.Default,
                        colors = TextFieldDefaults.colors(
                            focusedContainerColor = colors.surface,
                            unfocusedContainerColor = colors.surface,
                            disabledContainerColor = colors.surface,
                            focusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                            unfocusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                            disabledIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                        ),
                    )
                    FilledIconButton(
                        onClick = onSend,
                        enabled = enabled && draft.isNotBlank(),
                        modifier = Modifier.padding(bottom = 4.dp).size(46.dp),
                        shape = MaterialTheme.shapes.small,
                    ) {
                        if (isBusy) {
                            CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        } else {
                            Icon(Icons.AutoMirrored.Outlined.Send, "发送消息", Modifier.size(21.dp))
                        }
                    }
                }
            }
        }
    }
}
