package dev.deepseek.remote.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.BuildConfig
import dev.deepseek.remote.ConnectionOption
import dev.deepseek.remote.Link
import dev.deepseek.remote.RemoteState

@Composable
internal fun RemoteSettings(
    state: RemoteState,
    onReconnect: () -> Unit,
    onAdd: () -> Unit,
    onSwitch: (String) -> Unit,
    onForget: () -> Unit,
    onBack: () -> Unit,
    notice: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val (title, hint, tone) = connectionState(state)
    val enabled = !state.mutationBusy
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 620.dp).fillMaxSize()) {
            Box(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                GlassIconButton(
                    Icons.AutoMirrored.Outlined.ArrowBack, "返回", onBack,
                    modifier = Modifier.align(Alignment.CenterStart),
                )
                Text("设置", style = type.titleMedium, modifier = Modifier.padding(horizontal = 50.dp))
            }
            Column(
                Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                    .padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                notice()
                GlassMark(Modifier.size(60.dp))
                Spacer(Modifier.height(12.dp))
                Text(
                    state.activeConnectionName ?: "当前连接",
                    style = type.headlineSmall,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(8.dp))
                StatusLabel(title, tone)
                Spacer(Modifier.height(5.dp))
                Text(hint, style = type.bodySmall, color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
                if (state.online) state.writePausedReason?.let {
                    Spacer(Modifier.height(6.dp))
                    Text(it, style = type.bodySmall, color = colors.tertiary, textAlign = TextAlign.Center)
                }
                if (state.link == Link.Unreachable || state.link == Link.CertificateError) {
                    TextButton(onClick = onReconnect, enabled = enabled) {
                        Icon(Icons.Outlined.Refresh, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("重新连接")
                    }
                }
                Spacer(Modifier.height(26.dp))
                Text(
                    "已保存的连接",
                    modifier = Modifier.fillMaxWidth().padding(start = 14.dp, bottom = 9.dp),
                    style = type.labelLarge,
                    color = colors.onSurfaceVariant,
                )
                GlassPanel(Modifier.fillMaxWidth()) {
                    Column(Modifier.fillMaxWidth().padding(vertical = 5.dp)) {
                        state.connections.forEach { connection ->
                            ConnectionRow(
                                connection = connection,
                                active = connection.id == state.activeConnectionId,
                                enabled = enabled,
                                onSwitch = { onSwitch(connection.id) },
                            )
                            HorizontalDivider(
                                modifier = Modifier.padding(start = 54.dp, end = 18.dp),
                                color = colors.outlineVariant.copy(alpha = 0.65f),
                            )
                        }
                        Row(
                            Modifier.fillMaxWidth()
                                .clickable(enabled = enabled, role = Role.Button, onClick = onAdd)
                                .heightIn(min = 54.dp).padding(horizontal = 18.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            val tint = if (enabled) colors.onSurface else colors.onSurfaceVariant
                            Icon(Icons.Outlined.Add, null, Modifier.size(22.dp), tint = tint)
                            Text("添加连接", style = type.titleMedium, color = tint)
                        }
                    }
                }
                Spacer(Modifier.height(16.dp))
                TextButton(
                    onClick = onForget,
                    enabled = enabled,
                    colors = ButtonDefaults.textButtonColors(contentColor = colors.error),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Icon(Icons.Outlined.LinkOff, null, Modifier.size(19.dp))
                    Spacer(Modifier.width(7.dp))
                    Text("忘记设备")
                }
                Spacer(Modifier.height(16.dp))
                Text("DSH 远程接力 " + BuildConfig.VERSION_NAME, style = type.bodySmall, color = colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun ConnectionRow(connection: ConnectionOption, active: Boolean, enabled: Boolean, onSwitch: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    val action = if (active) Modifier else Modifier.clickable(
        enabled = enabled, role = Role.Button, onClickLabel = "切换到" + connection.name, onClick = onSwitch,
    )
    Row(
        Modifier.fillMaxWidth().then(action).heightIn(min = 70.dp).padding(horizontal = 18.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(Icons.Outlined.Computer, null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(connection.name, style = if (active) type.titleMedium else type.bodyLarge)
            Text(connection.relayAddress, style = type.bodySmall, color = colors.onSurfaceVariant)
        }
        if (active) {
            Icon(Icons.Outlined.Check, "使用中", Modifier.size(22.dp), tint = colors.onSurface)
        } else {
            Text("切换", style = type.labelLarge, color = if (enabled) colors.onSurface else colors.onSurfaceVariant)
        }
    }
}
