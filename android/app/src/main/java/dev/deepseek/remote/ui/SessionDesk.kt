package dev.deepseek.remote.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.Link
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.Session
import dev.deepseek.remote.Workspace
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
internal fun SessionDesk(
    state: RemoteState,
    onRefresh: () -> Unit,
    onOpen: (String) -> Unit,
    onCreate: (String?) -> Unit,
    onSettings: () -> Unit,
    onClose: () -> Unit,
    searchRequested: Boolean,
    onSearchHandled: () -> Unit,
    notice: @Composable () -> Unit,
) {
    var selectedWorkspace by rememberSaveable { mutableStateOf<String?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    val list = rememberLazyListState()
    val searchFocus = remember { FocusRequester() }
    LaunchedEffect(searchRequested) {
        if (searchRequested) {
            list.scrollToItem(0)
            searchFocus.requestFocus()
            onSearchHandled()
        }
    }
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val names = remember(state.workspaces) { state.workspaces.associate { it.id to it.name } }
    val filter = selectedWorkspace?.takeIf { it in names }
    val zone = ZoneId.systemDefault()
    val today = LocalDate.now(zone)
    val groups = remember(state.sessions, filter, names, query, today, zone) {
        val text = query.trim()
        state.sessions.asSequence()
            .filter { filter == null || it.workspaceId == filter }
            .filter {
                text.isEmpty() || it.title.contains(text, ignoreCase = true) ||
                    names[it.workspaceId].orEmpty().contains(text, ignoreCase = true)
            }
            .sortedByDescending { it.updatedAt }
            .groupBy { entry ->
                val day = entry.updatedAt?.atZone(zone)?.toLocalDate()
                when {
                    day == null -> "其他会话"
                    day >= today -> "今天"
                    day == today.minusDays(1) -> "昨天"
                    day > today.minusDays(7) -> "过去 7 天"
                    day > today.minusDays(30) -> "过去 30 天"
                    else -> "更早"
                }
            }
    }

    fun leave(action: () -> Unit) {
        focus.clearFocus()
        action()
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        // In landscape the keyboard can leave less height than the header and footer combined.
        val compact = maxHeight < 330.dp
        Column(Modifier.fillMaxSize()) {
            if (!compact) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 18.dp, end = 10.dp, top = 6.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    GlassMark(Modifier.size(32.dp))
                    Text(
                        "DSH 远程接力", Modifier.weight(1f).padding(horizontal = 10.dp),
                        style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    IconButton(onClick = onRefresh, enabled = state.online && !state.busy) {
                        Icon(Icons.Outlined.Refresh, "同步会话", Modifier.size(21.dp))
                    }
                    GlassIconButton(Icons.Outlined.Close, "关闭侧栏", { leave(onClose) })
                }
            }
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DrawerSearch(query, Modifier.weight(1f).focusRequester(searchFocus)) {
                    query = it.take(150)
                    list.requestScrollToItem(0)
                }
                if (compact) {
                    IconButton(onClick = onRefresh, enabled = state.online && !state.busy) {
                        Icon(Icons.Outlined.Refresh, "同步会话")
                    }
                    IconButton(onClick = { leave(onClose) }) { Icon(Icons.Outlined.Close, "关闭侧栏") }
                }
            }
            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f),
                state = list,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
            ) {
                item(key = "actions") {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Row(
                            Modifier.weight(1f).clip(MaterialTheme.shapes.medium)
                                .clickable(role = Role.Button, enabled = !state.mutationBusy) {
                                    leave { onCreate(filter) }
                                }.heightIn(min = 48.dp).padding(horizontal = 12.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Outlined.EditNote, null, Modifier.size(21.dp))
                            Text("新对话", style = MaterialTheme.typography.titleSmall)
                        }
                        if (names.isNotEmpty()) {
                            WorkspaceFilter(state.workspaces, filter, Modifier.weight(1.25f)) {
                                selectedWorkspace = it
                                list.requestScrollToItem(0)
                            }
                        }
                    }
                }
                item(key = "notice") {
                    Column(Modifier.padding(horizontal = 6.dp)) { notice() }
                }
                if (state.online) state.writePausedReason?.let { reason ->
                    item(key = "paused") {
                        Text(
                            reason, Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            style = MaterialTheme.typography.bodySmall, color = colors.tertiary,
                        )
                    }
                }
                if (groups.isEmpty()) {
                    item(key = "empty") {
                        when {
                            state.online && !state.listLoaded -> CenteredProgress("正在同步会话")
                            query.isNotBlank() -> EmptyPanel(Icons.Outlined.SearchOff, "没有找到会话", "试试其他会话名称或工作区。")
                            !state.online -> EmptyPanel(Icons.Outlined.Computer, "等待电脑上线", "电脑上线后会自动同步会话。")
                            names.isEmpty() -> EmptyPanel(Icons.Outlined.FolderOpen, "还没有工作区", "请先在电脑上添加工作区。")
                            else -> EmptyPanel(Icons.Outlined.ChatBubbleOutline, "暂无会话", "点「新对话」开始聊天。")
                        }
                    }
                }
                groups.forEach { (day, sessions) ->
                    item(key = "day:$day") {
                        Text(
                            day, Modifier.padding(start = 12.dp, top = 16.dp, bottom = 5.dp).semantics { heading() },
                            color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    items(sessions, key = { "session:${it.id}" }, contentType = { "session" }) { entry ->
                        HistoryRow(entry, names[entry.workspaceId], state.selectedId == entry.id) {
                            leave { onOpen(entry.id) }
                        }
                    }
                }
                if (compact) item(key = "settings") { ConnectionFooter(state) { leave(onSettings) } }
            }
            if (!compact) ConnectionFooter(state) { leave(onSettings) }
        }
    }
}

