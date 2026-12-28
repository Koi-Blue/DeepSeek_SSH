# DSH 跨网中继

Windows 或 Linux 上的 DSH 主机、控制电脑和 Android 手机都与中继建立出站 WSS 连接。各端用同一组连接 ID 和密码登录。中继保存匹配关系、加盐的身份验证派生值及设备令牌摘要。会话、任务和文件留在运行 DSH 的主机上，内容加密密钥由各端各自派生并保存。在线状态和待返回的请求 ID 存在内存中。

## Linux 单文件与 systemd

使用 Go 1.26 或更新版本构建。`GOARCH` 选择服务器的架构，`x86_64` 对应 `amd64`，`aarch64` 对应 `arm64`。

```sh
go test ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o dsh-relay .
getent passwd dsh-relay >/dev/null || sudo useradd --system --user-group --home-dir /var/lib/dsh-relay --shell /usr/sbin/nologin dsh-relay
sudo install -D -m 0755 dsh-relay /opt/dsh-relay/dsh-relay
sudo install -m 0644 deploy/dsh-relay.service /etc/systemd/system/dsh-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-relay
curl --fail http://127.0.0.1:8787/healthz
```

systemd 服务使用专用 `dsh-relay` 账户。使用同一账户管理数据，避免状态文件属主改变。例如用 `sudo -u dsh-relay env DSH_RELAY_STATE=/var/lib/dsh-relay/state.json /opt/dsh-relay/dsh-relay` 后接下文的管理子命令。凭据输出目录应由该账户私有。

## Docker Compose

```sh
docker compose up -d --build
curl --fail http://127.0.0.1:8787/healthz
```

用 `docker compose exec relay dsh-relay` 后接下文的管理子命令。容器内可将凭据文件写到私有目录 `/var/lib/dsh-relay/secrets`。安全转移后，从该目录移除凭据文件。

## 对外 HTTPS

默认监听 `127.0.0.1:8787`，供反向代理使用。用系统可信证书公开 HTTPS，并让代理转发 WebSocket Upgrade 和 `Authorization` 请求头。两端配置同一个 `https://` 地址，WS 路由由客户端转换为 `wss://`。服务器已有 HTTPS 代理时，可在该代理配置独立站点转发到 `http://127.0.0.1:8787`。在云平台放行所选 HTTPS 端口。

## 设置主机和控制设备

启用邀请管理后，在中继的 `/dsh-relay/admin` 登录，为用户创建带有效期和领取额度的邀请。在邀请列表打开单条管理页，可再次复制链接、修改名称、到期时间及领取额度，或关闭邀请。删除会移除该邀请记录并使链接失效，已领取的桌面授权继续有效。旧版只保存了链接摘要，可粘贴原链接恢复管理页的复制功能，也可重新生成并替换该链接。

仅共享会话的主机需要领取 `desktop.json`。该文件包含中继 HTTPS 地址和独立的桌面令牌，应当作为凭据保管，勿复制到控制电脑。

- Windows 主机将文件放到 `%LOCALAPPDATA%\DeepSeek_SSH\desktop.json`。
- Linux 主机将文件放到运行 DSH 的用户目录下的 `~/.deepseek-ssh/desktop.json`，目录权限设为 `700`，文件权限设为 `600`。

邀请管理需要同时配置三个服务环境变量。`DSH_RELAY_WEB_ORIGIN` 为公开的 HTTPS 源地址，末尾省略斜杠。`DSH_RELAY_ADMIN_PASSWORD_SHA256` 为高强度随机管理密码的 SHA-256 十六进制摘要。`DSH_RELAY_WEB_KEY` 为 32 字节随机值的无填充 base64url 表示，重启与升级后应继续使用同一个值。反向代理应避免记录邀请 URL。仓库中的 `deployment/Invoke-RelayServer.ps1 -Mode deploy -EnableInvites` 会设置这些变量，并用 Windows DPAPI 保存管理密码。

