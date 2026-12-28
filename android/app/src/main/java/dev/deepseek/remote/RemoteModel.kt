package dev.deepseek.remote

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.WebSocket
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.time.Instant
import java.util.UUID
import java.util.LinkedHashMap

internal data class Workspace(val id: String, val name: String)
internal data class Session(
    val id: String,
    val title: String,
    val workspaceId: String,
    val status: String,
    val updatedAt: Instant?,
    val messages: List<Message>,
    val hasMore: Boolean,
    val cursor: Long?,
    val isDetailsLoaded: Boolean,
    val pendingQuestions: List<QuestionRequest> = emptyList(),
    val waitingReason: String? = null,
    val pendingApprovals: List<ApprovalRequest> = emptyList(),
    val approvalsListed: Boolean = false,
)
internal data class Message(val id: String, val role: String, val text: String, val queued: Boolean)
internal data class QuestionRequest(val callId: String, val questions: List<SessionQuestion>)
internal data class SessionQuestion(
    val id: String,
    val title: String,
    val heading: String?,
    val detail: String?,
    val multiple: Boolean,
    val options: List<QuestionOption>,
)
internal data class QuestionOption(val label: String, val description: String?)
internal data class QuestionAnswer(val id: String, val selected: List<String>, val custom: String?)
internal data class ApprovalRequest(
    val id: String,
    val kind: String,
    val title: String,
    val detail: String?,
    val choices: List<ApprovalChoice>,
)
internal data class ApprovalChoice(val id: String, val label: String)
internal data class ConnectionOption(val id: String, val name: String, val relayAddress: String)
internal enum class Link { Connecting, Connected, Online, Offline, Unreachable, CertificateError }
internal enum class Login { Loading, Needed, Paired }

internal data class RemoteState(
    val login: Login = Login.Loading,
    val link: Link = Link.Connecting,
    val lastSeen: Instant? = null,
    val relayAddress: String? = null,
    val connections: List<ConnectionOption> = emptyList(),
    val activeConnectionId: String? = null,
    val busy: Boolean = false,
    val error: String? = null,
    val workspaces: List<Workspace> = emptyList(),
    val sessions: List<Session> = emptyList(),
    val listLoaded: Boolean = false,
    val selectedId: String? = null,
    val selected: Session? = null,
    val needsReview: Boolean = false,
    val loadingEarlier: Boolean = false,
    val historyError: String? = null,
    val answeringCallId: String? = null,
    val questionError: String? = null,
    val writePausedReason: String? = null,
    val approvalsAvailable: Boolean = false,
    val approvalsUnavailableReason: String? = null,
    val approvingId: String? = null,
    val submittedApprovalIds: Set<String> = emptySet(),
    val approvalNotice: String? = null,
) {
    val activeConnectionName get() = connections.firstOrNull { it.id == activeConnectionId }?.name
    val online get() = link == Link.Online
    val mutationBusy get() = busy || answeringCallId != null || approvingId != null
    val canWrite get() = online && writePausedReason == null
}

internal class RemoteModel(context: Application) : AndroidViewModel(context) {
    private val scope = viewModelScope
    private val store = CredentialStore(context)
    private val transport = RemoteTransport()
    private val mutableState = MutableStateFlow(RemoteState())
    val state = mutableState.asStateFlow()

