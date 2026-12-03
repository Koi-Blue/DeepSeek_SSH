import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { bridgePaths } from './config.mjs';
import { readBridgeStatus } from './runtime-state.mjs';

const tool = {
  name: 'status',
  description: '查看本机 CDX 手机接力桥接、Codex 会话服务、中继和手机的连接状态。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

function write(message) {
  stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

for await (const line of createInterface({ input: stdin, crlfDelay: Infinity })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    write({ id: null, error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  if (message?.id === undefined) continue;
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      write({ id, result: {
        protocolVersion: versions.has(params?.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'cdx-remote-relay', version: '0.1.0' },
      } });
      break;
    case 'ping':
      write({ id, result: {} });
      break;
    case 'tools/list':
      write({ id, result: { tools: [tool] } });
      break;
    case 'tools/call':
      if (params?.name !== tool.name) {
        write({ id, error: { code: -32602, message: 'Unknown tool' } });
        break;
      }
      try {
        const state = await readBridgeStatus(bridgePaths());
        write({ id, result: { content: [{ type: 'text', text: JSON.stringify(state) }] } });
      } catch {
        write({ id, result: { isError: true, content: [{ type: 'text', text: '无法读取本机 CDX 状态。' }] } });
      }
      break;
    default:
      write({ id, error: { code: -32601, message: 'Method not found' } });
  }
}