也可用命令行签发桌面令牌。系统服务与管理命令使用同一个 `DSH_RELAY_STATE` 路径。把 `desktopToken` 和 `relayUrl` 写入主机的 `desktop.json`，输出文件应放在私有目录并安全转移。已有部署令牌可以继续使用。

```sh
export DSH_RELAY_STATE=/var/lib/dsh-relay/state.json
dsh-relay provision --username office --output /path/to/private/account.json
dsh-relay devices
```

例如从 Windows 连接 Linux，先在 Linux 主机插件的「共享本机」中输入自选 ID 和密码，再在 Windows 插件的「连接其他电脑」中输入相同的中继地址、ID 和密码。在两台电脑上核对六位校验码，确认一致后在主机批准。每次申请限时 3 分钟，拒绝、取消或超时均保留原控制电脑授权。只有新电脑成功领取授权后才替换原电脑。

每个 ID 最多关联一台主机、一台控制电脑和一部手机。手机首次登录或重新输入凭据时，先在主机点击「允许手机登录」，再在 Android 输入相同的中继地址、ID 和密码。3 分钟内首个凭据正确的手机登录会消耗本次许可，替换原手机授权。请只在准备好登录时开启。已有授权的手机可以直接重连。

控制电脑可单独退出，主机也可点击「撤销电脑授权」，两种操作都保留主机和手机的授权。主机或手机执行「忘记设备」会撤销整组授权并释放 ID。如设备遗失，管理员可从 `devices` 输出中查找角色为 `phone` 或 `pc` 的设备 ID，执行 `dsh-relay revoke --phone-id PHONE_ID` 或 `dsh-relay revoke --pc-id PC_ID` 撤销整组 v2 授权。重新建立连接时，先由主机设置新密码。

## 协议

- `GET /healthz` 用于部署和健康检查。
- `POST /v2/login` 接收 JSON 的 `role`、`id`、`passwordProof` 和 `deviceName`。主机 `desktop` 需提供部署 Bearer 令牌，并通过请求头 `X-DSH-PC-Approval: 1` 在注册时开启保护。主机与手机 `phone` 成功登录返回 `token` 和 `desktopId`。控制电脑 `pc` 的登录只提交申请。
- 主机使用设备令牌调用 `POST /v2/phone/allow` 允许一次手机登录，返回 `expiresAt`。使用 `POST /v2/phone/cancel` 取消，返回 204。开放期间 `phone.presence` 携带 `allowUntil`。保护开启后，未经允许的新手机登录返回 403 `phone_approval_required`。
- `GET /v2/socket` 使用设备 Bearer 令牌升级 WebSocket。主机用 `desktop.status` 上报 `ready`，控制设备通过 `presence` 获取 `online` 和 `lastSeen`。主机通过 `phone.presence` 和 `pc.presence` 分别获取 `linked` 和 `online`。主机刚上线时仅在已绑定控制电脑的情况下发送 `pc.presence`，后续登录、断开和退出会更新对应角色的状态。
- `request` 和 `response` 包含 `id` 和不透明的 `box`。为兼容旧版，来自手机和控制电脑的请求都由中继填写 `phoneId`，值为发起设备的内部 ID。主机响应必须带回同一个 `phoneId`。中继按设备 ID 和请求 ID 匹配响应，按 `phoneId` 定向转发可选的 `event`。
- `POST /v2/forget` 仅允许已配对的主机或手机使用设备 Bearer 令牌解除整组配对，返回 HTTP 204。控制电脑调用返回 403。被撤销的连接会收到关闭码 `4401`，被撤销的令牌再次使用时返回 HTTP 401。

断开主机后，中继立即拒绝后续请求，也会通知仍等待结果的控制设备。正常断开会立刻更新在线状态。遇到无关闭信号的网络故障，WebSocket 心跳在约 15 秒内发现异常。断线前已转发的操作由 DSH 记账，控制设备重连后可以刷新会话确认实际结果。

### 控制电脑授权