    private var foreground = false
    private var connections = SavedConnections()
    private val credentials get() = connections.active?.credentials
    private val connectionsMutex = Mutex()
    private var changingConnections = false
    private var connectionEpoch = 0L
    private var socket: WebSocket? = null
    private var generation = 0L
    private var reconnectJob: Job? = null
    private var presenceJob: Job? = null
    private var refreshJob: Job? = null
    private var refreshRequested = false
    private var directoryRequested = false
    private var capabilityProbeUnsupported = false
    private var retry = 0
    private var sessionPageJob: Job? = null
    private val resolvedQuestions = mutableMapOf<String, Set<String>>()
    private data class ApprovalKey(val sessionId: String, val approvalId: String)
    private enum class ApprovalReceipt { Checking, Accepted, Resolved }
    private data class RecordedApproval(val receipt: ApprovalReceipt, val revision: Long)
    private val approvalReceipts = mutableMapOf<ApprovalKey, RecordedApproval>()
    private var approvalRevision = 0L
    private val lastLoaded = object : LinkedHashMap<String, Session>(12, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Session>?): Boolean = size > 12
    }
    private val pending = mutableMapOf<String, CompletableDeferred<JSONObject>>()

    init {
        scope.launch {
            try {
                applyConnections(withContext(Dispatchers.IO) { store.load() })
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                mutableState.update { it.copy(login = Login.Needed, error = "本机登录信息无法读取，请重新登录。") }
            }
        }
    }

    fun setForeground(active: Boolean) {
        if (foreground == active) return
        foreground = active
        if (active) {
            connect()
        } else {
            disconnect()
            mutableState.update { it.copy(link = Link.Connecting) }
        }
    }

    fun login(address: String, rawId: String, password: String, name: String, onSuccess: () -> Unit) {
        if (state.value.mutationBusy) return
        val origin = relayOrigin(address) ?: return showError("请填写完整的 HTTPS 地址，地址中无需路径。")
        val id = normalizeMatchId(rawId) ?: return showError("连接 ID 需为 3 到 64 位英文字母、数字或 . _ -，以字母或数字开头。")
        if (!validMatchPassword(password)) return showError("连接密码需为 12 到 128 个字符，并与电脑上输入的完全一致。")
        setChangingConnections(true)
        scope.launch {
            try {
                connectionsMutex.withLock {
                    val paired = withContext(Dispatchers.IO) { transport.login(origin, id, password) }
                    persistConnections(connections.add(SavedConnection(name.trim().take(80).ifBlank { id }, paired)))
                }
                onSuccess()
            } catch (error: LoginException) {
                showError(error.message ?: "登录失败。")
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                showError("无法保存本机登录信息，请重试。")
            } finally {
                setChangingConnections(false)
            }
        }
    }

    fun switchConnection(id: String) {
        if (state.value.mutationBusy || id == connections.activeId || connections.entries.none { it.id == id }) return
        setChangingConnections(true)
        scope.launch {
            try {
                connectionsMutex.withLock {
                    if (connections.entries.any { it.id == id }) persistConnections(connections.copy(activeId = id))
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                showError("无法切换连接，请重试。")
            } finally {
                setChangingConnections(false)
            }
        }
    }

    fun forget() {
        val connection = connections.active ?: return
        if (state.value.mutationBusy) return
        setChangingConnections(true)
        scope.launch {
            try {
                connectionsMutex.withLock {
                    if (connections.active != connection) return@withLock
                    if (!withContext(Dispatchers.IO) { transport.revoke(connection.credentials) }) {
                        showError("未能通知中继忘记设备。请联网后重试。")
                        return@withLock
                    }
                    removeConnection(connection)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                showError("无法清除本机登录信息。")
            } finally {
                setChangingConnections(false)
            }
        }
    }

    private fun setChangingConnections(changing: Boolean) {
        changingConnections = changing
        mutableState.update { it.copy(busy = changing, error = if (changing) null else it.error) }
    }

    private suspend fun persistConnections(updated: SavedConnections, message: String? = null) {
        withContext(Dispatchers.IO) { store.save(updated) }
        applyConnections(updated, message)
    }

    private suspend fun removeConnection(connection: SavedConnection, message: String? = null) {
        if (connections.entries.none { it == connection }) return
        val updated = connections.remove(connection.id)
        try {
            persistConnections(updated, message)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            applyConnections(updated, "连接已解除，但未能更新本机连接列表。")
        }
    }

    private fun applyConnections(updated: SavedConnections, message: String? = null) {
        val activeChanged = state.value.login == Login.Loading || connections.active != updated.active
        connections = updated
        val options = updated.entries.map { ConnectionOption(it.id, it.name, it.credentials.relay.toString().removeSuffix("/")) }
        if (!activeChanged) {
            mutableState.update { it.copy(connections = options, error = message ?: it.error) }
            return
        }
        ++connectionEpoch
        sessionPageJob?.cancel()
        sessionPageJob = null
        refreshJob?.cancel()
        refreshJob = null
        refreshRequested = false
        directoryRequested = false
        disconnect()
        lastLoaded.clear()
        resolvedQuestions.clear()
        approvalReceipts.clear()
        retry = 0
        mutableState.value = RemoteState(
            login = if (updated.active == null) Login.Needed else Login.Paired,
            relayAddress = options.firstOrNull { it.id == updated.activeId }?.relayAddress,
            connections = options,
            activeConnectionId = updated.activeId,
            busy = changingConnections,
            error = message,
        )
        connect()
    }

    fun openSession(id: String?) {
        sessionPageJob?.cancel()
        mutableState.update {
            it.copy(
                selectedId = id,
                selected = lastLoaded[id] ?: it.sessions.firstOrNull { session -> session.id == id },
                error = if (it.needsReview) it.error else null,
                loadingEarlier = false,
                historyError = null,
                questionError = null,
                submittedApprovalIds = submittedApprovalIds(id),
                approvalNotice = null,
            )
        }
        refresh()
    }

    fun loadEarlier() {
        val saved = state.value.selected ?: return
        val cursor = saved.cursor ?: return
        if (!state.value.online || !saved.hasMore || state.value.loadingEarlier) return
        val epoch = connectionEpoch
        mutableState.update { it.copy(loadingEarlier = true, historyError = null) }
        sessionPageJob = scope.launch {
            try {
                val older = getSession(saved.id, cursor)
                if (epoch != connectionEpoch) return@launch
                val latest = lastLoaded[saved.id] ?: saved
                val full = latest.copy(
                    messages = (older.messages.filterNot { it.queued } + latest.messages).distinctBy { it.id },
                    hasMore = older.hasMore && older.cursor != null && older.cursor < cursor,
                    cursor = older.cursor,
                )
                lastLoaded[saved.id] = full
                mutableState.update { if (it.selectedId == saved.id) it.copy(selected = full) else it }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                mutableState.update {
                    if (epoch != connectionEpoch || it.selectedId != saved.id) it
                    else it.copy(historyError = "未能加载历史消息，请重试。")
                }
            } finally {
                if (epoch == connectionEpoch && state.value.selectedId == saved.id) {
                    mutableState.update { it.copy(loadingEarlier = false) }
                }
            }
        }
    }

    // The history drawer also opens over a live conversation. Queue its list
    // refresh without discarding the selection or cancelling a detail request.
    fun refreshDirectory() {
        if (!state.value.online) return
        directoryRequested = true
        refresh()
    }

    fun refresh() {
        if (!state.value.online) return
        if (refreshJob?.isActive == true) {
            refreshRequested = true
            return
        }
        val epoch = connectionEpoch
        refreshJob = scope.launch {
            val selectedId = state.value.selectedId
            val directory = directoryRequested
            directoryRequested = false
            try {
                refreshWriteCapability()
                if (epoch != connectionEpoch) return@launch
                if (selectedId != null && !directory) {
                    val approvalRevisionAtRead = approvalRevision
                    val session = getSession(selectedId)
                    if (epoch != connectionEpoch) return@launch
                    val resolved = resolvedQuestions[session.id].orEmpty().intersect(session.pendingQuestions.map { it.callId }.toSet())
                    if (resolved.isEmpty()) resolvedQuestions.remove(session.id) else resolvedQuestions[session.id] = resolved
                    val live = session.copy(pendingQuestions = session.pendingQuestions.filterNot { it.callId in resolved })
                    val merged = mergeLiveHistory(live, lastLoaded[session.id])
                    lastLoaded[session.id] = merged
                    val approvalNotice = reconcileApprovals(session, approvalRevisionAtRead)
                    mutableState.update {
                        if (it.selectedId == session.id) it.copy(
                            selected = merged,
                            submittedApprovalIds = submittedApprovalIds(session.id),
                            approvalNotice = approvalNotice ?: it.approvalNotice,
                        ) else it
                    }
                } else {
                    val workspaces = arrayRows(request("workspaces.list")) {
                        Workspace(it.getString("id"), it.optString("name").ifBlank { "工作区" })
                    }
                    if (epoch != connectionEpoch) return@launch
                    val sessions = arrayRows(request("sessions.list"), ::sessionFrom)
                    if (epoch != connectionEpoch) return@launch
                    mutableState.update {
                        it.copy(workspaces = workspaces, sessions = sessions, listLoaded = true)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (epoch == connectionEpoch && state.value.online && !state.value.needsReview && state.value.error == null) {
                    showError(error.localizedMessage ?: "会话同步失败。")
                }
            } finally {
                if (epoch == connectionEpoch) {
                    refreshJob = null
                    if (refreshRequested) {
                        refreshRequested = false
                        refresh()
                    }
                }
            }
        }
    }

    private suspend fun refreshWriteCapability() {
        if (capabilityProbeUnsupported) return
        try {
            val info = request("system.capabilities") as? JSONObject
            val approvals = info?.optJSONObject("approvals")
            mutableState.update {
                it.copy(
                    approvalsAvailable = approvals?.optBoolean("available") == true,
                    approvalsUnavailableReason = (approvals?.opt("reason") as? String)?.take(200),
                )
            }
            val sessions = info?.optJSONObject("sessions") ?: return
            if (!sessions.has("write")) return
            val reason = if (sessions.optBoolean("write")) null else sessions.optString("reason")
                .take(200).takeIf { it.isNotBlank() } ?: "电脑端会话接口暂不可用，远程写入已暂停。"
            mutableState.update { it.copy(writePausedReason = reason) }
        } catch (error: OperationRejected) {
            if (error.code == "unknown_operation") {
                capabilityProbeUnsupported = true
                mutableState.update {
                    it.copy(writePausedReason = null, approvalsAvailable = false, approvalsUnavailableReason = null)
                }
            }
        } catch (error: IOException) {
            // A failed probe is retried on the next refresh without losing the last known status.
        }
    }

    fun clearError() {
        mutableState.update { it.copy(error = null) }
    }

    fun retryConnection() {
        if (credentials == null || state.value.link !in listOf(Link.Unreachable, Link.CertificateError)) return
        disconnect()
        retry = 0
        mutableState.update { it.copy(link = Link.Connecting, error = null) }
        connect()
    }

    fun confirmReviewed() {
        mutableState.update { it.copy(needsReview = false, error = null) }
    }

    fun clearQuestionError() {
        mutableState.update { it.copy(questionError = null) }
    }

    fun clearApprovalNotice() {
        mutableState.update { it.copy(approvalNotice = null) }
    }

    fun resolveApproval(connectionId: String, sessionId: String, approval: ApprovalRequest, decision: String) {
        val snapshot = state.value
        val key = ApprovalKey(sessionId, approval.id)
        if (snapshot.activeConnectionId != connectionId || snapshot.selectedId != sessionId ||
            !snapshot.approvalsAvailable || !snapshot.canWrite || snapshot.mutationBusy ||
            key in approvalReceipts || snapshot.selected?.pendingApprovals?.contains(approval) != true ||
            approval.choices.none { it.id == decision }) return
        val epoch = connectionEpoch
        val args = JSONObject().put("sessionId", sessionId).put("approvalId", approval.id).put("decision", decision)
        mutableState.update { it.copy(approvingId = approval.id, approvalNotice = null) }
        scope.launch {
            try {
                val result = request("sessions.resolveApproval", args, mutation = true) as? JSONObject
                    ?: throw UnknownMutation()
                if (result.optString("id") != approval.id) throw UnknownMutation()
                val receipt = when (result.optString("status")) {
                    "resolved" -> ApprovalReceipt.Resolved
                    "pending" -> ApprovalReceipt.Accepted
                    else -> throw UnknownMutation()
                }
                if (epoch == connectionEpoch) recordApproval(key, receipt, "正在同步电脑上的审批状态。")
            } catch (_: UnknownMutation) {
                if (epoch == connectionEpoch) {
                    recordApproval(key, ApprovalReceipt.Checking, "电脑尚未确认收到决定，正在核对是否仍待审批。")
                }
            } catch (error: OperationRejected) {
                if (epoch == connectionEpoch && state.value.selectedId == sessionId) {
                    if (error.code == "approval_not_pending") {
                        recordApproval(key, ApprovalReceipt.Resolved, "审批已结束，正在同步电脑上的状态。")
                    } else {
                        mutableState.update { it.copy(approvalNotice = error.message) }
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                if (epoch == connectionEpoch && state.value.selectedId == sessionId) {
                    mutableState.update { it.copy(approvalNotice = "未能提交决定，请同步审批状态后重试。") }
                }
            } finally {
                if (epoch == connectionEpoch) {
                    mutableState.update { it.copy(approvingId = null) }
                    refresh()
                }
            }
        }
    }

    private fun recordApproval(key: ApprovalKey, receipt: ApprovalReceipt, message: String) {
        approvalReceipts[key] = RecordedApproval(receipt, ++approvalRevision)
        mutableState.update {
            if (it.selectedId == key.sessionId) {
                it.copy(submittedApprovalIds = submittedApprovalIds(key.sessionId), approvalNotice = message)
            } else it
        }
    }

    private fun submittedApprovalIds(sessionId: String?): Set<String> = approvalReceipts.keys
        .filter { it.sessionId == sessionId }.mapTo(mutableSetOf()) { it.approvalId }

    private fun reconcileApprovals(session: Session, revision: Long): String? {
        if (!state.value.approvalsAvailable || !session.approvalsListed) return null
        val pendingIds = session.pendingApprovals.mapTo(mutableSetOf()) { it.id }
        var notice: String? = null
        val receipts = approvalReceipts.entries.iterator()
        while (receipts.hasNext()) {
            val (key, record) = receipts.next()
            if (key.sessionId != session.id || record.revision > revision) continue
            if (key.approvalId !in pendingIds) {
                receipts.remove()
                notice = "该事项已不再等待审批。"
            } else if (record.receipt == ApprovalReceipt.Checking) {
                receipts.remove()
                notice = "该事项仍在等待审批。请核对后再决定是否重新提交。"
            }
        }
        return notice
    }

    fun answerQuestion(call: QuestionRequest, answers: List<QuestionAnswer>) {
        val snapshot = state.value
        val session = snapshot.selected ?: return
        if (!snapshot.canWrite || snapshot.mutationBusy || snapshot.needsReview ||
            session.status in setOf("waiting_for_approval", "waiting_for_desktop") ||
            session.pendingQuestions.none { it == call } ||
            answers.map { it.id } != call.questions.map { it.id }) return
        val encodedAnswers = JSONArray().apply {
            for (answer in answers) {
                put(JSONObject().put("id", answer.id).put("selected", JSONArray(answer.selected)).apply {
                    if (answer.custom != null) put("custom", answer.custom)
                })
            }
        }
        val args = JSONObject().put("sessionId", session.id).put("callId", call.callId).put("answers", encodedAnswers)
        if (args.toString().toByteArray(Charsets.UTF_8).size > 24 * 1024) {
            mutableState.update { it.copy(questionError = "回答内容过长，请缩短自定义文字后再提交。") }
            return
        }
        val epoch = connectionEpoch
        mutableState.update { it.copy(answeringCallId = call.callId, questionError = null) }
        scope.launch {
            try {
                val received = request("sessions.answer", args, mutation = true) as? JSONObject
                if (received?.optString("id") != session.id || received?.optString("callId") != call.callId) {
                    throw UnknownMutation()
                }
                if (epoch == connectionEpoch) resolveQuestion(session.id, call.callId)
            } catch (_: UnknownMutation) {
                if (epoch == connectionEpoch && state.value.selectedId == session.id) {
                    mutableState.update {
                        it.copy(
                            needsReview = true,
                            error = "电脑尚未确认收到回答。同步会话并核对状态后，再决定是否重发。",
                        )
                    }
                }
            } catch (error: OperationRejected) {
                if (epoch == connectionEpoch) {
                    if (error.code == "question_closed" || error.code == "question_already_answered") {
                        resolveQuestion(session.id, call.callId)
                    } else if (state.value.selectedId == session.id) {
                        mutableState.update { it.copy(questionError = error.message) }
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                if (epoch == connectionEpoch && state.value.selectedId == session.id) {
                    mutableState.update { it.copy(questionError = "未能提交回答，请检查连接后重试。") }
                }
            } finally {
                if (epoch == connectionEpoch) {
                    mutableState.update { it.copy(answeringCallId = null) }
                    refresh()
                }
            }
        }
    }

    private fun resolveQuestion(sessionId: String, callId: String) {
        resolvedQuestions[sessionId] = resolvedQuestions[sessionId].orEmpty() + callId
        val snapshot = lastLoaded[sessionId] ?: return
        val updated = snapshot.copy(pendingQuestions = snapshot.pendingQuestions.filterNot { it.callId == callId })
        lastLoaded[sessionId] = updated
        mutableState.update { if (it.selectedId == sessionId) it.copy(selected = updated) else it }
    }

    fun send(workspaceId: String?, prompt: String, onSuccess: () -> Unit) {
        val text = prompt.trim()
        val snapshot = state.value
        if (!snapshot.canWrite || snapshot.mutationBusy || snapshot.needsReview || text.isEmpty() || text.length > 16_000) return
        val sessionId = snapshot.selectedId
        if (workspaceId == null && (sessionId == null || snapshot.selected?.id != sessionId)) return
        val op = if (workspaceId != null) "sessions.create" else "sessions.reply"
        val args = JSONObject().put("prompt", text)
        if (workspaceId != null) args.put("workspaceId", workspaceId) else args.put("sessionId", sessionId)
        val epoch = connectionEpoch
        mutableState.update { it.copy(busy = true, error = null) }
        scope.launch {
            try {
                val result = request(op, args, mutation = true) as? JSONObject
                val id = result?.optString("id")?.takeIf { it.isNotBlank() } ?: throw UnknownMutation()
                if (epoch != connectionEpoch) return@launch
                if (workspaceId != null) openSession(id)
                onSuccess()
                refresh()
            } catch (_: UnknownMutation) {
                if (epoch == connectionEpoch) {
                    mutableState.update {
                        it.copy(
                            needsReview = true,
                            error = "发送后未收到电脑确认。请重新同步并检查消息或新会话，再决定是否重发。",
                        )
                    }
                    refresh()
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (epoch == connectionEpoch) showError(error.localizedMessage ?: "发送失败。")
            } finally {
                if (epoch == connectionEpoch) mutableState.update { it.copy(busy = false) }
            }
        }
    }

    private fun connect() {
        val current = credentials ?: return
        if (!foreground || socket != null || state.value.link == Link.CertificateError) return
        mutableState.update { it.copy(link = Link.Connecting) }
        val connection = ++generation
        socket = transport.connect(current, object : RemoteTransport.Listener {
            override fun onOpen() = postIfCurrent(connection) {
                mutableState.update { it.copy(link = Link.Connected) }
                presenceJob = scope.launch {
                    delay(8_000)
                    if (state.value.link == Link.Connected) lostConnection(false, false)
                }
            }

            override fun onMessage(text: String) = postIfCurrent(connection) {
                receive(current, text)
            }

            override fun onDisconnect(revoked: Boolean, securityError: Boolean) = postIfCurrent(connection) {
                lostConnection(revoked, securityError)
            }
        })
    }

    private fun postIfCurrent(connection: Long, action: () -> Unit) {
        scope.launch {
            if (connection == generation && socket != null) action()
        }
    }

    private fun receive(current: RemoteCredentials, text: String) {
        val frame = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (frame.optString("type")) {
            "presence" -> {
                presenceJob?.cancel()
                retry = 0
                val online = frame.optBoolean("online", false)
                val wasOnline = state.value.online
                mutableState.update {
                    it.copy(
                        link = if (online) Link.Online else Link.Offline,
                        lastSeen = parseInstant(frame.optString("lastSeen")) ?: it.lastSeen,
                    )
                }
                if (online && !wasOnline) refresh()
            }
            "response" -> {
                val id = frame.optString("id")
                val waiter = pending[id] ?: return
                try {
                    waiter.complete(RemoteCrypto.open(current.key, "response:$id", frame.getString("box")))
                } catch (_: Exception) {
                    waiter.completeExceptionally(IOException("无法校验桌面消息。请核对两端的连接 ID 和密码。"))
                }
            }
            "error" -> {
                val id = frame.optString("id")
                val reason = frame.optString("error")
                pending[id]?.completeExceptionally(
                    if (reason in setOf("desktop_offline", "offline")) DesktopOffline()
                    else IOException("中继未能完成请求。"),
                )
            }
            "event" -> {
                if (runCatching { RemoteCrypto.open(current.key, "event", frame.getString("box")) }.isSuccess) {
                    refresh()
                }
            }
        }
    }

    private fun lostConnection(revoked: Boolean, securityError: Boolean) {
        val connection = connections.active ?: return
        disconnect()
        if (revoked) {
            mutableState.update { it.copy(link = Link.Connecting) }
            scope.launch {
                connectionsMutex.withLock {
                    val message = if (connections.active == connection) "「${connection.name}」已解除连接。" else null
                    removeConnection(connection, message)
                }
            }
            return
        }
        mutableState.update {
            it.copy(link = if (securityError) Link.CertificateError else Link.Unreachable)
        }
        if (!securityError && foreground) {
            reconnectJob = scope.launch {
                delay(1_500L * (1 shl retry.coerceAtMost(3)))
                retry++
                connect()
            }
        }
    }

    private fun disconnect() {
        ++generation
        reconnectJob?.cancel()
        reconnectJob = null
        presenceJob?.cancel()
        presenceJob = null
        refreshRequested = false
        capabilityProbeUnsupported = false
        socket?.cancel()
        socket = null
        pending.values.forEach { it.completeExceptionally(IOException("中继连接已断开。")) }
        pending.clear()
    }

    override fun onCleared() {
        disconnect()
    }

    private suspend fun getSession(id: String, beforeSeq: Long? = null): Session {
        val args = JSONObject().put("sessionId", id)
        if (beforeSeq != null) args.put("beforeSeq", beforeSeq)
        return sessionFrom(request("sessions.get", args) as JSONObject)
    }

    private suspend fun request(op: String, args: JSONObject = JSONObject(), mutation: Boolean = false): Any {
        if (!state.value.online) throw DesktopOffline()
        val current = credentials ?: throw DesktopOffline()
        val connection = socket ?: throw DesktopOffline()
        val epoch = connectionEpoch
        val id = UUID.randomUUID().toString()
        val payload = JSONObject().put("op", op).put("args", args)
        val frame = JSONObject().put("type", "request").put("id", id)
            .put("box", RemoteCrypto.seal(current.key, "request:$id", payload))
        val reply = CompletableDeferred<JSONObject>()
        pending[id] = reply
        val response = try {
            if (!connection.send(frame.toString())) throw DesktopOffline()
            try {
                withTimeout(if (mutation) 25_000L else 15_000L) { reply.await() }
            } catch (error: TimeoutCancellationException) {
                if (mutation) throw UnknownMutation()
                throw IOException("等待电脑回应超时。")
            } catch (error: DesktopOffline) {
                throw error
            } catch (error: IOException) {
                if (mutation) throw UnknownMutation()
                throw error
            }
        } finally {
            pending.remove(id)
        }
        if (epoch != connectionEpoch) throw CancellationException("The selected connection changed.")
        if (!response.optBoolean("ok", false)) {
            val code = response.optString("code")
            val message = response.optString("error").take(200).ifBlank { "电脑未能完成操作。" }
            if (code == "desktop_write_paused") {
                mutableState.update { it.copy(writePausedReason = message) }
                throw OperationRejected(code, message)
            }
            // DSH creates the session before queuing its first message. An unsuccessful
            // combined response can still leave a new session on the desktop.
            val possiblyApplied = op == "sessions.create" || code == "unknown_mutation" ||
                message.startsWith("无法完成请求")
            if (mutation && possiblyApplied) throw UnknownMutation()
            throw OperationRejected(code, message)
        }
        return response.opt("data") ?: if (mutation) throw UnknownMutation() else throw IOException("桌面响应缺少会话数据。")
    }

    private fun showError(message: String) {
        mutableState.update { it.copy(error = message) }
    }

    private fun mergeLiveHistory(live: Session, previous: Session?): Session {
        if (previous == null) return live
        val firstLive = live.messages.firstOrNull { !it.queued }
        val retained = previous.messages.takeWhile { it.id != firstLive?.id }.filterNot { it.queued }
        if (retained.isEmpty()) return live
        if (firstLive == null) {
            return live.copy(messages = retained + live.messages, hasMore = previous.hasMore, cursor = previous.cursor)
        }
        if (previous.messages.none { it.id == firstLive.id }) return live
        return live.copy(
            messages = (retained + live.messages).distinctBy { it.id },
            hasMore = previous.hasMore,
            cursor = previous.cursor,
        )
    }

    private fun sessionFrom(value: JSONObject): Session {
        val approvals = decodePendingApprovals(value)
        return Session(
            id = value.getString("id"),
            title = value.optString("title").ifBlank { "未命名会话" },
            workspaceId = value.optString("workspaceId"),
            status = value.optString("status"),
            updatedAt = parseInstant(value.optString("updatedAt"))
                ?: value.optLong("updatedAt", -1).takeIf { it >= 0 }?.let(Instant::ofEpochMilli),
            messages = arrayRows(value.optJSONArray("messages") ?: JSONArray()) {
                Message(it.getString("id"), it.optString("role"), it.optString("text"), it.optBoolean("queued"))
            },
            hasMore = value.optBoolean("hasMore"),
            cursor = value.optLong("beforeSeq", -1).takeIf { it > 0 },
            isDetailsLoaded = value.has("messages"),
            pendingQuestions = decodePendingQuestions(value),
            waitingReason = (value.opt("waitingReason") as? String)?.take(200)?.takeIf { it.isNotBlank() },
            pendingApprovals = approvals,
            approvalsListed = value.optJSONArray("pendingApprovals")?.length() == approvals.size,
        )
    }

    private fun <T> arrayRows(value: Any, row: (JSONObject) -> T): List<T> {
        val array = value as JSONArray
        return List(array.length()) { row(array.getJSONObject(it)) }
    }

    private fun parseInstant(value: String): Instant? = runCatching { Instant.parse(value) }.getOrNull()
}

private class DesktopOffline : IOException("当前连接的电脑暂不可用。")
private class UnknownMutation : IOException()
private class OperationRejected(val code: String, message: String) : IOException(message)

internal fun decodePendingQuestions(value: JSONObject): List<QuestionRequest> {
    fun JSONArray?.objects() = if (this == null) emptyList()
    else (0 until length()).mapNotNull(::optJSONObject)

    fun JSONObject.content(key: String) = (opt(key) as? String)?.takeIf { it.isNotBlank() }

    return value.optJSONArray("pendingQuestions").objects().mapNotNull { request ->
        val id = request.content("callId") ?: return@mapNotNull null
        if (request.content("state") !in setOf("open", "continued")) return@mapNotNull null
        val entries = request.optJSONArray("questions").objects()
        val questions = entries.mapNotNull questions@{ question ->
            val questionId = question.content("id") ?: return@questions null
            val title = question.content("question") ?: return@questions null
            SessionQuestion(
                id = questionId,
                title = title,
                heading = question.content("header"),
                detail = question.content("detail"),
                multiple = question.optBoolean("multiSelect"),
                options = question.optJSONArray("options").objects().mapNotNull options@{ option ->
                    val label = option.content("label") ?: return@options null
                    QuestionOption(label = label, description = option.content("description"))
                }.distinctBy { it.label },
            )
        }
        if (questions.isEmpty() || questions.size != entries.size || questions.distinctBy { it.id }.size != questions.size) null
        else QuestionRequest(id, questions)
    }.distinctBy { it.callId }
}

internal fun decodePendingApprovals(value: JSONObject): List<ApprovalRequest> {
    fun JSONObject.field(name: String, max: Int) = (opt(name) as? String)?.takeIf { it.isNotBlank() && it.length <= max }

    val rows = value.optJSONArray("pendingApprovals") ?: return emptyList()
    val approvals = (0 until rows.length().coerceAtMost(64)).mapNotNull { index ->
        val row = rows.optJSONObject(index) ?: return@mapNotNull null
        val id = row.field("id", 256) ?: return@mapNotNull null
        val kind = row.field("kind", 64) ?: return@mapNotNull null
        val title = row.field("title", 4_000) ?: return@mapNotNull null
        val detail = row.field("detail", 64_000)
        if (row.has("detail") && !row.isNull("detail") && detail == null) return@mapNotNull null
        val choices = row.optJSONArray("choices") ?: return@mapNotNull null
        if (choices.length() !in 1..24) return@mapNotNull null
        val decoded = (0 until choices.length()).mapNotNull choice@{ position ->
            val choice = choices.optJSONObject(position) ?: return@choice null
            val choiceId = choice.field("id", 256) ?: return@choice null
            val label = choice.field("label", 1_000) ?: return@choice null
            ApprovalChoice(choiceId, label)
        }
        if (decoded.size != choices.length() || decoded.distinctBy { it.id }.size != decoded.size ||
            decoded.distinctBy { it.label }.size != decoded.size) return@mapNotNull null
        ApprovalRequest(id, kind, title, detail, decoded)
    }
    return approvals.groupBy { it.id }.values.mapNotNull { it.singleOrNull() }
}
