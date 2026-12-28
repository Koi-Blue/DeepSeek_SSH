package dev.deepseek.remote.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.Link
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.Workspace

@Composable
internal fun RemoteHome(
    state: RemoteState,
    model: RemoteModel,
    preferredWorkspace: String?,
    onWorkspace: (String) -> Unit,
    draft: String,
    onDraft: (String) -> Unit,
    onMenu: () -> Unit,
    onSearch: () -> Unit,
    onSettings: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val focus = LocalFocusManager.current
    val (status, hint, tone) = connectionState(state)
    val current = state.workspaces.firstOrNull { it.id == preferredWorkspace }
    var choosing by rememberSaveable { mutableStateOf(false) }
    val canSelect = !state.mutationBusy && state.workspaces.isNotEmpty()
    val canSend = canSelect && state.canWrite && !state.needsReview
    // Never silently retarget a draft if its workspace disappears.
    LaunchedEffect(state.workspaces, preferredWorkspace) {
        if (preferredWorkspace == null) state.workspaces.singleOrNull()?.let { onWorkspace(it.id) }
    }
    fun choose() {
        focus.clearFocus()
        choosing = true
    }

    BoxWithConstraints(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        val compact = maxHeight < 360.dp
        Column(Modifier.widthIn(max = 740.dp).fillMaxSize()) {
            if (!compact) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    GlassIconButton(Icons.Outlined.Menu, "打开会话列表", onMenu)
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        GlassPanel(shape = CircleShape) {
                            Row(
                                Modifier.clickable(onClick = onSettings, role = Role.Button, onClickLabel = "管理连接")
                                    .heightIn(min = 48.dp).padding(horizontal = 15.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(Modifier.size(8.dp).background(tone, CircleShape))
                                Text(
                                    state.activeConnectionName ?: "DSH", Modifier.weight(1f, fill = false),
                                    style = type.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                )
                                Icon(Icons.Outlined.KeyboardArrowDown, status, Modifier.size(18.dp))
                            }
                        }
                    }
                    GlassIconButton(Icons.Outlined.Search, "搜索会话", onSearch)
                }
            }
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 22.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (!compact && draft.isEmpty()) {
                    GlassMark(Modifier.size(68.dp))
                    Spacer(Modifier.height(20.dp))
                    Text(
                        if (state.online) "今天想做些什么？" else status,
                        style = type.headlineMedium, textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(12.dp))
                    val recent = state.sessions.firstOrNull()
                    if (recent != null && state.online) {
                        Row(
                            Modifier.clip(CircleShape).clickable(onClickLabel = "继续上次对话") { model.openSession(recent.id) }
                                .heightIn(min = 48.dp).padding(horizontal = 14.dp),
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Outlined.History, null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
                            Text(
                                "继续 · " + recent.title, modifier = Modifier.weight(1f, fill = false),
                                style = type.bodyMedium, color = colors.onSurfaceVariant,
                                maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                            Icon(Icons.Outlined.NorthEast, null, Modifier.size(16.dp), tint = colors.onSurfaceVariant)
                        }
                    }
                }
                if (!state.online) {
                    Text(
                        if (draft.isEmpty() && !compact) hint else "$status · $hint",
                        style = type.bodyMedium, color = colors.onSurfaceVariant, textAlign = TextAlign.Center,
                    )
                    if (state.link == Link.Unreachable || state.link == Link.CertificateError) {
                        TextButton(onClick = model::retryConnection) { Text("重新连接") }
                    }
                } else if (!state.listLoaded) {
                    CenteredProgress("正在同步工作区")
                } else if (state.workspaces.isEmpty()) {
                    Text("请先在电脑上添加工作区", style = type.bodyMedium, color = colors.onSurfaceVariant)
                }
                if (state.online) state.writePausedReason?.let {
                    Text(it, color = colors.tertiary, style = type.bodyMedium, textAlign = TextAlign.Center)
                }
                SyncNotice(state, model)
            }
            Column(Modifier.padding(start = 14.dp, end = 14.dp, bottom = 10.dp)) {
                if (state.workspaces.isNotEmpty()) {
                    TextButton(
                        onClick = ::choose, enabled = canSelect,
                        contentPadding = PaddingValues(horizontal = 12.dp),
                    ) {
                        Icon(Icons.Outlined.FolderOpen, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(7.dp))
                        Text(
                            current?.name ?: "选择工作区", Modifier.weight(1f, fill = false),
                            style = type.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        Icon(Icons.Outlined.KeyboardArrowDown, null, Modifier.padding(start = 4.dp).size(17.dp))
                    }
                }
                ChatComposer(
                    value = draft,
                    onValueChange = { onDraft(it.take(16_000)) },
                    onSend = {
                        if (current == null) choose()
                        else model.send(current.id, draft) { onDraft("") }
                    },
                    enabled = canSend,
                    busy = state.mutationBusy,
                    placeholder = "给 DSH 发消息",
                )
            }
        }
    }
    if (choosing) {
        WorkspacePicker(state.workspaces, current?.id, onSelect = {
            onWorkspace(it)
            choosing = false
        }, onClose = { choosing = false })
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WorkspacePicker(
    workspaces: List<Workspace>,
    selected: String?,
    onSelect: (String) -> Unit,
    onClose: () -> Unit,
) {
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Text("选择工作区", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(horizontal = 22.dp))
        LazyColumn(
            modifier = Modifier.fillMaxWidth().selectableGroup(),
            contentPadding = PaddingValues(start = 10.dp, end = 10.dp, top = 12.dp, bottom = 24.dp),
        ) {
            items(workspaces, key = { it.id }) { workspace ->
                val active = workspace.id == selected
                Row(
                    Modifier.fillMaxWidth().clip(MaterialTheme.shapes.medium)
                        .selectable(active, role = Role.RadioButton) { onSelect(workspace.id) }
                        .padding(horizontal = 14.dp, vertical = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.FolderOpen, null, Modifier.size(21.dp))
                    Text(workspace.name, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
                    if (active) Icon(Icons.Outlined.Check, "已选择", Modifier.size(22.dp))
                }
            }
        }
    }
}
