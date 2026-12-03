# CDX 本机联调

`desktop-auth-adapter.mjs` 提供一次启动专用的回环连接，把桌面 WebSocket 转发给启用了令牌认证的 App Server。随机连接地址仅传给测试桌面进程。Android 仍通过测试中继连接 CDX。

## 独立 Windows 测试环境

在有 Codex 和 Node.js 的独立 Windows 测试账户或虚拟机中运行。该账户需要空白的 Codex 运行时目录。启动脚本会验证操作系统报告的账户目录，并拒绝覆盖已有的 `.codex`。

在确认当前账户专用于此测试后，设置一次验证标记并运行。将命令中的桌面路径替换为官方 OpenAI.Codex 安装目录下的 `app/ChatGPT.exe`。

```powershell
$fixtureProfile = [Environment]::GetFolderPath('UserProfile')
Set-Content -LiteralPath (Join-Path $fixtureProfile '.cdx-native-test-profile') -Value 'Disposable CDX native test profile'
node .\codex-link\test\isolated\desktop-fixture.mjs --profile $fixtureProfile --desktop 'C:\Path\To\ChatGPT.exe'
```

脚本输出测试工作区和供手机中继使用的 `backend.json` 路径。等输出显示桌面已连接认证传输，再在隔离桌面打开该工作区并新建会话。在桌面发送 `CDX_FIXTURE_APPROVAL`。测试模型只会发起打印固定标记的工具调用，真实的权限请求和结果由 Codex App Server 处理。

用 `android-avd-prep.ps1` 准备一次性模拟器和测试 TLS 证书。在和测试桌面同一台 Windows 主机上，运行 `node android-relay-fixture.mjs RELAY_EXE WORK_DIR TLS_DIR --backend HANDOFF_JSON`，将最后一个参数设为桌面脚本输出的路径。测试中继把 Codex 设备的请求转给共享 App Server，测试登录信息保存在夹具的临时 `setup.json` 里。

在手机打开同一会话并选择本次允许。核对桌面继续处理同一会话、审批卡片从两个端关闭，且固定测试命令只执行一次。测试中继在 `approvals.jsonl` 记录会话 ID、审批 ID 和决定。退出测试桌面后，启动器清理本次启动生成的后端和测试数据。

## 独立测试

```powershell
node --test .\codex-link\test\desktop-auth-adapter.test.mjs .\codex-link\test\isolated\native-approval.test.mjs
```

适配器测试需要本机回环网络访问。设置任务专用变量 `CDX_FIXTURE_PROFILE` 后，原生审批测试也可以在已经标记的独立账户下运行。该测试用两个协议客户端核对真实审批请求和结果，桌面 UI 与 Android 联调另行验收。单独验证覆盖安装、设备切换和审批回传时，可用合成中继夹具和 `android-apk-smoke.ps1`。
