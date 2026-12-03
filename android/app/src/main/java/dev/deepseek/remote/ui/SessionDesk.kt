package dev.deepseek.remote.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.Link
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.Session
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
    notice: @Composable () -> Unit,
) {
    var selectedWorkspace by rememberSaveable { mutableStateOf<String?>(null) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val workspaces = state.workspaces
    val filter = selectedWorkspace?.takeIf { id -> workspaces.any { it.id == id } }
    val workspaceNames = workspaces.associate { it.id to it.name }
    val rows = state.sessions.filter { entry ->
        val name = workspaceNames[entry.workspaceId].orEmpty()
        (filter == null || entry.workspaceId == filter) &&
            (query.isBlank() || entry.title.contains(query.trim(), ignoreCase = true) || name.contains(query.trim(), ignoreCase = true))
    }
    val canCreate = state.canWrite && !state.mutationBusy && !state.needsReview && workspaces.isNotEmpty()

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 740.dp).fillMaxSize()) {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 10.dp, top = 4.dp, bottom = 9.dp),
                horizontalArrangement = Arrangement.spacedBy(9.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("聊天", modifier = Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall)
                IconButton(onClick = {
                    searching = !searching
                    if (!searching) query = ""
                }) {
                    Icon(
                        if (searching) Icons.Outlined.Close else Icons.Outlined.Search,
                        if (searching) "关闭搜索" else "搜索会话",
                    )
                }
                IconButton(onClick = onRefresh, enabled = state.online && !state.busy) {
                    Icon(Icons.Outlined.Refresh, "同步会话")
                }
            }
            if (searching) {
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it.take(150) },
                    placeholder = { Text("按会话名称或工作区搜索") },
                    singleLine = true,
                    leadingIcon = { Icon(Icons.Outlined.Search, null) },
                    trailingIcon = if (query.isNotEmpty()) {
                        { IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, "清除搜索") } }
                    } else null,
                    modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 9.dp),
                    shape = MaterialTheme.shapes.medium,
                )
            }
            LazyColumn(
                modifier = Modifier.weight(1f),
                contentPadding = PaddingValues(start = 20.dp, end = 20.dp, top = 5.dp, bottom = 18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item { notice() }
                if (state.online) state.writePausedReason?.let { reason ->
                    item {
                        Text(reason, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.tertiary)
                    }
                }
                if (!state.online && state.sessions.isNotEmpty()) {
                    item {
                        val (title, _, tone) = connectionState(state)
                        StatusLabel(title, tone)
                    }
                }
                if (workspaces.isNotEmpty()) {
                    item {
                        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text("工作区", style = MaterialTheme.typography.titleSmall)
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                item {
                                    FilterChip(
                                        selected = filter == null,
                                        onClick = { selectedWorkspace = null },
                                        label = { Text("全部") },
                                    )
                                }
                                items(workspaces, key = { it.id }) { workspace ->
                                    FilterChip(
                                        selected = filter == workspace.id,
                                        onClick = { selectedWorkspace = workspace.id },
                                        label = { Text(workspace.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                        modifier = Modifier.widthIn(max = 200.dp),
                                        leadingIcon = {
                                            Icon(Icons.Outlined.FolderOpen, null, Modifier.size(FilterChipDefaults.IconSize))
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
                item {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                            Text(if (filter == null) "全部会话" else "工作区会话", style = MaterialTheme.typography.titleMedium)
                        if (rows.isNotEmpty() || state.listLoaded) {
                            Text("${rows.size} 条", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                if (rows.isEmpty()) {
                    item {
                        when {
                            state.online && !state.listLoaded -> CenteredProgress("正在同步会话")
                            query.isNotBlank() -> EmptyPanel(Icons.Outlined.SearchOff, "未找到匹配的会话", "试试其他会话名称或工作区。")
                            !state.online -> EmptyPanel(Icons.Outlined.Computer, "等待电脑上线", "电脑端接力恢复上线后，会话会自动同步。")
                            workspaces.isEmpty() -> EmptyPanel(Icons.Outlined.FolderOpen, "还没有工作区", "请先在当前连接的电脑上添加工作区。")
                            else -> EmptyPanel(Icons.Outlined.ChatBubbleOutline, "暂无会话", "可以在这里新建会话并让电脑继续处理。")
                        }
                    }
                }
                items(rows, key = { it.id }) { entry ->
                    SessionRow(entry, workspaceNames[entry.workspaceId], onOpen = { onOpen(entry.id) })
                }
            }
            Surface(color = MaterialTheme.colorScheme.background) {
                Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 10.dp)) {
                    Button(
                        onClick = { onCreate(filter) },
                        enabled = canCreate,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 49.dp),
                        shape = MaterialTheme.shapes.medium,
                    ) {
                        Icon(Icons.Outlined.Add, null, Modifier.size(21.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("新建会话")
                    }
                }
            }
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
internal fun SessionRow(session: Session, workspace: String?, onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Surface(
        onClick = onOpen,
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.small,
        color = colors.surface,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Row(
            Modifier.padding(horizontal = 13.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(session.title, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val meta = listOfNotNull(workspace, session.updatedAt?.let(::formatTime)).joinToString(" · ")
                if (meta.isNotBlank()) {
                    Text(meta, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                SessionStatus(session.status)
            }
            Icon(Icons.AutoMirrored.Outlined.ArrowForward, null, Modifier.size(17.dp), tint = colors.onSurfaceVariant)
        }
    }
}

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
        "completed", "complete", "done", "success", "succeeded" -> "已完成" to colors.secondary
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
        Text(label, color = tone, style = MaterialTheme.typography.labelMedium)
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
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.large,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(horizontal = 18.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            SquareIcon(icon)
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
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
