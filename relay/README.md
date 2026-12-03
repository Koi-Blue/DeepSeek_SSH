# DSH 跨网中继

Windows 插件和 Android 都与中继建立出站 WSS 连接。两端用同一组连接 ID 和密码登录。中继保存匹配关系、加盐的身份验证派生值及设备令牌摘要。会话、任务和文件留在运行 DSH 的电脑上，内容加密密钥由两端各自派生并保存。在线状态和待返回的请求 ID 存在内存中。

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

## 设置桌面与手机连接

启用邀请管理后，在中继的 `/dsh-relay/admin` 登录，为用户创建带有效期和领取额度的邀请。在邀请列表打开单条管理页，可再次复制链接、修改名称、到期时间及领取额度，或关闭邀请。删除会移除该邀请记录并使链接失效，已领取的桌面授权继续有效。旧版只保存了链接摘要，可粘贴原链接恢复管理页的复制功能，也可重新生成并替换该链接。

用户在 Windows 浏览器打开链接并下载 `desktop.json`，将它放到 `%LOCALAPPDATA%\DeepSeek_SSH\desktop.json`。新领取的文件供新安装的插件使用。它包含中继 HTTPS 地址和独立的桌面令牌，应当作为凭据保管。

邀请管理需要同时配置三个服务环境变量。`DSH_RELAY_WEB_ORIGIN` 为公开的 HTTPS 源地址，末尾省略斜杠。`DSH_RELAY_ADMIN_PASSWORD_SHA256` 为高强度随机管理密码的 SHA-256 十六进制摘要。`DSH_RELAY_WEB_KEY` 为 32 字节随机值的无填充 base64url 表示，重启与升级后应继续使用同一个值。反向代理应避免记录邀请 URL。仓库中的 `deployment/Invoke-RelayServer.ps1 -Mode deploy -EnableInvites` 会设置这些变量，并用 Windows DPAPI 保存管理密码。

也可用命令行签发桌面令牌。系统服务与管理命令使用同一个 `DSH_RELAY_STATE` 路径。把 `desktopToken` 配置到 Windows 插件设置，输出文件应放在私有目录并安全转移。已有部署令牌可以继续使用。

```sh
export DSH_RELAY_STATE=/var/lib/dsh-relay/state.json
dsh-relay provision --username office --output /path/to/private/account.json
dsh-relay devices
dsh-relay revoke --phone-id PHONE_ID
```

先在 Windows 插件输入自选 ID 和密码，再在 Android 输入相同的中继地址、ID 和密码。每个 ID 对应一台桌面和一部手机。普通掉线、重连和重启后保留配对。同一端重新输入相同凭据时更新本端令牌，另一端的授权依然有效。任意一端执行「忘记设备」会撤销双方令牌，释放连接 ID。桌面需先重新设置，手机再登录。手机遗失时，管理员可通过 `devices` 和 `revoke --phone-id PHONE_ID` 撤销整组 v2 授权。

## 协议

- `GET /healthz` 用于部署和健康检查。
- `POST /v2/login` 接收 JSON 的 `role`、`id`、`passwordProof` 和 `deviceName`，返回 `token` 和 `desktopId`。桌面请求带上作为 Bearer 的管理令牌，手机请求直接凭匹配 ID 与身份验证派生值登录。
- `GET /v2/socket` 使用设备 Bearer 令牌升级 WebSocket。桌面用 `desktop.status` 上报 `ready`，手机通过 `presence` 获取 `online` 和 `lastSeen`。桌面接收 `phone.presence`，其中包含 `linked` 和 `online`。
- `request` 和 `response` 包含 `id` 和不透明的 `box`；转发到桌面的信封由中继填写 `phoneId`。桌面响应必须带回同一个 `phoneId`。可选的 `event` 同样由 `phoneId` 定向转发。
- `POST /v2/forget` 使用任一端的设备 Bearer 令牌解除配对，返回 HTTP 204。当前连接会收到关闭码 `4401`，被撤销的令牌再次使用时返回 HTTP 401。

断开桌面后，中继立即拒绝后续请求，也会通知仍等待结果的手机。正常断开会立刻更新在线状态。遇到无关闭信号的网络故障，WebSocket 心跳在约 15 秒内发现异常。断线前已转发的操作由 DSH 记账，手机重连后可以刷新会话确认实际结果。

## 旧版本迁移

旧版 `/v1/pair`、`/v1/socket` 和 `/v1/unpair` 默认可用，便于逐步升级。将服务环境变量 `DSH_RELAY_DISABLE_LEGACY=1` 应用到运行中的中继进程，可停用旧配对和旧设备登录。已签发的桌面管理令牌仍可用于 v2 设置。切换时，两端应升级到支持共用 ID 和密码的版本并完成一次 v2 登录。
