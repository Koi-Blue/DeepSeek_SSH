// DSH 0.2.2's client loader consumes this factory directly from the bundle.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-remote-relay',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const slot = 'plugins.bundle.config';
    const endpoint = '/api/dsh-remote-relay/status';
    const states = {
      not_configured: ['等待部署', '桌面中继尚未部署。完成本机配置后，点击「重新检查」。', 'warning'],
      invalid_config: ['配置无效', '检查本机的中继地址和部署授权。', 'warning'],
      local_storage_failed: ['本机授权不可用', '请检查当前 Windows 用户和本机配置的权限。', 'warning'],
      sign_in: ['未连接', '在安卓端也使用同一个中继地址、连接 ID 和密码。', 'neutral'],
      connecting: ['连接中', '正在连接中继，设备授权已保存在本机。', 'neutral'],
      online: ['桌面在线', '安卓端可查看并续接这台电脑上的 DSH 会话。', 'success'],
      offline: ['中继离线', '连接恢复后会自动重连。', 'warning'],
      dsh_unavailable: ['会话暂不可用', '已连接中继。DSH 会话接口就绪后，手机可恢复访问。', 'warning'],
      rejected: ['授权已撤销', '如需重新连接，请先在这里登录，再在安卓端登录。', 'warning'],
    };
    const errors = {
      invalid_id: 'ID 需要 3–64 位英文字符，以字母或数字开头，可包含点、横线和下划线。',
      invalid_password: '密码需要 12–128 个字符，且两端输入必须一致。',
      invalid_credentials: '登录失败。请核对连接密码和本机部署授权。',
      desktop_already_linked: '此 ID 已被使用，或这台电脑存在连接。请核对 ID，或先忘记原设备。',
      rate_limited: '登录尝试过多，请稍后再试。',
      forget_unavailable: '暂时无法通知中继，原授权仍有效。网络恢复后请重试。',
      local_storage_failed: states.local_storage_failed[1],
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
      .dsh-relay-settings :is(input, button):focus-visible { outline: 2px solid var(--r-focus); outline-offset: 2px; }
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
      @container (max-width: 480px) {
        .dsh-relay-fields, .dsh-relay-details { grid-template-columns: minmax(0,1fr); }
      }
    `;

    function actionButton(label, props = {}) {
      return h('button', { type: 'button', ...props }, label);
    }

    function Settings({ view }) {
      if (view !== 'page') return null;
      return h(Connection);
    }

    function Connection() {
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
          const response = await fetch(endpoint, {
            cache: 'no-store',
            signal,
            ...(action && {
              method: 'POST',
              headers: { 'x-dsh-remote-action': action, ...(body && { 'content-type': 'application/json' }) },
              ...(body && { body: JSON.stringify(body) }),
            }),
          });
          const next = await response.json();
          if (signal.aborted || current !== revision.current) return;
          if (!response.ok) {
            if (action || !readFailed.current) {
              setError(errors[next.error] || '暂时无法读取连接设置，请检查插件状态或中继连接。');
            }
            readFailed.current = !action;
            return;
          }
          if (readFailed.current) setError('');
          readFailed.current = false;
          setSnapshot(next);
          if (action === 'login') {
            if (passwordInput.current) passwordInput.current.value = '';
            setVisible(false);
          }
        } catch {
          if (!signal.aborted && current === revision.current && (action || !readFailed.current)) {
            setError('暂时无法读取连接设置，请检查插件是否已启用。');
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
      const sessions = snapshot?.capabilities?.sessions;
      const questions = snapshot?.capabilities?.questions;
      const approvals = snapshot?.capabilities?.approvals;
      const readsPaused = sessions?.read === false;
      const writesPaused = sessions?.write === false;
      const questionsUnavailable = questions?.available === false;
      const approvalsUnavailable = approvals?.available === false;
      const hasLimits = writesPaused || questionsUnavailable || approvalsUnavailable;
      const currentState = snapshot?.state;
      const [status, description, tone] = currentState === 'online' && writesPaused
        ? ['远程写入已暂停', readsPaused ? '当前无法在手机读取或修改会话。' : '手机仍可查看会话。', 'warning']
        : states[currentState] || [
          error ? '暂不可用' : '正在检查', '正在读取当前电脑的连接设置。', 'pending',
        ];
      const check = actionButton(busy === 'reconnect' ? '检查中…' : '重新检查', {
        disabled: Boolean(busy),
        onClick: () => void read('reconnect'),
      });
      const peerStatus = binding?.online ? '安卓在线'
        : binding?.linked ? '安卓离线'
          : binding?.linked === false ? '等待安卓登录' : '等待确认安卓状态';

      return h('section', { className: 'dsh-relay-settings', 'aria-labelledby': baseId + '-heading' },
        h('style', null, styles),
        h('header', { className: 'dsh-relay-header' },
          h('div', { className: 'dsh-relay-heading' },
            h('h3', { id: baseId + '-heading' }, '连接设置'),
            h('span', { className: 'dsh-relay-status', 'data-tone': tone, role: 'status' }, status),
          ),
          h('p', { className: 'dsh-relay-note' }, description),
        ),
        snapshot?.relayUrl && h('dl', { className: 'dsh-relay-details' },
          h('div', null, h('dt', null, '中继地址'), h('dd', null, snapshot.relayUrl)),
          binding && h('div', null, h('dt', null, '连接 ID'), h('dd', null, binding.id)),
        ),
        error && h('p', { className: 'dsh-relay-error', role: 'alert' }, error),
        h('div', { 'aria-live': 'polite', 'aria-atomic': 'true', hidden: !hasLimits },
          hasLimits && h('div', { className: 'dsh-relay-limits' },
            writesPaused && h('p', null,
              h('strong', null, '手机暂时无法新建会话、发送消息、回答问题或处理审批。'),
              ' ', sessions.reason || 'DSH 会话接口未就绪。',
            ),
            questionsUnavailable && h('p', null,
              h('strong', null, '请在电脑上的 DSH 中回答普通提问。'),
              questions.reason && ' ' + questions.reason,
            ),
            approvalsUnavailable && h('p', null, approvals.reason),
          ),
        ),
        !binding && snapshot?.relayUrl && snapshot.state !== 'local_storage_failed'
          ? h('form', {
              className: 'dsh-relay-form',
              onSubmit(event) {
                event.preventDefault();
                const values = new FormData(event.currentTarget);
                void read('login', { id: values.get('id'), password: values.get('password') });
              },
            },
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
          : binding
            ? h('div', { className: 'dsh-relay-peer' },
              h('div', { className: 'dsh-relay-heading' },
                h('h4', null, '安卓设备'),
                h('span', {
                  className: 'dsh-relay-status',
                  'data-tone': binding.online ? 'success' : binding.linked ? 'warning' : 'pending',
                }, peerStatus),
              ),
              h('p', { className: 'dsh-relay-note' }, binding.linked
                ? '授权已保存。断网或重启后会自动恢复连接。'
                : '打开手机上的 DSH 远程接力，输入同一个连接 ID 和密码。'),
              h('div', { className: 'dsh-relay-actions' },
                check,
                actionButton(busy === 'forget' ? '正在解除…' : '忘记设备', {
                  'data-kind': 'danger', disabled: Boolean(busy),
                  onClick: () => forgetDialog.current.showModal(),
                }),
              ),
            )
            : h('div', { className: 'dsh-relay-actions' }, check),
        h('dialog', {
          className: 'dsh-relay-dialog', ref: forgetDialog, 'aria-labelledby': baseId + '-forget',
        },
          h('div', null,
            h('h4', { id: baseId + '-forget' }, '忘记已连接的设备？'),
            h('p', { className: 'dsh-relay-note' }, '两端的授权将同时失效。重新连接时，需要在电脑和手机上重新登录。'),
            h('div', { className: 'dsh-relay-actions' },
              actionButton('取消', { onClick: () => forgetDialog.current.close() }),
              actionButton('忘记设备', {
                'data-kind': 'confirm', onClick: () => {
                  forgetDialog.current.close();
                  void read('forget');
                },
              }),
            ),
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
