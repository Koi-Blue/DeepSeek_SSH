package dev.deepseek.remote.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.BuildConfig
import dev.deepseek.remote.R
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState
import dev.deepseek.remote.normalizeMatchId
import dev.deepseek.remote.validMatchPassword

@Composable
internal fun BrandMark(modifier: Modifier = Modifier) {
    Image(painterResource(R.drawable.ic_launcher), contentDescription = null, modifier = modifier)
}

@Composable
internal fun ConnectionSetup(
    state: RemoteState,
    model: RemoteModel,
    onClose: (() -> Unit)? = null,
    onConnected: () -> Unit = {},
) {
    val initialAddress = state.relayAddress ?: BuildConfig.DEFAULT_RELAY
    var address by rememberSaveable { mutableStateOf(initialAddress) }
    var showAddress by rememberSaveable { mutableStateOf(initialAddress.isBlank()) }
    var name by rememberSaveable { mutableStateOf("") }
    var id by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val ready = !state.busy && address.isNotBlank() && normalizeMatchId(id) != null && validMatchPassword(password)
    val login = {
        if (ready) {
            focus.clearFocus()
            showPassword = false
            model.login(address, id, password, name) {
                password = ""
                onConnected()
            }
        }
    }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 540.dp).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = 22.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                BrandMark(Modifier.size(42.dp))
                Text(if (onClose == null) "连接你的电脑" else "添加电脑", style = MaterialTheme.typography.headlineMedium)
                Text(
                    "输入电脑端 DSH「手机接力」设置的连接 ID 和密码。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Surface(
                shape = MaterialTheme.shapes.large,
                color = MaterialTheme.colorScheme.surface,
                border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                Column(Modifier.fillMaxWidth().padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    state.error?.let { InlineNotice(it, model::clearError) }
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it.take(80) },
                        label = { Text("连接名称（可选）") },
                        placeholder = { Text("例如办公电脑或家用电脑") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        enabled = !state.busy,
                        shape = MaterialTheme.shapes.small,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    )
                    OutlinedTextField(
                        value = id,
                        onValueChange = { id = it.take(64) },
                        label = { Text("连接 ID") },
                        placeholder = { Text("例如 remote-desk") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        enabled = !state.busy,
                        shape = MaterialTheme.shapes.small,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Uri,
                            imeAction = ImeAction.Next,
                            autoCorrectEnabled = false,
                        ),
                    )
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it.take(256) },
                        label = { Text("连接密码") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        enabled = !state.busy,
                        shape = MaterialTheme.shapes.small,
                        visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showPassword = !showPassword }) {
                                Icon(
                                    if (showPassword) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                    if (showPassword) "隐藏密码" else "显示密码",
                                )
                            }
                        },
                        supportingText = { Text("至少 12 个字符，需与电脑端完全一致") },
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Password,
                            imeAction = ImeAction.Go,
                            autoCorrectEnabled = false,
                        ),
                        keyboardActions = KeyboardActions(onGo = { login() }),
                    )
                    Button(
                        onClick = login,
                        enabled = ready,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 49.dp),
                        shape = MaterialTheme.shapes.small,
                    ) {
                        if (state.busy) {
                            CircularProgressIndicator(Modifier.size(17.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
                            Spacer(Modifier.width(8.dp))
                        }
                        Text(if (state.busy) "正在登录…" else "登录并连接")
                        if (!state.busy) {
                            Spacer(Modifier.width(8.dp))
                            Icon(Icons.AutoMirrored.Outlined.ArrowForward, null, Modifier.size(19.dp))
                        }
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    TextButton(
                        onClick = { showAddress = !showAddress },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Outlined.Settings, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("中继设置", Modifier.weight(1f))
                        Icon(if (showAddress) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore, null)
                    }
                    if (showAddress) {
                        OutlinedTextField(
                            value = address,
                            onValueChange = { address = it.take(300) },
                            label = { Text("中继 HTTPS 地址") },
                            modifier = Modifier.fillMaxWidth(),
                            singleLine = true,
                            enabled = !state.busy,
                            shape = MaterialTheme.shapes.small,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                        )
                    }
                }
            }
            if (onClose != null) {
                TextButton(onClick = onClose, enabled = !state.mutationBusy) { Text("返回连接列表") }
            }
            Row(
                Modifier.padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.Lock, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.secondary)
                Text(
                    "会话端到端加密 · 登录后自动恢复连接",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