@Composable
private fun DrawerSearch(query: String, modifier: Modifier, onChange: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val focus = LocalFocusManager.current
    BasicTextField(
        value = query, onValueChange = onChange, singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
        cursorBrush = SolidColor(colors.primary),
        modifier = modifier.clip(CircleShape).background(colors.onSurface.copy(alpha = 0.065f))
            .semantics { contentDescription = "搜索会话或工作区" },
        decorationBox = { input ->
            Row(
                Modifier.heightIn(min = 48.dp).padding(start = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.Search, null, Modifier.size(21.dp), tint = colors.onSurfaceVariant)
                Box(Modifier.weight(1f).padding(vertical = 8.dp)) {
                    if (query.isEmpty()) Text(
                        "搜索会话或工作区", style = MaterialTheme.typography.bodyMedium,
                        color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    input()
                }
                if (query.isNotEmpty()) {
                    IconButton(onClick = { onChange("") }) {
                        Icon(Icons.Outlined.Close, "清除搜索", Modifier.size(19.dp))
                    }
                } else Spacer(Modifier.width(6.dp))
            }
        },
    )
}

@Composable
private fun WorkspaceFilter(
    workspaces: List<Workspace>,
    filter: String?,
    modifier: Modifier,
    onSelect: (String?) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    Box(modifier) {
        Row(
            Modifier.fillMaxWidth().clip(MaterialTheme.shapes.medium).clickable(
                role = Role.Button, onClickLabel = "筛选工作区",
            ) {
                focus.clearFocus()
                expanded = true
            }.heightIn(min = 48.dp).padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
        ) {
            val tint = if (filter == null) colors.onSurfaceVariant else colors.primary
            Icon(Icons.Outlined.FolderOpen, null, Modifier.size(18.dp), tint = tint)
            Text(
                workspaces.firstOrNull { it.id == filter }?.name ?: "全部工作区",
                modifier = Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodyMedium, color = tint,
            )
            Icon(Icons.Outlined.ExpandMore, null, Modifier.size(18.dp), tint = tint)
        }
        DropdownMenu(
            expanded = expanded, onDismissRequest = { expanded = false },
            modifier = Modifier.widthIn(min = 184.dp, max = 280.dp).heightIn(max = 336.dp),
            shape = MaterialTheme.shapes.large, containerColor = colors.surface,
        ) {
            (listOf<Workspace?>(null) + workspaces).forEach { workspace ->
                val active = workspace?.id == filter
                DropdownMenuItem(
                    text = { Text(workspace?.name ?: "全部工作区", maxLines = 2, overflow = TextOverflow.Ellipsis) },
                    modifier = Modifier.semantics { selected = active },
                    trailingIcon = if (active) {
                        { Icon(Icons.Outlined.Check, null, Modifier.size(18.dp)) }
                    } else null,
                    onClick = {
                        expanded = false
                        onSelect(workspace?.id)
                    },
                )
            }
        }
    }
}

@Composable
private fun ConnectionFooter(state: RemoteState, onSettings: () -> Unit) {
    val (label, _, tone) = connectionState(state)
    val shape = RoundedCornerShape(26.dp)
    GlassPanel(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), shape = shape) {
        Row(
            Modifier.fillMaxWidth().clip(shape).clickable(role = Role.Button, onClick = onSettings)
                .padding(horizontal = 14.dp, vertical = 11.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(38.dp).background(MaterialTheme.colorScheme.primary, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.Computer, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onPrimary)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    state.activeConnectionName ?: "当前连接", maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleSmall,
                )
                StatusLabel(label, tone)
            }
            Icon(Icons.Outlined.Settings, "连接设置", Modifier.size(22.dp))
        }
    }
}

