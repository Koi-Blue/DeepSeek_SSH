package dev.deepseek.remote

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.deepseek.remote.ui.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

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

@Composable
private fun RemoteApp(state: RemoteState, model: RemoteModel) {
    var forget by rememberSaveable { mutableStateOf(false) }
    var settings by rememberSaveable { mutableStateOf(false) }
    var addConnection by rememberSaveable { mutableStateOf(false) }
    var preferredWorkspace by rememberSaveable { mutableStateOf<String?>(null) }
    var draft by rememberSaveable { mutableStateOf("") }
    var searchRequested by remember { mutableStateOf(false) }
    val screenState = rememberSaveableStateHolder()
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val selected = state.selectedId

    fun openDrawer(search: Boolean) {
        focus.clearFocus()
        scope.launch {
            drawer.open()
            searchRequested = search
        }
    }
    fun closeDrawer() {
        searchRequested = false
        scope.launch { drawer.close() }
    }
    fun newChat(workspace: String? = null) {
        focus.clearFocus()
        if (workspace != null) preferredWorkspace = workspace
        if (selected != null) model.openSession(null)
    }

    BackHandler(enabled = !forget && (drawer.isOpen || addConnection || settings || selected != null)) {
        when {
            drawer.isOpen -> closeDrawer()
            addConnection -> if (!state.mutationBusy) {
                model.clearError()
                addConnection = false
            }
            settings -> settings = false
            else -> newChat()
        }
    }
    LaunchedEffect(drawer.currentValue, state.online) {
        if (drawer.isOpen) model.refreshDirectory()
    }
    LaunchedEffect(drawer.currentValue) {
        if (drawer.isClosed) {
            focus.clearFocus()
            searchRequested = false
        }
    }
    LaunchedEffect(state.online, selected, drawer.currentValue) {
        if (state.online) {
            while (true) {
                delay(if (selected == null || drawer.isOpen) 10_000 else 2_500)
                if (drawer.isOpen) model.refreshDirectory() else model.refresh()
            }
        }
    }

    GlassScene {
        Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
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
                } else if (settings) {
                    RemoteSettings(
                        state = state,
                        onReconnect = model::retryConnection,
                        onAdd = {
                            model.clearError()
                            addConnection = true
                        },
                        onSwitch = model::switchConnection,
                        onForget = { forget = true },
                        onBack = { settings = false },
                        notice = { SyncNotice(state, model) },
                    )
                } else {
                    ModalNavigationDrawer(
                        drawerState = drawer,
                        scrimColor = Color.Black.copy(alpha = .26f),
                        drawerContent = {
                            ModalDrawerSheet(
                                drawerShape = RoundedCornerShape(topEnd = 30.dp, bottomEnd = 30.dp),
                                drawerContainerColor = MaterialTheme.colorScheme.surface,
                                windowInsets = WindowInsets(0, 0, 0, 0),
                                modifier = Modifier.widthIn(max = 400.dp).fillMaxWidth(.89f),
                            ) {
                                SessionDesk(
                                    state = state,
                                    onRefresh = model::refreshDirectory,
                                    onOpen = { id ->
                                        if (selected != id) model.openSession(id)
                                        closeDrawer()
                                    },
                                    onCreate = { id -> newChat(id); closeDrawer() },
                                    onSettings = {
                                        scope.launch {
                                            drawer.close()
                                            settings = true
                                        }
                                    },
                                    onClose = ::closeDrawer,
                                    searchRequested = searchRequested,
                                    onSearchHandled = { searchRequested = false },
                                    notice = { SyncNotice(state, model) },
                                )
                            }
                        },
                    ) {
                        if (selected != null) {
                            screenState.SaveableStateProvider(selected) {
                                SessionConversation(
                                    state, model, onMenu = { openDrawer(false) }, onNew = { newChat() },
                                    notice = { SyncNotice(state, model) },
                                )
                            }
                        } else {
                            RemoteHome(
                                state, model, preferredWorkspace,
                                onWorkspace = { preferredWorkspace = it },
                                draft = draft, onDraft = { draft = it },
                                onMenu = { openDrawer(false) }, onSearch = { openDrawer(true) },
                                onSettings = { focus.clearFocus(); settings = true },
                            )
                        }
                    }
                }
            }
        }
    }
    if (forget && state.login == Login.Paired) {
        AlertDialog(
            onDismissRequest = { forget = false },
            icon = { Icon(Icons.Outlined.LinkOff, null, tint = MaterialTheme.colorScheme.error) },
            title = { Text("忘记「${state.activeConnectionName ?: "当前连接"}」？") },
            text = { Text("此连接的主机、手机和控制电脑授权都会失效。其他已保存的连接可以继续使用。") },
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
