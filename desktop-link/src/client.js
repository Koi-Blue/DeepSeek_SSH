// DSH 0.2.2's client loader consumes this factory directly from the bundle.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-remote-relay',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const slot = 'plugins.bundle.config';
    const endpoint = '/api/dsh-remote-relay/';
    const states = {
      not_configured: ['等待部署', '要共享本机会话，请先配置 desktop.json，再点击「重新检查」。仅连接其他电脑时无需部署。', 'warning'],
      invalid_config: ['配置无效', '检查本机的中继地址和部署授权。', 'warning'],
      local_storage_failed: ['本机授权不可用', '请检查当前用户的文件权限。Linux 需启用 secret-tool 和用户密钥环，或配置 DSH_REMOTE_KEY_FILE。', 'warning'],
      sign_in: ['未连接', '先在本机设置连接 ID 和密码。手机或其他电脑使用相同的中继地址、ID 和密码登录。在此允许手机登录，或核对校验码并批准电脑连接。', 'neutral'],
      connecting: ['连接中', '正在连接中继，设备授权已保存在本机。', 'neutral'],
      online: ['本机在线', '已授权的手机和电脑可以查看并续接这台电脑上的 DSH 会话。', 'success'],
      offline: ['中继离线', '连接恢复后会自动重连。', 'warning'],
      dsh_unavailable: ['会话暂不可用', '已连接中继。DSH 会话接口就绪后，其他设备可恢复访问。', 'warning'],
      rejected: ['授权已撤销', '如需重新连接，请先在这里登录，再在其他设备上登录。', 'warning'],
    };
    const pcStates = {
      ...states,
      sign_in: ['未连接', '先在远端电脑打开「共享本机」并登录，再在此填写相同的中继地址、连接 ID 和密码。请保持两台电脑在线，以便核对校验码。', 'neutral'],
      invalid_config: ['配置无效', '请检查本机配置文件路径和中继证书设置。', 'warning'],
      pending: ['等待主机批准', '请在远端电脑打开「共享本机」，核对两边显示的校验码。批准后会自动连接。', 'pending'],
      saving: ['主机已批准', '正在加密保存授权，完成后会自动连接。', 'pending'],
      unsupported_platform: ['当前平台不可用', '控制电脑需要在 Windows 或 Linux 上安全保存授权。', 'warning'],
      approval_expired: ['申请已失效', '主机已拒绝连接或申请已过期。请重新登录并核对新的校验码。', 'warning'],
      approval_failed: ['配对失败', '请检查两台电脑与中继的连接，确认插件和中继已更新后重新登录。', 'warning'],
      online: ['远端在线', '会话和任务在远端电脑上运行。', 'success'],
      waiting: ['远端离线', '中继已连接。请保持远端电脑联网，并运行 DSH 和接力插件。', 'warning'],
      rejected: ['授权失效', '授权已撤销、已被另一台电脑替换或来自旧版本。请重新登录并在主机上批准连接。', 'warning'],
    };
    const errors = {
      invalid_id: 'ID 需要 3–64 位英文字符，以字母或数字开头，可包含点、横线和下划线。',
      invalid_password: '密码需要 12–128 个字符，且两端输入必须一致。',
      invalid_credentials: '登录失败。请核对连接密码和本机部署授权。',
      desktop_already_linked: '此 ID 已被使用，或这台电脑存在连接。请核对 ID，或先忘记原设备。',
      rate_limited: '登录尝试过多，请稍后再试。',
      forget_unavailable: '暂时无法通知中继，原授权仍有效。网络恢复后请重试。',
      local_storage_failed: states.local_storage_failed[1],
      invalid_config: pcStates.invalid_config[1],
      invalid_input: '请求格式无效或内容过长，请检查后重试。',
      invalid_relay_url: '请输入中继的 HTTPS 地址，不包含路径、参数或账号信息。',
      desktop_not_registered: '未找到该连接。请先在远端电脑上登录。',
      relay_upgrade_required: '此中继尚不支持新版设备授权，请联系管理员升级中继。',
      phone_allow_failed: '未确认手机登录设置，请检查中继连接并重新检查当前状态。',
      pc_pending: '已有电脑正在申请连接。请先在主机处理该申请，或等申请过期后重试。',
      approval_expired: '申请已过期或已处理。请让控制电脑重新登录并核对新的校验码。',
      approval_failed: '未确认配对结果。请检查中继连接并核对两台电脑的状态。',
      pc_revoke_failed: '未确认撤销结果，请检查中继连接和当前电脑授权后重试。',
      already_connected: '本机已有连接。请先断开原连接。',
      logout_unavailable: '暂时无法撤销本机授权，请在网络恢复后重试。',
      desktop_offline: '远端电脑离线，请稍后重试。',
      connection_changed: '连接已更换，请刷新后重试。',
      relay_unavailable: '中继不可用，请检查中继地址和网络连接。',
      unknown_mutation: '未确认操作结果。请先刷新并核对远端会话，避免重复提交。',
      request_timeout: '请求超时，请检查远端电脑的连接。',
      invalid_response: '未收到有效的远端响应。',
      invalid_relay_response: '中继响应无效，请检查中继地址和版本。',
    };

    const styles = `
      .dsh-relay-settings {
        --r-ink: #192442;
        --r-muted: #4e5c76;
        --r-surface: #fcfdff;
        --r-soft: #f0f3f9;
        --r-border: #dbe2ef;
        --r-primary: #4356aa;
        --r-focus: #485ec0;
        --r-success: #005f51;
        --r-success-bg: #dff8f0;
        --r-warn: #865018;
        --r-warn-bg: #fff1dc;
        --r-error: #a73242;
        --r-error-bg: #fff0f2;
        color: var(--r-ink);
        container-type: inline-size;
        background: var(--r-surface);
        border: 1px solid var(--r-border);
        border-radius: 18px;
        padding: clamp(16px, 4%, 28px);
        box-sizing: border-box;
        min-width: 0;
        text-align: start;
        display: grid;
        gap: 22px;
      }
      [data-ds-dark-theme="true"] .dsh-relay-settings,
      [data-ds-dark-theme=""] .dsh-relay-settings {
        --r-ink: #eef3ff;
        --r-muted: #becce4;
        --r-surface: #192442;
        --r-soft: #222e50;
        --r-border: #39476a;
        --r-primary: #b1beff;
        --r-focus: #c1cbff;
        --r-success: #74e2ca;
        --r-success-bg: #16433f;
        --r-warn: #ffd295;
        --r-warn-bg: #4f3a2c;
        --r-error: #ffc3cd;
        --r-error-bg: #512e41;
      }
      .dsh-relay-settings h3, .dsh-relay-settings h4, .dsh-relay-settings p,
      .dsh-relay-settings dl, .dsh-relay-settings dd { margin: 0; }
      .dsh-relay-settings h3 { font-size: 19px; font-weight: 670; letter-spacing: -.015em; }
      .dsh-relay-settings h4 { font-size: 16px; font-weight: 660; }
      .dsh-relay-settings p { line-height: 1.55; }
      .dsh-relay-note { color: var(--r-muted); font-size: 13px; }
      .dsh-relay-heading, .dsh-relay-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 10px 14px;
      }
      .dsh-relay-header { display: grid; gap: 7px; }
      .dsh-relay-status {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        border-radius: 999px;
        color: var(--r-muted);
        padding: 5px 11px;
        background: var(--r-soft);
        font-size: 12px;
        font-weight: 650;
        line-height: 1.35;
      }
      .dsh-relay-status::before {
        content: "";
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background-color: currentColor;
      }
      .dsh-relay-status[data-tone="success"] { background: var(--r-success-bg); color: var(--r-success); }
      .dsh-relay-status[data-tone="warning"] { background: var(--r-warn-bg); color: var(--r-warn); }
      .dsh-relay-status[data-tone="pending"]::before { background: transparent; border: 1.5px solid currentColor; }
      .dsh-relay-form { display: grid; gap: 14px; }
      .dsh-relay-fields, .dsh-relay-details { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 14px; }
      .dsh-relay-details {
        padding: 11px 13px;
        border-radius: 12px;
        border: 1px solid var(--r-border);
        background: var(--r-soft);
        align-items: start;
      }
      .dsh-relay-details > div { display: grid; gap: 4px; overflow-wrap: anywhere; }
      .dsh-relay-details dt { color: var(--r-muted); font-size: 12px; }
      .dsh-relay-details dd { color: var(--r-ink); font-size: 13px; font-weight: 560; }
      .dsh-relay-label { display: grid; gap: 6px; min-width: 0; align-content: start; }
      .dsh-relay-label > label { font-size: 13px; font-weight: 630; }
      .dsh-relay-input {
        min-width: 0;
        width: 100%;
        border: 1px solid var(--r-border);
        box-sizing: border-box;
        border-radius: 9px;
        background: var(--r-surface);
        color: var(--r-ink);
        font: inherit;
        font-size: 14px;
        padding: 9px 10px;
        min-height: 39px;
      }
      .dsh-relay-input::placeholder { color: var(--r-muted); opacity: .88; }
      .dsh-relay-password { position: relative; }
      .dsh-relay-password > input { padding-inline-end: 63px; }
      .dsh-relay-password > button {
        position: absolute; inset-inline-end: 4px; inset-block: 3px;
        padding: 0 8px; color: var(--r-primary); font-size: 12px;
        cursor: pointer; border: 0; background: transparent; border-radius: 6px;
      }
      .dsh-relay-actions { justify-content: flex-start; gap: 8px; }
      .dsh-relay-actions button {
        padding: 8px 12px;
        min-height: 36px;
        cursor: pointer;
        font: inherit;
        font-size: 13px;
        font-weight: 620;
        color: var(--r-ink);
        background: var(--r-surface);
        border: 1px solid var(--r-border);
        border-radius: 9px;
      }
      .dsh-relay-actions button[data-kind="primary"] { background: #4356aa; color: #fff; border-color: transparent; }
      .dsh-relay-actions button[data-kind="danger"] { color: var(--r-error); }
      .dsh-relay-actions button[data-kind="confirm"] { background: #a73242; color: #fff; border-color: transparent; }
      .dsh-relay-settings button:disabled { cursor: default; opacity: .65; }
      .dsh-relay-settings button:hover:not(:disabled) { filter: brightness(.93); }
      .dsh-relay-settings :is(input, button, select, textarea):focus-visible { outline: 2px solid var(--r-focus); outline-offset: 2px; }
      .dsh-relay-error { background: var(--r-error-bg); color: var(--r-error); padding: 9px 12px; border-radius: 9px; font-size: 13px; }
      .dsh-relay-limits {
        display: grid;
        gap: 8px;
        background: var(--r-warn-bg);
        color: var(--r-warn);
        padding: 11px 13px;
        border-radius: 9px;
        font-size: 13px;
        overflow-wrap: anywhere;
      }
      .dsh-relay-limits strong { font-weight: 650; }
      .dsh-relay-peer { display: grid; gap: 7px; }
      .dsh-relay-peer + .dsh-relay-peer { border-top: 1px solid var(--r-border); padding-top: 14px; }
      .dsh-relay-pairing {
        display: grid;
        gap: 12px;
        padding: 16px;
        border-radius: 12px;
        border: 1px solid var(--r-border);
        background: var(--r-soft);
        font-size: 14px;
      }
      .dsh-relay-pairing code {
        display: block;
        width: fit-content;
        max-width: 100%;
        font: 650 24px/1.4 ui-monospace, monospace;
        letter-spacing: .13em;
        color: var(--r-primary);
        user-select: all;
      }
      .dsh-relay-dialog {
        color: var(--r-ink);
        background: var(--r-surface);
        border: 1px solid var(--r-border);
        border-radius: 16px;
        padding: 22px;
        max-width: min(375px, calc(100vw - 32px));
        box-sizing: border-box;
        box-shadow: 0 12px 45px #08132b40;
      }
      .dsh-relay-dialog::backdrop { background: #0d152d80; }
      .dsh-relay-dialog > div { display: grid; gap: 12px; }
      .dsh-relay-dialog .dsh-relay-actions { justify-content: flex-end; }
      .dsh-relay-settings > *, .dsh-relay-form > * { min-width: 0; overflow-wrap: anywhere; }
      .dsh-relay-settings textarea { resize: vertical; line-height: 1.6; }
      .dsh-relay-scroll {
        display: grid;
        gap: 8px;
        max-height: min(52vh, 600px);
        overflow: auto;
        padding: 4px;
        overscroll-behavior: contain;
      }
      .dsh-relay-row, .dsh-relay-message, .dsh-relay-request {
        display: grid;
        gap: 6px;
        min-width: 0;
        border-radius: 12px;
        padding: 12px;
        background: var(--r-soft);
        color: var(--r-ink);
        text-align: start;
        font: inherit;
        font-size: 14px;
      }
      .dsh-relay-row { cursor: pointer; border: 1px solid transparent; }
      .dsh-relay-row:hover { border-color: var(--r-primary); }
      .dsh-relay-message { justify-self: start; max-width: 93%; box-sizing: border-box; }
      .dsh-relay-message[data-user=true] { justify-self: end; background: var(--r-success-bg); }
      .dsh-relay-request { border: 1px solid var(--r-border); gap: 12px; }
      .dsh-relay-request label, .dsh-relay-request button,
      .dsh-relay-message p, .dsh-relay-request p, .dsh-relay-request strong { white-space: pre-wrap; }
      .dsh-relay-request button { max-width: 100%; overflow-wrap: anywhere; }
      @container (max-width: 480px) {
        .dsh-relay-fields, .dsh-relay-details { grid-template-columns: minmax(0,1fr); }
      }
    `;

    function actionButton(label, props = {}) {
      return h('button', { type: 'button', ...props }, label);
    }

    function Settings({ view }) {
      const [remote, setRemote] = useState(false);
      if (view !== 'page') return null;
      return h(Connection, { key: String(remote), remote, setRemote });
    }

    function deviceLabel(name) {
      const label = typeof name === 'string' && name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
      return h('bdi', null, label || '未命名电脑');
    }

    function Pairing({ remote, approval, replacement, busy, unavailable, read }) {
      const [verified, setVerified] = useState(false);
      const deadline = Date.parse(approval?.expiresAt);
      const expired = !(deadline > Date.now());
      const code = approval?.code;
      const blocked = Boolean(busy) || unavailable || expired || !code || !approval?.requestId;
      function decide(decision) {
        if (blocked || (decision === 'approve' && !verified)) return;
        void read('pc-decision', { requestId: approval.requestId, decision });
      }
      return h('section', { className: 'dsh-relay-pairing', 'aria-label': '电脑配对' },
        !remote && h('h4', null, '电脑申请连接'),
        !remote && h('p', null, '申请设备 · ', deviceLabel(approval.deviceName)),
        expired || !code
          ? h('p', { role: 'status' }, '申请已失效，请在控制电脑重新登录。')
          : h('div', null,
            h('p', { className: 'dsh-relay-note' }, '校验码'),
            h('code', { dir: 'ltr' }, code),
            h('p', { className: 'dsh-relay-note' }, '有效至 ', new Date(deadline).toLocaleTimeString()),
          ),
        remote
          ? h('p', null, '如果校验码不同，或你没有发起这次连接，请取消申请。')
          : h('div', { className: 'dsh-relay-peer' },
            h('p', null, '请对照控制电脑的「连接其他电脑」页面核对校验码。若申请来自陌生设备或校验码不同，请拒绝连接。'),
            h('p', { className: 'dsh-relay-note' }, '批准后，该电脑可以查看和发送会话消息、回答提问及处理审批。',
              replacement && '原控制电脑的授权将失效，手机不受影响。'),
            h('label', null,
              h('input', {
                type: 'checkbox', checked: verified, disabled: blocked,
                onChange: event => setVerified(event.target.checked),
              }),
              ' 两台电脑的校验码一致',
            ),
          ),
        h('div', { className: 'dsh-relay-actions' },
          remote
            ? actionButton(busy === 'cancel' ? '正在取消…' : '取消申请', {
              disabled: Boolean(busy), onClick: () => void read('cancel'),
            })
            : actionButton('批准连接', {
              'data-kind': 'primary', disabled: blocked || !verified, onClick: () => decide('approve'),
            }),
          !remote && actionButton('拒绝连接', {
            'data-kind': 'danger', disabled: blocked, onClick: () => decide('reject'),
          }),
        ),
      );
    }

    function RevokePC({ pc, busy, read }) {
      const dialog = useRef();
      return h('div', null,
        actionButton('撤销电脑授权', {
          'data-kind': 'danger', disabled: Boolean(busy), onClick: () => dialog.current.showModal(),
        }),
        h('dialog', { className: 'dsh-relay-dialog', ref: dialog, 'aria-label': '撤销电脑授权' },
          h('div', null,
            h('h4', null, '撤销电脑授权？'),
            h('p', null, '控制电脑 · ', deviceLabel(pc.deviceName)),
            h('p', { className: 'dsh-relay-note' }, '这台电脑将失去访问权限，再次连接需重新批准。本机和手机可继续使用原有连接。'),
            h('div', { className: 'dsh-relay-actions' },
              actionButton('取消', { onClick: () => dialog.current.close() }),
              actionButton('确认撤销', {
                'data-kind': 'confirm', disabled: Boolean(busy), onClick() {
                  dialog.current.close();
                  void read('pc-revoke', { pcId: pc.pcId });
                },
              }),
            ),
          ),
        ),
      );
    }

    function PhoneAccess({ binding, disabled, read }) {
      const deadline = Date.parse(binding.allowUntil);
      const allowed = deadline > Date.now();
      const action = allowed ? 'phone-cancel' : 'phone-allow';
      return h('div', { className: 'dsh-relay-peer' },
        h('p', { className: 'dsh-relay-note' }, '仅手机新登录时需要允许。已授权的手机自动重连，无需操作。'),
        h('p', { className: 'dsh-relay-note' }, allowed
          ? '请在手机输入相同的中继地址、连接 ID 和密码。成功登录一次或到达有效期后自动关闭。'
          : '请在手机准备好登录时开启。新手机登录成功后会替换原手机授权。'),
        h('div', { className: 'dsh-relay-actions' },
          actionButton(allowed ? '取消允许' : '允许手机登录', {
            key: action, disabled, onClick: () => void read(action),
          }),
          allowed && h('span', { className: 'dsh-relay-status', 'data-tone': 'warning', role: 'status' },
            '有效至 ', new Date(deadline).toLocaleTimeString()),
        ),
      );
    }

    async function request(remote, signal, action, body) {
      const response = await fetch(endpoint + (remote ? 'pc' : 'status'), {
        cache: 'no-store', signal,
        ...(action && {
          method: 'POST',
          headers: { 'x-dsh-remote-action': action, ...(body && { 'content-type': 'application/json' }) },
          ...(body && { body: JSON.stringify(body) }),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        const message = remote && result.error === 'invalid_credentials'
          ? '登录失败。请核对远端电脑的连接 ID 和密码。'
          : result.message || errors[result.error] || '请求失败，请检查插件状态或中继连接。';
        throw new Error(message, { cause: result.error });
      }
      return result;
    }

    function Connection({ remote, setRemote }) {
      const [snapshot, setSnapshot] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [visible, setVisible] = useState(false);
      const baseId = useId();
      const lifetime = useRef();
      const revision = useRef(0);
      const pending = useRef(false);
      const readFailed = useRef(false);
      const passwordInput = useRef();
      const forgetDialog = useRef();

      async function read(action, body) {
        if (pending.current || !lifetime.current || lifetime.current.aborted) return;
        const signal = lifetime.current;
        const current = ++revision.current;
        if (action) {
          pending.current = true;
          setBusy(action);
          setError('');
        }
        try {
          const next = await request(remote, signal, action, body);
          if (signal.aborted || current !== revision.current) return;
          if (readFailed.current) setError('');
          readFailed.current = false;
          setSnapshot(next);
          if (action === 'login') {
            if (passwordInput.current) passwordInput.current.value = '';
            setVisible(false);
          }
        } catch (failure) {
          if (!signal.aborted && current === revision.current && (action || !readFailed.current)) {
            setError(failure.cause ? failure.message : '暂时无法读取连接设置，请检查插件是否已启用。');
            readFailed.current = !action;
          }
        } finally {
          if (action && !signal.aborted) {
            pending.current = false;
            setBusy('');
          }
        }
      }

      useEffect(() => {
        const controller = new AbortController();
        lifetime.current = controller.signal;
        pending.current = false;
        void read();
        const timer = setInterval(() => void read(), 4000);
        return () => {
          controller.abort();
          clearInterval(timer);
        };
      }, []);

      const binding = snapshot?.binding;
      const approval = snapshot?.approval;
      const pairing = remote ? snapshot?.state === 'pending' : Boolean(binding && approval);
      const sessions = snapshot?.capabilities?.sessions;
      const questions = snapshot?.capabilities?.questions;
      const approvals = snapshot?.capabilities?.approvals;
      const readsPaused = sessions?.read === false;
      const writesPaused = sessions?.write === false;
      const questionsUnavailable = questions?.available === false;
      const approvalsUnavailable = approvals?.available === false;
      const hasLimits = writesPaused || questionsUnavailable || approvalsUnavailable;
      const currentState = remote && snapshot?.state === 'online' && !binding?.online ? 'waiting' : snapshot?.state;
      const [status, description, tone] = currentState === 'online' && writesPaused
        ? ['远程写入已暂停', readsPaused ? '当前无法远程读取或修改会话。' : '其他设备仍可查看会话。', 'warning']
        : (remote ? pcStates : states)[currentState] || [
          error ? '暂不可用' : '正在检查', '正在读取当前电脑的连接设置。', 'pending',
        ];
      const check = actionButton(busy === 'reconnect' ? '检查中…' : remote && binding ? '重新连接' : '重新检查', {
        disabled: Boolean(busy),
        onClick: () => void read('reconnect'),
      });
      function peerStatus(label, peer, awaiting = false) {
        return h('div', { className: 'dsh-relay-heading' },
          h('h4', null, label),
          h('span', {
            className: 'dsh-relay-status',
            'data-tone': peer?.online ? 'success' : peer?.linked ? 'warning' : 'pending',
          }, peer?.online ? '在线' : peer?.linked ? '离线' : awaiting ? '待批准' : peer?.linked === false ? '等待登录' : '状态未知'),
        );
      }

      return h('section', { className: 'dsh-relay-settings', 'aria-labelledby': baseId + '-heading' },
        h('style', null, styles),
        h('div', { className: 'dsh-relay-actions', role: 'group', 'aria-label': '连接方式' },
          ...['共享本机', '连接其他电脑'].map((label, index) => actionButton(label, {
            key: label, 'aria-pressed': remote === Boolean(index),
            'data-kind': remote === Boolean(index) ? 'primary' : undefined,
            disabled: Boolean(busy), onClick: () => setRemote(Boolean(index)),
          })),
        ),
        h('header', { className: 'dsh-relay-header' },
          h('div', { className: 'dsh-relay-heading' },
            h('h3', { id: baseId + '-heading' }, remote ? '远端电脑' : '本机连接设置'),
            h('span', { className: 'dsh-relay-status', 'data-tone': tone, role: 'status' }, status),
          ),
          h('p', { className: 'dsh-relay-note' }, description),
        ),
        snapshot?.relayUrl && (!remote || binding || pairing) && h('dl', { className: 'dsh-relay-details' },
          h('div', null, h('dt', null, '中继地址'), h('dd', null, snapshot.relayUrl)),
          binding && h('div', null, h('dt', null, '连接 ID'), h('dd', null, binding.id)),
        ),
        error && h('p', { className: 'dsh-relay-error', role: 'alert' }, error),
        pairing && h(Pairing, {
          // Never carry the verification checkbox over to a different request.
          key: 'pair-' + approval?.requestId + '-' + approval?.code,
          remote, approval, replacement: binding?.pc?.linked, busy, read,
          unavailable: readFailed.current || currentState !== 'online',
        }),
        h('div', { 'aria-live': 'polite', 'aria-atomic': 'true', hidden: !hasLimits },
          hasLimits && h('div', { className: 'dsh-relay-limits' },
            writesPaused && h('p', null,
              h('strong', null, '其他设备暂时无法新建会话、发送消息、回答问题或处理审批。'),
              ' ', sessions.reason || 'DSH 会话接口未就绪。',
            ),
            questionsUnavailable && h('p', null,
              h('strong', null, '请在电脑上的 DSH 中回答普通提问。'),
              questions.reason && ' ' + questions.reason,
            ),
            approvalsUnavailable && h('p', null, approvals.reason),
          ),
        ),
        remote && (pairing || currentState === 'saving' || currentState === 'unsupported_platform') ? null
        : !binding && snapshot && (snapshot.relayUrl || remote) && snapshot.state !== 'local_storage_failed'
          ? h('form', {
              className: 'dsh-relay-form',
              onSubmit(event) {
                event.preventDefault();
                const values = new FormData(event.currentTarget);
                void read('login', {
                  id: values.get('id'), password: values.get('password'),
                  ...(remote && { relayUrl: values.get('relayUrl').trim() }),
                });
              },
            },
            remote && h('div', { className: 'dsh-relay-label' },
              h('label', { htmlFor: baseId + '-url' }, '中继地址'),
              h('input', {
                id: baseId + '-url', className: 'dsh-relay-input', name: 'relayUrl', type: 'url',
                defaultValue: snapshot.relayUrl ?? '', required: true, spellCheck: false, autoComplete: 'off',
                placeholder: '输入远端电脑显示的 HTTPS 地址', readOnly: Boolean(busy),
              }),
            ),
            h('div', { className: 'dsh-relay-fields' },
              h('div', { className: 'dsh-relay-label' },
                h('label', { htmlFor: baseId + '-id' }, '连接 ID'),
                h('input', {
                  id: baseId + '-id', className: 'dsh-relay-input', name: 'id',
                  autoComplete: 'off', placeholder: '例如 office-dsh', spellCheck: false,
                  maxLength: 64, required: true, readOnly: Boolean(busy),
                }),
              ),
              h('div', { className: 'dsh-relay-label' },
                h('label', { htmlFor: baseId + '-password' }, '连接密码'),
                h('div', { className: 'dsh-relay-password' },
                  h('input', {
                    id: baseId + '-password', className: 'dsh-relay-input', name: 'password',
                    ref: passwordInput, type: visible ? 'text' : 'password', autoComplete: 'new-password',
                    spellCheck: false, placeholder: '至少 12 个字符', required: true,
                    maxLength: 256, readOnly: Boolean(busy),
                  }),
                  actionButton(visible ? '隐藏' : '显示', {
                    'aria-label': visible ? '隐藏密码' : '显示密码',
                    'aria-controls': baseId + '-password',
                    onClick: () => setVisible(!visible),
                  }),
                ),
              ),
            ),
            h('div', { className: 'dsh-relay-actions' },
              actionButton(busy === 'login' ? '正在登录…' : '登录并保存', {
                type: 'submit', 'data-kind': 'primary', disabled: Boolean(busy),
              }),
              check,
            ),
          )
          : remote && binding
            ? h('div', { className: 'dsh-relay-actions' },
              check, actionButton(busy === 'logout' ? '正在断开…' : '断开此电脑', {
                'data-kind': 'danger', disabled: Boolean(busy), onClick: () => forgetDialog.current.showModal(),
              }),
            )
          : binding
            ? h('div', { className: 'dsh-relay-form' },
              h('section', { className: 'dsh-relay-peer' },
                peerStatus('安卓设备', binding),
                h(PhoneAccess, { binding, read, disabled: Boolean(busy) || readFailed.current || currentState !== 'online' }),
              ),
              h('section', { className: 'dsh-relay-peer' },
                peerStatus('控制电脑', binding.pc ?? (typeof binding.linked === 'boolean' ? { linked: false } : null), pairing),
                binding.pc?.linked && h('p', { className: 'dsh-relay-note' }, '已授权 · ', deviceLabel(binding.pc.deviceName),
                  '。断网或重启后会自动恢复连接。'),
                !binding.pc?.linked && !pairing && h('p', { className: 'dsh-relay-note' },
                  '在另一台电脑选择「连接其他电脑」，输入相同的中继地址、连接 ID 和密码。新电脑和旧版控制电脑均需在此核对校验码并批准。'),
                binding.pc?.linked && binding.pc.pcId && h('div', { className: 'dsh-relay-actions' },
                  h(RevokePC, { key: binding.pc.pcId, pc: binding.pc, busy, read })),
              ),
              h('div', { className: 'dsh-relay-actions' },
                check,
                actionButton(busy === 'forget' ? '正在解除…' : '忘记设备', {
                  'data-kind': 'danger', disabled: Boolean(busy),
                  onClick: () => forgetDialog.current.showModal(),
                }),
              ),
            )
            : h('div', { className: 'dsh-relay-actions' }, check),
        remote && binding && !pairing && h(RemoteDesk, {
          key: binding.connectionId, bindingId: binding.connectionId, busy, setBusy,
          online: currentState === 'online' && !readFailed.current,
        }),
        h('dialog', {
          key: 'confirm-' + (binding?.connectionId ?? binding?.id),
          className: 'dsh-relay-dialog', ref: forgetDialog, 'aria-labelledby': baseId + '-forget',
        },
          h('div', null,
            h('h4', { id: baseId + '-forget' }, remote ? '断开此电脑？' : '忘记已连接的设备？'),
            h('p', { className: 'dsh-relay-note' }, remote
              ? '仅撤销此电脑的控制授权。远端电脑和手机可以继续使用原有连接。'
              : '此连接下的本机、手机和控制电脑授权将全部失效。重新连接时，需要先在本机登录。'),
            h('div', { className: 'dsh-relay-actions' },
              actionButton('取消', { onClick: () => forgetDialog.current.close() }),
              actionButton(remote ? '确认断开' : '忘记设备', {
                'data-kind': 'confirm', onClick: () => {
                  forgetDialog.current.close();
                  void read(remote ? 'logout' : 'forget');
                },
              }),
            ),
          ),
        ),
      );
    }

    const sessionStates = {
      idle: '空闲', running: '进行中', failed: '执行失败', waiting: '等待回答',
      waiting_for_desktop: '需在远端处理', waiting_for_approval: '等待审批',
    };

    function mergeHistory(previous, latest) {
      if (!previous || previous.id !== latest.id) return latest;
      const first = latest.messages.find(message => !message.queued);
      const overlap = first ? previous.messages.findIndex(message => message.id === first.id) : previous.messages.length;
      if (overlap < 0) return latest;
      const older = previous.messages.slice(0, overlap).filter(message => !message.queued);
      // Even pages with only tool events advance the history cursor.
      return {
        ...latest, messages: [...older, ...latest.messages],
        beforeSeq: previous.beforeSeq, hasMore: previous.hasMore,
      };
    }

    function History({ session, loadEarlier, loading, disabled }) {
      const scroll = useRef();
      const follow = useRef(true);
      useEffect(() => {
        const node = scroll.current;
        if (follow.current) node.scrollTop = node.scrollHeight;
      }, [session.messages]);
      return h('div', {
        className: 'dsh-relay-scroll', ref: scroll, tabIndex: 0, 'aria-label': '会话历史',
        onScroll() {
          const node = scroll.current;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
        },
      },
        session.hasMore && session.beforeSeq > 0 && h('div', { className: 'dsh-relay-actions' },
          actionButton(loading ? '正在加载…' : '加载更早的消息', {
            disabled, onClick() {
              follow.current = false;
              loadEarlier(session.beforeSeq);
            },
          }),
        ),
        !session.messages.length && h('p', { className: 'dsh-relay-note' }, '本页暂无文本消息'),
        session.messages.map(item => h('div', {
          key: item.id, className: 'dsh-relay-message', 'data-user': item.role === 'user',
        },
          h('strong', { className: 'dsh-relay-note' }, item.role === 'user' ? (item.queued ? '用户 · 排队中' : '用户') : 'DSH'),
          h('p', null, item.text),
        )),
      );
    }

    function Questions({ row, disabled, submit }) {
      const [answers, setAnswers] = useState({});
      const complete = row.questions.every((_, i) => {
        const reply = answers[i];
        return reply?.skip || reply?.selected.length || reply?.custom.trim();
      });
      return h('form', {
        className: 'dsh-relay-form',
        onSubmit(event) {
          event.preventDefault();
          if (!complete || disabled) return;
          submit(row.questions.map(({ id }, i) => {
            const { selected, custom, skip } = answers[i];
            return skip ? { id, selected: [] } : { id, selected, custom: custom.trim() };
          }));
        },
      },
        row.questions.map((item, i) => {
          const reply = answers[i] ?? { selected: [], custom: '', skip: false };
          function edit(change) {
            setAnswers(previous => ({ ...previous, [i]: { ...reply, ...change } }));
          }
          return h('fieldset', { key: item.id, className: 'dsh-relay-request', disabled },
            item.header && h('p', { className: 'dsh-relay-note' }, item.header),
            h('strong', null, item.question),
            item.detail && h('p', null, item.detail),
            !reply.skip && item.options?.map(({ label, description }) => h('label', { key: label },
              h('input', {
                type: item.multiSelect ? 'checkbox' : 'radio', name: 'choice-' + i, checked: reply.selected.includes(label),
                onChange(event) {
                  if (!item.multiSelect) edit({ selected: [label], custom: '' });
                  else edit({ selected: event.target.checked ? [...reply.selected, label] : reply.selected.filter(x => x !== label) });
                },
              }), ' ', label, description && h('p', { className: 'dsh-relay-note' }, description),
            )),
            !reply.skip && h('textarea', {
              className: 'dsh-relay-input', maxLength: 4000, placeholder: '自定义回答', 'aria-label': '自定义回答',
              value: reply.custom, onChange: event => edit({ custom: event.target.value, ...(!item.multiSelect && { selected: [] }) }),
            }),
            h('label', null, h('input', {
              type: 'checkbox', checked: reply.skip, onChange: event => edit({ skip: event.target.checked }),
            }), ' 跳过此问题'),
          );
        }),
        h('div', { className: 'dsh-relay-actions' },
          actionButton('提交回答', { type: 'submit', 'data-kind': 'primary', disabled: disabled || !complete }),
        ),
      );
    }

    function Approval({ item, disabled, submit }) {
      const [decision, setDecision] = useState('');
      return h('fieldset', { className: 'dsh-relay-request', disabled },
        h('strong', null, item.title),
        item.detail && h('p', null, item.detail),
        item.choices.map(choice => h('label', { key: choice.id },
          h('input', {
            type: 'radio', name: item.id, checked: decision === choice.id, onChange: () => setDecision(choice.id),
          }), ' ', choice.label,
        )),
        h('div', { className: 'dsh-relay-actions' },
          actionButton('提交审批决定', { disabled: !decision, onClick: () => submit(decision) }),
        ),
      );
    }

    function RemoteDesk({ bindingId, online, busy, setBusy }) {
      const [resources, setResources] = useState(null);
      const [workspaceId, setWorkspaceId] = useState('');
      const [sessionId, setSessionId] = useState('');
      const [session, setSession] = useState(null);
      const [beforeSeq, setBeforeSeq] = useState(null);
      const [capabilities, setCapabilities] = useState(null);
      const [draft, setDraft] = useState('');
      const [notice, setNotice] = useState('');
      const [readError, setReadError] = useState('');
      const [revision, setRevision] = useState(0);
      const writing = useRef(null);
      const submitted = useRef(new Set());

      async function call(op, args, signal) {
        const result = await request(true, signal, 'call', { op, args, bindingId });
        return result.data;
      }

      function openSession(id) {
        setSessionId(id);
        setSession(null);
        setBeforeSeq(null);
        setDraft('');
        setReadError('');
      }

      // Keep a confirmed submission disabled until a complete snapshot omits it.
      function reconcile(kind, items, property) {
        if (!Array.isArray(items)) return;
        const prefix = sessionId + '/' + kind + '/';
        const keys = new Set(items.map(item => prefix + item[property]));
        for (const receipt of submitted.current) {
          if (receipt.startsWith(prefix) && !keys.has(receipt)) submitted.current.delete(receipt);
        }
      }

      useEffect(() => () => writing.current?.abort(), []);
      useEffect(() => {
        if (!online || busy) {
          setCapabilities(null);
          return;
        }
        const controller = new AbortController();
        const { signal } = controller;
        let timer;
        async function refresh() {
          try {
            if (beforeSeq !== null) {
              const page = await call('sessions.get', { sessionId, beforeSeq }, signal);
              if (signal.aborted) return;
              if (page?.id !== sessionId || !Array.isArray(page.messages)) throw new Error();
              setSession(current => {
                if (current?.id !== sessionId) return current;
                const existing = new Set(current.messages.map(item => item.id));
                const earlier = page.messages.filter(item => !item.queued && !existing.has(item.id));
                return {
                  ...current, messages: [...earlier, ...current.messages],
                  beforeSeq: page.beforeSeq, hasMore: page.hasMore && page.beforeSeq < beforeSeq,
                };
              });
            } else {
              const [features, rows, workspaces] = await Promise.all([
                call('system.capabilities', {}, signal),
                sessionId ? call('sessions.get', { sessionId }, signal) : call('sessions.list', {}, signal),
                sessionId ? null : call('workspaces.list', {}, signal),
              ]);
              if (signal.aborted) return;
              if (sessionId) {
                if (rows?.id !== sessionId || !Array.isArray(rows.messages)) throw new Error();
                if (features?.approvals?.available) reconcile('approval', rows.pendingApprovals, 'id');
                if (rows.status !== 'waiting_for_desktop') reconcile('answer', rows.pendingQuestions, 'callId');
                setSession(current => mergeHistory(current, rows));
              } else {
                if (!Array.isArray(rows) || !Array.isArray(workspaces)) throw new Error();
                setResources({ rows, workspaces });
              }
              setCapabilities(features);
            }
            setReadError('');
          } catch (error) {
            if (signal.aborted) return;
            const message = error.cause ? error.message : '读取失败，请重试。';
            setReadError(message);
          } finally {
            if (!signal.aborted) {
              if (beforeSeq !== null) setBeforeSeq(null);
              else timer = setTimeout(refresh, 4000);
            }
          }
        }
        void refresh();
        return () => {
          controller.abort();
          clearTimeout(timer);
        };
      }, [bindingId, online, busy, sessionId, beforeSeq, revision]);

      const disabled = !online || Boolean(busy) || beforeSeq !== null;
      const canWrite = !disabled && !notice && !readError && capabilities?.sessions?.write === true;
      async function write(op, args, receipt) {
        if (!canWrite || writing.current || submitted.current.has(receipt)) return;
        const controller = new AbortController();
        writing.current = controller;
        setBusy(op);
        try {
          const result = await call(op, args, controller.signal);
          if (controller.signal.aborted) return;
          if (op === 'sessions.create') {
            if (typeof result?.id !== 'string' || !result.id) throw new Error();
            openSession(result.id);
          } else if (op === 'sessions.reply') {
            if (result?.id !== sessionId) throw new Error();
            setDraft('');
          } else {
            if (op === 'sessions.resolveApproval') {
              if (result?.id !== args.approvalId || !['resolved', 'pending'].includes(result.status)) throw new Error();
            } else if (result?.id !== sessionId || result.callId !== args.callId) throw new Error();
            submitted.current.add(receipt);
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          const uncertain = !error.cause || error.cause === 'unknown_mutation';
          setNotice({ uncertain, message: error.cause ? error.message : errors.unknown_mutation });
        } finally {
          writing.current = null;
          setBusy('');
          if (!controller.signal.aborted) setRevision(n => n + 1);
        }
      }

      const workspaces = resources?.workspaces ?? [];
      const rows = resources?.rows.filter(item => !workspaceId || item.workspaceId === workspaceId);
      const ready = sessionId ? Boolean(session) : workspaces.some(item => item.id === workspaceId);
      const approvals = session?.pendingApprovals ?? [];
      const questions = session?.pendingQuestions ?? [];
      const waiting = ['waiting', 'waiting_for_approval', 'waiting_for_desktop'].includes(session?.status);
      return h('div', { className: 'dsh-relay-form' },
        h('div', { className: 'dsh-relay-heading' },
          h('h4', null, sessionId ? session?.title || '远端会话' : '最近会话'),
          h('div', { className: 'dsh-relay-actions' },
            sessionId && actionButton('返回列表', { disabled: Boolean(busy), onClick: () => openSession('') }),
            actionButton('刷新', { disabled, onClick: () => setRevision(n => n + 1) }),
          ),
        ),
        readError && h('p', { className: 'dsh-relay-error', role: 'alert' }, readError),
        notice && h('div', { className: 'dsh-relay-limits', role: 'alert' },
          h('p', null, notice.message),
          h('div', { className: 'dsh-relay-actions' }, actionButton(notice.uncertain ? '我已核对' : '关闭提示', {
            onClick: () => setNotice(''),
          })),
        ),
        capabilities?.sessions?.write === false && h('p', { className: 'dsh-relay-limits' },
          capabilities.sessions.reason || '远端 DSH 已暂停写入。'),
        online && !readError && !(sessionId ? session : resources) && h('p', { className: 'dsh-relay-note' }, '正在同步会话…'),
        !sessionId && resources && h('div', { className: 'dsh-relay-form' },
          h('select', {
            className: 'dsh-relay-input', 'aria-label': '远端工作区', value: workspaceId, disabled: Boolean(busy),
            onChange: event => setWorkspaceId(event.target.value),
          },
            h('option', { value: '' }, '全部工作区'),
            workspaces.map(item => h('option', { key: item.id, value: item.id }, item.name || item.id)),
          ),
          !rows.length && h('p', { className: 'dsh-relay-note' }, '暂无会话'),
          rows.length > 0 && h('div', { className: 'dsh-relay-scroll' },
            rows.map(row => h('button', {
              key: row.id, type: 'button', className: 'dsh-relay-row', disabled, onClick: () => openSession(row.id),
            },
              h('strong', null, row.title),
              h('span', { className: 'dsh-relay-note' },
                workspaces.find(item => item.id === row.workspaceId)?.name || '未分组', ' · ', sessionStates[row.status] || '未知'),
            )),
          ),
          h('h4', null, '新建会话'),
          h('p', { className: 'dsh-relay-note' }, ready
            ? '工作区 · ' + workspaces.find(item => item.id === workspaceId).name
            : workspaces.length ? '在上方选择工作区，然后输入第一条消息。' : '请先在远端电脑中添加工作区。'),
        ),
        session && h('div', { className: 'dsh-relay-form' },
          h('p', { className: 'dsh-relay-note' }, sessionStates[session.status] || '状态未知'),
          h(History, { session, disabled, loading: beforeSeq !== null, loadEarlier: setBeforeSeq }),
          waiting && !questions.length && !approvals.length && h('p', { className: 'dsh-relay-limits' },
            session.waitingReason || '此请求需要在远端电脑上处理。'),
          approvals.length > 0 && capabilities?.approvals?.available === false && h('p', { className: 'dsh-relay-limits' },
            capabilities.approvals.reason || '请在远端电脑上处理审批。'),
          questions.length > 0 && capabilities?.questions?.available === false && h('p', { className: 'dsh-relay-limits' },
            capabilities.questions.reason || '请在远端电脑上回答问题。'),
          approvals.map(item => {
            const receipt = sessionId + '/approval/' + item.id;
            return submitted.current.has(receipt)
              ? h('p', { key: receipt, className: 'dsh-relay-note' }, '已提交决定，等待远端确认。')
              : h(Approval, {
                key: JSON.stringify(item), item, disabled: !canWrite || !capabilities?.approvals?.available,
                submit: decision => void write('sessions.resolveApproval', { sessionId, approvalId: item.id, decision }, receipt),
              });
          }),
          questions.map(row => {
            const receipt = sessionId + '/answer/' + row.callId;
            return submitted.current.has(receipt)
              ? h('p', { key: receipt, className: 'dsh-relay-note' }, '已提交回答，等待远端确认。')
              : h(Questions, {
                key: JSON.stringify(row), row, disabled: !canWrite || !capabilities?.questions?.available,
                submit: answers => void write('sessions.answer', { sessionId, callId: row.callId, answers }, receipt),
              });
          }),
        ),
        (sessionId ? session : resources) && !waiting && h('form', {
          className: 'dsh-relay-form',
          onSubmit(event) {
            event.preventDefault();
            if (!ready || !draft.trim()) return;
            if (sessionId) void write('sessions.reply', { sessionId, prompt: draft });
            else void write('sessions.create', { workspaceId, prompt: draft });
          },
        },
          h('textarea', {
            className: 'dsh-relay-input', maxLength: 16000, rows: 3, required: true, readOnly: Boolean(busy),
            'aria-label': '消息', value: draft, onChange: event => setDraft(event.target.value),
            placeholder: sessionId ? '继续远端会话…' : '第一条消息…',
          }),
          h('div', { className: 'dsh-relay-actions' },
            actionButton(busy?.startsWith('sessions.') ? '正在提交…' : sessionId ? '发送消息' : '创建并发送', {
              type: 'submit', 'data-kind': 'primary', disabled: !canWrite || !ready || !draft.trim(),
            }),
          ),
        ),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({
        name: slot,
        key: 'dsh-plugin-remote-relay',
      }, Settings)));
    }

    return { apply, inject: ['slots'] };
  },
});
