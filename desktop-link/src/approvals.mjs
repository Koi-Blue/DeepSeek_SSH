import { createHash } from 'node:crypto';

const MAX_TITLE = 4_000;
const MAX_DETAIL = 24_000;
const isText = (value, limit) => typeof value === 'string' && value.length <= limit && value.isWellFormed();
const isLabel = (value, limit) => isText(value, limit) && Boolean(value.trim());

function idFor(sessionId, kind, nativeId) {
  return createHash('sha256').update(JSON.stringify([sessionId, kind, nativeId])).digest('base64url');
}

export function toolApproval(sessionId, eventId, request) {
  const reason = request?.displayReason?.zh ?? request?.displayReason?.en ?? request?.reason;
  if (!isLabel(request?.toolName, 256) || (reason !== undefined && !isLabel(reason, MAX_DETAIL))) return null;
  return {
    id: idFor(sessionId, 'tool', eventId),
    kind: 'tool',
    title: `工具权限 · ${request.toolName}`,
    detail: reason,
    toolCallId: typeof request.callId === 'string' ? request.callId : undefined,
    choices: [
      { id: 'allow-once', label: '允许一次', value: 'allowed-once' },
      { id: 'reject', label: '拒绝', value: 'rejected' },
    ],
  };
}

export function questionApproval(sessionId, nativeId, items) {
  if (!Array.isArray(items) || items.length !== 1) return null;
  const [item] = items;
  const intent = item?.intent;
  if (intent?.kind !== 'plan-review' && intent?.kind !== 'approval') return null;
  if (!isLabel(item.id, 256) || !isLabel(item.question, MAX_TITLE) || !isLabel(item.detail, MAX_DETAIL)
      || item.multiSelect === true || !Array.isArray(item.options) || !item.options.length || item.options.length > 16) return null;
  const labels = item.options.map(option => option?.label);
  if (!labels.every(label => isLabel(label, 500)) || new Set(labels).size !== labels.length || !labels.includes(intent.approve)) return null;

  const kind = intent.kind === 'plan-review' ? 'plan' : 'permission';
  if (kind === 'permission') {
    const actions = [intent.approve, intent.reject];
    // DSH 0.3 pairs persistent allow and deny. 0.2 offered only persistent allow.
    if (intent.remember !== undefined) {
      if (intent.always !== undefined || !intent.remember || typeof intent.remember !== 'object' || Array.isArray(intent.remember)) return null;
      actions.push(intent.remember.approve, intent.remember.reject);
    } else if (intent.always !== undefined) {
      actions.push(intent.always);
    }
    if (actions.length !== labels.length || new Set(actions).size !== labels.length || !actions.every(label => labels.includes(label))) return null;
  }
  return {
    id: idFor(sessionId, kind, nativeId),
    kind,
    title: item.question,
    detail: item.detail,
    choices: labels.map(label => ({
      id: idFor(item.id, 'choice', label),
      label,
      value: { answers: [{ id: item.id, selected: [label] }] },
    })),
  };
}

export function displayApproval(approval, records) {
  let { detail } = approval;
  if (approval.toolCallId) {
    const invocation = records.findLast(({ event }) => event.type === 'tool/call'
      && event.data?.callId === approval.toolCallId)?.event.data;
    try {
      const args = JSON.parse(invocation?.arguments);
      const command = invocation.name === 'terminal_send' ? args?.text : args?.command;
      if (typeof command === 'string' && command.length) {
        detail = detail ? `${detail}\n\n${command}` : command;
      }
    } catch { /* The native command detail is optional. */ }
    if (detail !== undefined && !isLabel(detail, MAX_DETAIL)) return null;
  }
  return {
    id: approval.id,
    kind: approval.kind,
    title: approval.title,
    ...(detail !== undefined && { detail }),
    choices: approval.choices.map(({ id, label }) => ({ id, label })),
  };
}