1. 控制电脑登录时附带 `"approvalRequired": true`，防止只支持直接登录的旧中继签发授权。本版中继始终要求批准。主机必须在线并通过 `desktop.status` 声明 `pcApproval: true`。中继返回 202 和 `ticket`、`requestId`、`code`、`expiresAt`、`desktopId`。主机离线或未支持审批时返回 409 `desktop_offline`，已有申请时返回 409 `pc_pending`。
2. 中继将含 `requestId`、`deviceName`、`code`、`expiresAt` 的 `pc.approval` 发给主机。主机使用设备令牌调用 `POST /v2/pc/decision`，提交 `requestId` 和 `decision`（`approve` 或 `reject`），成功返回 204。校验码仅用于人工比对，领用凭据为申请者持有的保密票据。
3. 申请者使用 `ticket` 作 Bearer 轮询 `POST /v2/pc/claim`。待批准返回 202，拒绝、取消、已领取或过期返回 410，批准后首次领取返回 200 及 `token`、`refreshToken`、`expiresAt`、`desktopId`。也可用同一票据调用 `POST /v2/pc/cancel` 取消申请。主机重连时会收到尚待审批的申请，中继重启会清除未领取的申请和临时手机许可。
4. 访问令牌有效 15 分钟。仅允许将它用于 `/v2/socket` 和 `POST /v2/logout`。用 `refreshToken` 作 Bearer 调用 `POST /v2/pc/refresh` 可获得新的 `token`、`expiresAt`、`desktopId`。刷新令牌持续 90 天未使用即失效，成功续期会重置期限。中继仅持久化两种令牌的摘要。续期后旧访问令牌无法新建连接，原连接可保留到原期限，届时关闭码为 `4403`。
5. 主机从 `pc.presence` 获取 `pcId` 和 `deviceName`，可使用主机设备令牌向 `POST /v2/pc/revoke` 提交 `pcId` 以撤销当前授权。设备已替换时返回 409 `pc_changed`。控制电脑使用自己的访问令牌或刷新令牌调用 `POST /v2/logout` 退出。成功均返回 204。

## 旧版本迁移

启用电脑互连前，先升级中继并保留原有 `state.json`，更新反向代理以转发 `POST /v2/logout`、上述 `/v2/pc/` 和 `/v2/phone/` 接口以及主机登录请求头，再升级两台电脑的插件。仓库内对应脚本为 `deployment/install-relay.sh` 和 `deployment/install-edge.sh`。向新增路由发送不带令牌的 POST 请求应返回 401。

主机和手机原有授权可继续使用。存量主机第一次上报 `pcApproval: true` 时会为当前连接永久开启保护，此后旧插件登录也不会关闭保护。尚未启用保护的旧主机仍允许原有手机登录流程，无法批准控制电脑。早期未经过审批的控制电脑令牌无法继续使用，需重新申请。回退到旧中继会失去这些授权限制。

旧版 `/v1/pair`、`/v1/socket` 和 `/v1/unpair` 默认可用，便于逐步升级。将服务环境变量 `DSH_RELAY_DISABLE_LEGACY=1` 应用到运行中的中继进程，可停用旧配对和旧设备登录。已签发的桌面管理令牌仍可用于 v2 设置。切换时，两端应升级到支持共用 ID 和密码的版本并完成一次 v2 登录。

## 本机验证电脑互连

在完整仓库的 `relay/` 目录执行 `go test -tags integration -count=1 ./...`，需要 Node.js 22+ 和 Go 1.26+。测试使用临时证书、授权和本机 HTTPS/WSS 中继。默认启动两个独立的插件实例，模拟主机的会话接口以验证工作区、创建、续接、长消息、离线和授权恢复。

若已安装 DSH Desktop 0.3，可在运行测试前将环境变量 `DSH_TEST_DESKTOP` 设为其可执行文件的绝对路径。这样控制端会通过真实 DSH 的本地接口操作，最后再启动另一份隔离的 DSH 实例作为主机，验证会话与工作区读取。测试不使用个人配置和生产中继。
