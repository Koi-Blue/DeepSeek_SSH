package dev.deepseek.remote.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.BuildConfig
import dev.deepseek.remote.Link
import dev.deepseek.remote.RemoteState

@Composable
internal fun RemoteHome(
    state: RemoteState,
    onReconnect: () -> Unit,
    onConnections: () -> Unit,
    onChats: () -> Unit,
    onOpen: (String) -> Unit,
    onCreate: () -> Unit,
    notice: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val (title, hint, tone) = connectionState(state)
    val canCreate = state.canWrite && !state.mutationBusy && !state.needsReview && state.workspaces.isNotEmpty()
    val workspaces = state.workspaces.associate { it.id to it.name }

    SectionColumn {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            BrandMark(Modifier.size(34.dp))
            Text("DSH 远程接力", style = MaterialTheme.typography.titleLarge)
        }
        notice()
        SectionCard {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(13.dp)) {
                Icon(Icons.Outlined.Computer, null, tint = colors.primary, modifier = Modifier.size(25.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(state.activeConnectionName ?: "电脑", style = MaterialTheme.typography.titleMedium)
                    StatusLabel(title, tone)
                    Text(hint, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                }
                if (state.link == Link.Unreachable || state.link == Link.CertificateError) {
                    IconButton(onClick = onReconnect) {
                        Icon(Icons.Outlined.Refresh, "重新连接")
                    }
                }
            }
            TextButton(onClick = onConnections, enabled = !state.mutationBusy) { Text("管理连接") }
        }
        Button(
            onClick = onCreate,
            enabled = canCreate,
            shape = MaterialTheme.shapes.small,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) {
            Icon(Icons.Outlined.Add, null, Modifier.size(20.dp))
            Spacer(Modifier.width(7.dp))
            Text("新建会话")
        }
        if (state.online) state.writePausedReason?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = colors.tertiary)
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("最近会话", style = MaterialTheme.typography.titleLarge)
            TextButton(onClick = onChats) {
                Text("全部会话")
                Spacer(Modifier.width(4.dp))
                Icon(Icons.AutoMirrored.Outlined.ArrowForward, null, Modifier.size(16.dp))
            }
        }
        if (state.sessions.isEmpty()) {
            val label = when {
                !state.online -> "电脑上线后会同步会话。"
                !state.listLoaded -> "正在同步会话…"
                state.workspaces.isEmpty() -> "请先在当前连接的电脑上添加工作区。"
                else -> "还没有会话。"
            }
            Text(label, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
        } else {
            state.sessions.take(4).forEach { session ->
                SessionRow(session, workspaces[session.workspaceId]) { onOpen(session.id) }
            }
        }
    }
}

@Composable
internal fun RemoteSettings(
    state: RemoteState,
    onReconnect: () -> Unit,
    onAdd: () -> Unit,
    onSwitch: (String) -> Unit,
    onForget: () -> Unit,
    notice: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val (title, hint, tone) = connectionState(state)
    SectionColumn {
        Text("设置", style = MaterialTheme.typography.headlineSmall)
        notice()
        SectionCard {
            Text("已保存的连接", style = MaterialTheme.typography.titleMedium)
            state.connections.forEach { connection ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(connection.name, style = MaterialTheme.typography.bodyLarge)
                        Text(connection.relayAddress, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                    }
                    if (connection.id == state.activeConnectionId) {
                        Text("使用中", style = MaterialTheme.typography.labelMedium, color = colors.primary)
                    } else {
                        TextButton(onClick = { onSwitch(connection.id) }, enabled = !state.mutationBusy) { Text("切换") }
                    }
                }
            }
            OutlinedButton(onClick = onAdd, enabled = !state.mutationBusy, shape = MaterialTheme.shapes.small) {
                Icon(Icons.Outlined.Add, null, Modifier.size(18.dp))
                Spacer(Modifier.width(6.dp))
                Text("添加连接")
            }
        }
        SectionCard {
            Text(state.activeConnectionName ?: "当前连接", style = MaterialTheme.typography.titleMedium)
            StatusLabel(title, tone)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            if (state.online) state.writePausedReason?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.tertiary)
            }
            OutlinedButton(
                onClick = onReconnect,
                enabled = !state.mutationBusy && state.link in setOf(Link.Unreachable, Link.CertificateError),
                shape = MaterialTheme.shapes.small,
            ) { Text("重新连接") }
        }
        SectionCard {
            Text("当前设备授权", style = MaterialTheme.typography.titleMedium)
            TextButton(
                onClick = onForget,
                enabled = !state.mutationBusy,
                colors = ButtonDefaults.textButtonColors(contentColor = colors.error),
                contentPadding = PaddingValues(horizontal = 7.dp),
            ) {
                Icon(Icons.Outlined.LinkOff, null, Modifier.size(19.dp))
                Spacer(Modifier.width(6.dp))
                Text("忘记设备")
            }
        }
        Text("DSH 远程接力 " + BuildConfig.VERSION_NAME, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
    }
}

@Composable
private fun SectionColumn(content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            modifier = Modifier.widthIn(max = 740.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(13.dp),
            content = content,
        )
    }
}

@Composable
private fun SectionCard(content: @Composable ColumnScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = colors.surface,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(9.dp), content = content)
    }
}
