# CDX 手机接力

让现有 Android 应用通过加密中继访问 Windows Codex 桌面会话。源代码在 `codex-link`，DSH 插件位于同级 `desktop-link`。CDX 使用独立的中继部署令牌、连接 ID、密码和本机授权。

## 桌面会话服务

Codex 桌面和 CDX 桥接必须连接同一个 App Server。桥接可连接已有的本机控制 socket，或带令牌认证的回环 WebSocket。可接力的会话由 `workspaces` 明确登记。会话历史、工具调用和审批策略由该 Codex 实例管理。

在本机查验的 Windows 版 Codex 桌面进程使用私有 stdio，未找到共享控制端点。CDX 协议测试已通过，接入当前桌面原会话的联调仍需可共享的 App Server。

在 `%LOCALAPPDATA%\DeepSeek_SSH\codex` 下保存 `bridge.json` 和新的中继邀请文件 `desktop.json`。以 [示例](bridge.example.json) 为模板，填入当前桌面实际使用的 App Server 控制 socket 和工作区绝对路径。若使用共享的认证回环 WebSocket，`appServer` 改填 `endpoint` 和 `tokenFile`。令牌文件是 App Server 访问令牌文件的绝对路径。

## 配对和连接

1. 用 Node.js 22 或更新版本，在 PowerShell 中运行 `.\CDX.ps1 -Action pair`。输入 CDX 专用连接 ID 和密码。Windows 使用当前用户的 DPAPI 保护中继授权。
2. 运行 `.\CDX.ps1 -Action run` 启动桥接。关闭该终端或按 Ctrl+C 后，手机端会显示 CDX 离线。
3. 在 Android 应用的设备列表点「添加设备」，输入同一个中继地址和 CDX ID、密码。随后从设备列表切换。
4. `.\CDX.ps1 -Action status` 查看桥接、中继和手机状态。解绑时先退出桥接，再用 `.\CDX.ps1 -Action forget`。

本地插件提供 `status` MCP 工具，可从 Codex 检查桥接和手机连接状态。按下文构建 ZIP 并解压到 `release/`，确认有 `release/cdx-remote-relay/` 目录。然后运行 `codex plugin marketplace add .\release` 添加本地市场，再在 Codex 插件目录中安装「CDX 手机接力」。会话接力在独立桥接进程中运行，退出聊天后桥接仍可保留当前连接。

## 构建

运行 `.\build-package.ps1` 生成安装 ZIP。脚本在打包时从 DSH 源码目录复制共享传输和加密模块，同时带上其 `ws` 依赖。ZIP 包含安装所需的本地文件。
