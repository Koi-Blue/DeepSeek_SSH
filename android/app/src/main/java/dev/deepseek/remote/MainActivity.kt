package dev.deepseek.remote

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.deepseek.remote.ui.PocketTheme
import dev.deepseek.remote.ui.SessionDesk
import dev.deepseek.remote.ui.SessionConversation
import dev.deepseek.remote.ui.ConnectionSetup
import dev.deepseek.remote.ui.NewSessionSheet
import dev.deepseek.remote.ui.SyncNotice
import dev.deepseek.remote.ui.RemoteHome
import dev.deepseek.remote.ui.RemoteSettings
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
    private val model: RemoteModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge()
        setContent {
            val state by model.state.collectAsStateWithLifecycle()
            PocketTheme { key(state.activeConnectionId) { RemoteApp(state, model) } }
        }
    }

    override fun onStart() {
        super.onStart()
        model.setForeground(true)
    }

    override fun onStop() {
        model.setForeground(false)
        super.onStop()
    }
}

private enum class RemoteSection(val label: String, val icon: ImageVector) {
    Home("主页", Icons.Outlined.Home),
    Chats("聊天", Icons.Outlined.ChatBubbleOutline),
    Settings("设置", Icons.Outlined.Settings),
}

@Composable
private fun RemoteApp(state: RemoteState, model: RemoteModel) {
    var create by rememberSaveable { mutableStateOf(false) }
    var forget by rememberSaveable { mutableStateOf(false) }
    var addConnection by rememberSaveable { mutableStateOf(false) }
    var preferredWorkspace by rememberSaveable { mutableStateOf<String?>(null) }
    var section by rememberSaveable { mutableStateOf(RemoteSection.Home) }
    val sectionState = rememberSaveableStateHolder()
    val selected = state.selectedId

    BackHandler(enabled = !create && !forget && (addConnection || selected != null || section != RemoteSection.Home)) {
        if (addConnection) {
            if (!state.mutationBusy) {
                model.clearError()
                addConnection = false
            }
        } else if (selected != null) model.openSession(null) else section = RemoteSection.Home
    }
    LaunchedEffect(selected) {
        if (selected != null) section = RemoteSection.Chats
    }
    LaunchedEffect(state.login) {
        if (state.login == Login.Needed) {
            create = false
            forget = false
            preferredWorkspace = null
            section = RemoteSection.Home
            sectionState.removeState(RemoteSection.Chats)
        }
    }
    LaunchedEffect(state.online, selected) {
        if (state.online) {
            while (true) {
                delay(if (selected == null) 10_000 else 2_500)
                model.refresh()
            }
        }
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Box(
            Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()
                .windowInsetsPadding(WindowInsets.displayCutout),
        ) {
            when (state.login) {
                Login.Loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                Login.Needed -> ConnectionSetup(state, model)
                Login.Paired -> if (addConnection) {
                    ConnectionSetup(
                        state,
                        model,
                        onClose = {
                            model.clearError()
                            addConnection = false
                        },
                        onConnected = { addConnection = false },
                    )
                } else if (selected != null) {
                    key(selected) {
                        Column(Modifier.fillMaxWidth()) {
                            SessionConversation(state, model, notice = { SyncNotice(state, model) })
                        }
                    }
                } else {
                    Column(Modifier.fillMaxSize()) {
                        Box(Modifier.weight(1f)) {
                            when (section) {
                                RemoteSection.Home -> RemoteHome(
                                    state = state,
                                    onReconnect = model::retryConnection,
                                    onConnections = { section = RemoteSection.Settings },
                                    onChats = { section = RemoteSection.Chats },
                                    onOpen = model::openSession,
                                    onCreate = {
                                        preferredWorkspace = null
                                        create = true
                                    },
                                    notice = { SyncNotice(state, model) },
                                )
                                RemoteSection.Chats -> sectionState.SaveableStateProvider(section) {
                                    SessionDesk(
                                        state = state,
                                        onRefresh = model::refresh,
                                        onOpen = model::openSession,
                                        onCreate = { workspace ->
                                            preferredWorkspace = workspace
                                            create = true
                                        },
                                        notice = { SyncNotice(state, model) },
                                    )
                                }
                                RemoteSection.Settings -> RemoteSettings(
                                    state = state,
                                    onReconnect = model::retryConnection,
                                    onAdd = {
                                        model.clearError()
                                        addConnection = true
                                    },
                                    onSwitch = model::switchConnection,
                                    onForget = { forget = true },
                                    notice = { SyncNotice(state, model) },
                                )
                            }
                        }
                        NavigationBar(
                            containerColor = MaterialTheme.colorScheme.surface,
                            tonalElevation = 0.dp,
                            windowInsets = WindowInsets(0, 0, 0, 0),
                        ) {
                            RemoteSection.entries.forEach { destination ->
                                NavigationBarItem(
                                    selected = section == destination,
                                    onClick = { section = destination },
                                    icon = { Icon(destination.icon, null) },
                                    label = { Text(destination.label) },
                                    colors = NavigationBarItemDefaults.colors(
                                        indicatorColor = MaterialTheme.colorScheme.primaryContainer,
                                        selectedIconColor = MaterialTheme.colorScheme.onPrimaryContainer,
                                        selectedTextColor = MaterialTheme.colorScheme.primary,
                                    ),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    if (create && state.login == Login.Paired) {
        NewSessionSheet(state, model, preferredWorkspace, close = { create = false })
    }
    if (forget && state.login == Login.Paired) {
        AlertDialog(
            onDismissRequest = { forget = false },
            icon = { Icon(Icons.Outlined.LinkOff, null, tint = MaterialTheme.colorScheme.error) },
            title = { Text("忘记「${state.activeConnectionName ?: "当前连接"}」？") },
            text = { Text("这组电脑和手机的授权都会失效。其他已保存的连接可以继续使用。") },
            shape = MaterialTheme.shapes.extraLarge,
            containerColor = MaterialTheme.colorScheme.surface,
            dismissButton = { TextButton(onClick = { forget = false }) { Text("保留连接") } },
            confirmButton = {
                Button(
                    onClick = {
                        forget = false
                        model.forget()
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                ) { Text("忘记设备") }
            },
        )
    }
}
