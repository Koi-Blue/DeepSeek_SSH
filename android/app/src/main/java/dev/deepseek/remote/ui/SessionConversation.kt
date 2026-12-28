package dev.deepseek.remote.ui

import android.content.ClipData
import android.os.PersistableBundle
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.QuestionAnswer
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SessionConversation(
    state: RemoteState,
    model: RemoteModel,
    onMenu: () -> Unit,
    onNew: () -> Unit,
    notice: @Composable () -> Unit,
) {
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
    val viewportHeight by remember { derivedStateOf { list.layoutInfo.viewportSize.height } }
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
    // Keep the last line visible while the keyboard opens or the draft grows.
    // Reading older messages must never be interrupted by a resize.
    LaunchedEffect(latestMessage?.id, latestMessage?.text?.length, latestMessage?.queued, viewportHeight) {
        if (latestMessage == null || viewportHeight == 0 || list.isScrollInProgress) return@LaunchedEffect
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

    BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        val noticeLimit = minOf(144.dp, maxHeight * .24f)
        val taskLimit = minOf(188.dp, maxHeight * .31f)
        Column(Modifier.widthIn(max = 790.dp).fillMaxSize()) {
            ConversationHeader(
                title = session?.title ?: "会话",
                context = listOfNotNull(connectionName, workspaceName).joinToString(" · "),
                status = session?.status.orEmpty(),
                canRefresh = state.online && !state.busy,
                canStart = !state.mutationBusy,
                onMenu = onMenu,
                onRefresh = model::refresh,
                onNew = onNew,
            )
            Column(Modifier.padding(horizontal = 16.dp).heightIn(max = noticeLimit).verticalScroll(rememberScrollState())) {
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
                        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 18.dp),
                        verticalArrangement = Arrangement.spacedBy(22.dp),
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
                    androidx.compose.animation.AnimatedVisibility(
                        visible = !atEnd && messages.isNotEmpty(),
                        modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                        enter = fadeIn(), exit = fadeOut(),
                    ) {
                        GlassIconButton(Icons.Outlined.ArrowDownward, "跳到最新消息", onClick = {
                            following = true
                            scope.launch { scrollToLatest() }
                        })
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
            Column(Modifier.heightIn(max = taskLimit).verticalScroll(rememberScrollState())) {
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
                val disabledReason = when {
                    state.needsReview -> "核对消息状态后可继续发送"
                    state.link == Link.Offline -> "电脑离线，重新上线后可发送"
                    !state.online -> "中继连接恢复后可发送"
                    else -> state.writePausedReason
                }
                if (disabledReason != null) {
                    Row(
                        Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val muted = MaterialTheme.colorScheme.onSurfaceVariant
                        Icon(Icons.Outlined.Lock, null, Modifier.size(15.dp), tint = muted)
                        Text(disabledReason, style = MaterialTheme.typography.bodySmall, color = muted)
                    }
                }
            }
            ChatComposer(
                value = draft,
                onValueChange = { draft = it.take(16_000) },
                enabled = sendable,
                editable = sendable,
                busy = state.busy,
                placeholder = "发送消息",
                modifier = Modifier.padding(horizontal = 14.dp).padding(top = 6.dp, bottom = 10.dp),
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
                ApprovalSheet(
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
private fun ConversationHeader(
    title: String,
    context: String,
    status: String,
    canRefresh: Boolean,
    canStart: Boolean,
    onMenu: () -> Unit,
    onRefresh: () -> Unit,
    onNew: () -> Unit,
) {
    var details by remember { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        GlassIconButton(Icons.Outlined.Menu, "打开会话列表", onMenu)
        Box(Modifier.weight(1f)) {
            Column(
                Modifier.fillMaxWidth().clip(MaterialTheme.shapes.small)
                    .clickable(onClickLabel = "查看会话信息") { details = true }
                    .heightIn(min = 48.dp).padding(horizontal = 4.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        title, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleMedium,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    Icon(Icons.Outlined.ExpandMore, null, Modifier.size(17.dp), tint = colors.onSurfaceVariant)
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        context, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    SessionStatus(status)
                }
            }
            DropdownMenu(
                expanded = details, onDismissRequest = { details = false },
                shape = MaterialTheme.shapes.large, containerColor = colors.surface,
            ) {
                Column(Modifier.widthIn(max = 280.dp).padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(title, style = MaterialTheme.typography.titleMedium)
                    Text(context, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                    SessionStatus(status)
                }
            }
        }
        GlassPanel {
            Row {
                IconButton(onClick = onRefresh, enabled = canRefresh) {
                    Icon(Icons.Outlined.Refresh, "同步会话", Modifier.size(21.dp))
                }
                IconButton(onClick = onNew, enabled = canStart) {
                    Icon(Icons.Outlined.EditNote, "新对话", Modifier.size(25.dp))
                }
            }
        }
    }
}

@Composable
private fun ApprovalSheet(
    approval: ApprovalRequest,
    connectionName: String,
    sessionName: String,
    enabled: Boolean,
    onDismiss: () -> Unit,
    onResolve: (String) -> Unit,
) {
    var decision by remember(approval) { mutableStateOf<String?>(null) }
    val colors = MaterialTheme.colorScheme
    DecisionSheet(
        title = when (approval.kind) {
            "tool" -> "工具审批"
            "plan" -> "计划审批"
            "permission" -> "权限审批"
            else -> "会话审批"
        },
        submitLabel = "提交决定",
        canSubmit = enabled && decision != null,
        onDismiss = onDismiss,
        onSubmit = { decision?.let(onResolve) },
    ) {
        Text("$connectionName · $sessionName", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        Text(approval.title, style = MaterialTheme.typography.titleMedium)
        approval.detail?.let { detail ->
            Surface(
                color = colors.surfaceContainer, shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                SelectionContainer(Modifier.padding(14.dp)) { Text(detail, style = MaterialTheme.typography.bodyMedium) }
            }
        }
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            approval.choices.forEach { choice ->
                val selected = decision == choice.id
                val shape = MaterialTheme.shapes.medium
                Surface(
                    modifier = Modifier.fillMaxWidth().clip(shape).selectable(
                        selected = selected, enabled = enabled, role = Role.RadioButton, onClick = { decision = choice.id },
                    ),
                    shape = shape,
                    color = if (selected) colors.surfaceContainerHigh else colors.surfaceContainerLow,
                ) {
                    Row(
                        Modifier.heightIn(min = 52.dp).padding(horizontal = 15.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        RadioButton(selected = selected, enabled = enabled, onClick = null)
                        Text(choice.label, style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }
        }
    }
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
    GlassPanel(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp),
        shape = MaterialTheme.shapes.large,
    ) {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = if (actionLabel == null) 16.dp else 10.dp, top = 10.dp, bottom = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (approval) Icons.Outlined.VerifiedUser else Icons.Outlined.QuestionAnswer,
                null, Modifier.size(21.dp), tint = if (approval) colors.tertiary else colors.onSurface,
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                Text(hint, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
            if (actionLabel != null) {
                Button(onClick = onClick, contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp)) {
                    Text(actionLabel, style = MaterialTheme.typography.labelMedium)
                }
            }
        }
    }
}

@Composable
private fun ConversationMessage(message: Message, onCopy: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    if (message.role == "user" || message.role == "human") {
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
            Column(
                Modifier.fillMaxWidth(0.86f),
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Surface(
                    color = colors.surfaceContainer, contentColor = colors.onSurface,
                    shape = RoundedCornerShape(23.dp),
                ) {
                    SelectionContainer(Modifier.padding(horizontal = 17.dp, vertical = 10.dp)) {
                        Text(message.text, style = MaterialTheme.typography.bodyLarge)
                    }
                }
                if (message.queued) {
                    Text("已排队", Modifier.padding(end = 6.dp), color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelMedium)
                }
            }
        }
    } else {
        Column(Modifier.fillMaxWidth()) {
            if (message.role == "tool") {
                Text("工具", Modifier.padding(bottom = 6.dp), style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
            }
            SelectionContainer { MarkdownAnswer(message.text) }
            CopyTextButton(
                text = message.text, label = "复制回答", onCopied = onCopy,
                modifier = Modifier.offset(x = (-12).dp),
            )
        }
    }
}

@Composable
internal fun CopyTextButton(
    text: String,
    label: String,
    modifier: Modifier = Modifier,
    onCopied: () -> Unit = {},
) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember(text) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1_600)
            copied = false
        }
    }
    IconButton(
        modifier = modifier,
        onClick = {
            scope.launch {
                val clip = ClipData.newPlainText(label, text)
                clip.description.extras = PersistableBundle().apply {
                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                }
                clipboard.setClipEntry(ClipEntry(clip))
                copied = true
                onCopied()
            }
        },
    ) {
        Icon(
            if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
            if (copied) "已复制" else label,
            Modifier.size(18.dp),
            tint = if (copied) MaterialTheme.colorScheme.secondary else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
