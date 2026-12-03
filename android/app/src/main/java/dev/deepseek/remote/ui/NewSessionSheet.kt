package dev.deepseek.remote.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddComment
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.Workspace

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NewSessionSheet(state: RemoteState, model: RemoteModel, initialWorkspaceId: String?, close: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var workspaceId by rememberSaveable {
        mutableStateOf(initialWorkspaceId ?: state.workspaces.singleOrNull()?.id)
    }
    var draft by rememberSaveable { mutableStateOf("") }
    val canEdit = !state.busy && !state.needsReview
    val canSend = state.canWrite && canEdit && draft.isNotBlank() && state.workspaces.any { it.id == workspaceId }
    ModalBottomSheet(
        onDismissRequest = { if (!state.busy) close() },
        sheetState = sheet,
        containerColor = colors.surface,
        contentColor = colors.onSurface,
        shape = MaterialTheme.shapes.extraLarge,
    ) {
        Column(
            Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState())
                .padding(start = 22.dp, end = 22.dp, bottom = 20.dp, top = 5.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(11.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SquareIcon(Icons.Outlined.AddComment)
                Column(Modifier.weight(1f)) {
                    Text("新建会话", style = MaterialTheme.typography.headlineSmall)
                    Text("会话和任务保存在电脑的 DSH 中", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                }
            }
            Text("选择工作区", style = MaterialTheme.typography.titleSmall)
            Column(
                Modifier.heightIn(max = 224.dp).verticalScroll(rememberScrollState()).selectableGroup(),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                state.workspaces.forEach { workspace ->
                    WorkspaceOption(
                        workspace = workspace, isSelected = workspaceId == workspace.id, enabled = canEdit,
                        onSelect = { workspaceId = workspace.id },
                    )
                }
            }
            OutlinedTextField(
                value = draft, onValueChange = { draft = it.take(16_000) },
                label = { Text("第一条消息") },
                placeholder = { Text("你想让电脑处理什么？") },
                enabled = canEdit, minLines = 3, maxLines = 5,
                shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth(),
            )
            if (!state.online) InlineNotice("电脑暂不可用，已输入的内容会保留。", null)
            if (state.online) state.writePausedReason?.let { InlineNotice(it, null) }
            SyncNotice(state, model)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = close, enabled = !state.busy) { Text("取消") }
                Button(
                    onClick = { workspaceId?.let { model.send(it, draft, close) } },
                    enabled = canSend, modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                    shape = MaterialTheme.shapes.small,
                ) {
                    if (state.busy) {
                        CircularProgressIndicator(Modifier.size(17.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(if (state.busy) "正在创建…" else "创建并发送")
                }
            }
        }
    }
}

@Composable
private fun WorkspaceOption(workspace: Workspace, isSelected: Boolean, enabled: Boolean, onSelect: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = MaterialTheme.shapes.small
    Surface(
        modifier = Modifier.fillMaxWidth().clip(shape).selectable(
            selected = isSelected, enabled = enabled, role = Role.RadioButton, onClick = onSelect,
        ),
        color = if (isSelected) colors.primaryContainer else colors.surfaceContainerLow,
        shape = shape,
        border = BorderStroke(1.dp, if (isSelected) colors.primary else colors.outlineVariant),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(9.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.FolderOpen, null, Modifier.size(20.dp), tint = colors.primary)
            Text(workspace.name, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            RadioButton(selected = isSelected, onClick = null, enabled = enabled)
        }
    }
}