@Composable
internal fun connectionState(state: RemoteState): Triple<String, String, Color> {
    val colors = MaterialTheme.colorScheme
    val title = when (state.link) {
        Link.Online -> "电脑在线"
        Link.Offline -> "电脑离线"
        Link.Connecting, Link.Connected -> "正在连接电脑"
        Link.Unreachable -> "中继未连接"
        Link.CertificateError -> "中继证书验证失败"
    }
    val hint = when (state.link) {
        Link.Online -> "可以续接会话和新建任务"
        Link.Offline -> state.lastSeen?.let { "最后在线 ${formatTime(it)}" } ?: "请在电脑上打开接力插件"
        Link.Connecting, Link.Connected -> "正在确认电脑在线状态"
        Link.Unreachable -> "网络恢复后会自动重连"
        Link.CertificateError -> "请核对手机时间和中继证书"
    }
    val tone = when (state.link) {
        Link.Online -> colors.secondary
        Link.Offline -> colors.tertiary
        Link.CertificateError -> colors.error
        else -> colors.onSurfaceVariant
    }
    return Triple(title, hint, tone)
}

@Composable
private fun HistoryRow(session: Session, workspace: String?, active: Boolean, onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val meta = listOfNotNull(workspace, session.updatedAt?.let(::formatTime)).joinToString(" · ")
    val status = session.status.lowercase()
    Column(
        Modifier.fillMaxWidth().clip(MaterialTheme.shapes.medium)
            .background(if (active) colors.onSurface.copy(alpha = 0.085f) else Color.Transparent)
            .semantics { selected = active }
            .clickable(role = Role.Button, onClick = onOpen)
            .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterVertically),
    ) {
        Text(
            session.title.ifBlank { "无标题会话" }, maxLines = 1, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
        )
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (meta.isNotBlank()) {
                Text(
                    meta, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                )
            }
            if (status !in completedStatuses) SessionStatus(status)
        }
    }
}

private val completedStatuses = setOf("completed", "complete", "done", "success", "succeeded")

@Composable
internal fun SquareIcon(icon: ImageVector, modifier: Modifier = Modifier) {
    Surface(modifier, shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.primaryContainer) {
        Box(Modifier.size(38.dp), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onPrimaryContainer)
        }
    }
}

@Composable
internal fun SessionStatus(status: String) {
    val colors = MaterialTheme.colorScheme
    val (label, tone) = when (status.lowercase()) {
        "running", "streaming", "inprogress", "in_progress", "in-progress", "processing", "active", "busy" -> "运行中" to colors.primary
        "pending", "queued" -> "排队中" to colors.onSurfaceVariant
        "approval", "waiting_for_approval", "needs_approval", "awaiting_approval", "waiting-approval" -> "等待审批" to colors.tertiary
        "waiting", "waiting_for_reply", "waiting_for_answer", "waiting_for_question" -> "等待回答" to colors.tertiary
        "waiting_for_desktop" -> "等待桌面处理" to colors.tertiary
        in completedStatuses -> "已完成" to colors.secondary
        "failed", "error" -> "失败" to colors.error
        "cancelled", "canceled", "aborted", "interrupted" -> "已中止" to colors.onSurfaceVariant
        else -> return
    }
    StatusLabel(label, tone)
}

@Composable
internal fun StatusLabel(label: String, tone: Color) {
    Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).background(tone, CircleShape))
        Text(label, color = tone, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
internal fun CenteredProgress(label: String) {
    Row(
        Modifier.fillMaxWidth().padding(20.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        Text(label, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
internal fun EmptyPanel(icon: ImageVector, title: String, detail: String) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 30.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        SquareIcon(icon)
        Text(title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        Text(
            detail, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
internal fun SyncNotice(state: RemoteState, model: RemoteModel) {
    state.error?.let { InlineNotice(it, if (state.needsReview) null else model::clearError) }
    if (state.needsReview) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            TextButton(onClick = model::refresh, enabled = state.online) { Text("重新同步") }
            TextButton(onClick = model::confirmReviewed, enabled = state.online) { Text("我已核对") }
        }
    }
}

@Composable
internal fun InlineNotice(text: String, dismiss: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    Surface(
        color = colors.errorContainer, contentColor = colors.onErrorContainer,
        shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(start = 11.dp, end = if (dismiss == null) 11.dp else 0.dp, top = 7.dp, bottom = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Info, null, Modifier.size(19.dp))
            Text(text, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
            if (dismiss != null) {
                IconButton(onClick = dismiss) { Icon(Icons.Outlined.Close, "关闭提示", Modifier.size(18.dp)) }
            }
        }
    }
}

private fun formatTime(value: Instant): String {
    val local = value.atZone(ZoneId.systemDefault())
    val pattern = if (local.toLocalDate() == LocalDate.now(local.zone)) "HH:mm" else "M月d日 HH:mm"
    return local.format(DateTimeFormatter.ofPattern(pattern))
}
