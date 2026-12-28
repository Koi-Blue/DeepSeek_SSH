package dev.deepseek.remote.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Badge
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.deepseek.remote.BuildConfig
import dev.deepseek.remote.RemoteModel
import dev.deepseek.remote.RemoteState

@Composable
internal fun ConnectionSetup(
    state: RemoteState,
    model: RemoteModel,
    onClose: (() -> Unit)? = null,
    onConnected: () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    val type = MaterialTheme.typography
    var address by rememberSaveable { mutableStateOf(state.relayAddress ?: BuildConfig.DEFAULT_RELAY) }
    var name by rememberSaveable { mutableStateOf("") }
    var id by rememberSaveable { mutableStateOf("") }
    // Never put credentials or the visibility toggle into the saved activity state.
    var password by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val typing = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val enabled = !state.mutationBusy
    val login = {
        if (enabled) {
            focus.clearFocus()
            showPassword = false
            // The model validates each field locally and supplies a specific error before login.
            model.login(address, id, password, name) {
                password = ""
                onConnected()
            }
        }
    }

    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        if (onClose != null) {
            Box(Modifier.widthIn(max = 540.dp).fillMaxWidth().padding(start = 14.dp, top = 6.dp)) {
                GlassIconButton(Icons.AutoMirrored.Outlined.ArrowBack, "返回连接列表", onClose, enabled = enabled)
            }
        }
        Column(
            Modifier.widthIn(max = 540.dp).weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = 22.dp, vertical = if (typing) 10.dp else 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            if (!typing) {
                GlassMark(Modifier.size(76.dp))
                Spacer(Modifier.height(16.dp))
            }
            Text(
                if (onClose == null) "连接你的电脑" else "添加电脑",
                style = if (typing) type.titleLarge else type.headlineMedium,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(10.dp))
            Text(
                "在电脑的「共享本机」中点击「允许手机登录」\n请在 3 分钟内完成连接",
                textAlign = TextAlign.Center,
                style = type.bodyMedium,
                color = colors.onSurfaceVariant,
            )
            Spacer(Modifier.height(if (typing) 12.dp else 28.dp))
            GlassPanel(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(horizontal = 4.dp, vertical = 6.dp)) {
                    ConnectionField(
                        address, { address = it.take(300) }, enabled,
                        Icons.Outlined.Language, "中继地址", "https://…",
                        keyboardType = KeyboardType.Uri,
                    )
                    FieldDivider()
                    ConnectionField(
                        id, { id = it.take(64) }, enabled,
                        Icons.Outlined.Badge, "连接 ID", "电脑上设置的 ID",
                        keyboardType = KeyboardType.Uri,
                    )
                    FieldDivider()
                    ConnectionField(
                        password, { password = it.take(256) }, enabled,
                        Icons.Outlined.Lock, "连接密码", "至少 12 个字符",
                        keyboardType = KeyboardType.Password,
                        transformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                        onSubmit = login,
                        trailing = {
                            IconButton(onClick = { showPassword = !showPassword }, enabled = enabled) {
                                Icon(
                                    if (showPassword) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                    if (showPassword) "隐藏密码" else "显示密码",
                                    Modifier.size(21.dp),
                                )
                            }
                        },
                    )
                    FieldDivider()
                    ConnectionField(
                        name, { name = it.take(80) }, enabled,
                        Icons.Outlined.Computer, "连接名称（可选）", "例如，办公电脑",
                        onSubmit = login,
                    )
                }
            }
            state.error?.let {
                Spacer(Modifier.height(14.dp))
                InlineNotice(it, model::clearError)
            }
            Spacer(Modifier.height(20.dp))
            Button(
                onClick = login,
                enabled = enabled,
                modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = colors.onSurface, contentColor = colors.surface),
            ) {
                if (state.busy) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
                    Spacer(Modifier.width(8.dp))
                }
                Text(if (state.busy) "正在登录…" else "登录并连接", style = type.titleMedium)
                if (!state.busy) {
                    Spacer(Modifier.width(8.dp))
                    Icon(Icons.AutoMirrored.Outlined.ArrowForward, null, Modifier.size(19.dp))
                }
            }
            Spacer(Modifier.height(18.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.VerifiedUser, null, Modifier.size(15.dp), tint = colors.onSurfaceVariant)
                Text("会话端到端加密 · 登录后自动重连", style = type.bodySmall, color = colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun FieldDivider() {
    HorizontalDivider(
        modifier = Modifier.padding(start = 50.dp, end = 16.dp),
        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.65f),
    )
}

@Composable
private fun ConnectionField(
    value: String,
    onChange: (String) -> Unit,
    enabled: Boolean,
    icon: ImageVector,
    label: String,
    hint: String,
    keyboardType: KeyboardType = KeyboardType.Text,
    transformation: VisualTransformation = VisualTransformation.None,
    onSubmit: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    TextField(
        value = value,
        onValueChange = onChange,
        enabled = enabled,
        label = { Text(label) },
        placeholder = { Text(hint) },
        leadingIcon = { Icon(icon, contentDescription = null, modifier = Modifier.size(21.dp)) },
        trailingIcon = trailing,
        modifier = Modifier.fillMaxWidth().heightIn(min = 60.dp),
        singleLine = true,
        visualTransformation = transformation,
        keyboardOptions = KeyboardOptions(
            keyboardType = keyboardType,
            autoCorrectEnabled = false,
            imeAction = if (onSubmit == null) ImeAction.Next else ImeAction.Go,
        ),
        keyboardActions = KeyboardActions(onGo = { onSubmit?.invoke() }),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = Color.Transparent,
            unfocusedContainerColor = Color.Transparent,
            disabledContainerColor = Color.Transparent,
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            disabledIndicatorColor = Color.Transparent,
            focusedLeadingIconColor = colors.onSurface,
            unfocusedLeadingIconColor = colors.onSurfaceVariant,
        ),
    )
}
