package main

import (
	"crypto/sha256"
	"encoding/base64"
	"html/template"
)

type invitePageData struct {
	Error        string
	CSRF         string
	Claim        string
	Notice       string
	InviteURL    string
	ExpiresInput string
	Invite       inviteListRow
	Invitations  []inviteListRow
	CanEdit      bool
	CanRotate    bool
	CanRestore   bool
	Available    bool
	Expires      string
	Remaining    int
	RelayURL     string
	Label        string
	Hours        int
	Limit        int
}

type inviteListRow struct {
	ID       string
	Label    string
	Expires  string
	Status   string
	Used     int
	Limit    int
	CanClose bool
}

func inviteCSPHash(content string) string {
	digest := sha256.Sum256([]byte(content))
	return "'sha256-" + base64.StdEncoding.EncodeToString(digest[:]) + "'"
}

var inviteStyleCSP = inviteCSPHash(inviteCSS)
var inviteScriptCSP = inviteCSPHash(inviteCopyScript)

var inviteTemplates = template.Must(template.New("invites").Parse(inviteHTML))

const inviteCSS = `
:root {
  color-scheme: light;
  --ink: #192921;
  --muted: #516259;
  --accent: #19543e;
  --accent-hover: #103b2a;
  --line: #d9e2db;
  --paper: #fff;
  --surface: #f4f7f3;
  font-family: system-ui, "Microsoft YaHei", "PingFang SC", sans-serif;
  line-height: 1.55;
}
* { box-sizing: border-box; }
body { margin: 0; color: var(--ink); background: var(--surface); }
.wrap { width: min(100% - 40px, 1060px); margin-inline: auto; }
.top { border-bottom: 1px solid var(--line); background: var(--paper); }
.top .wrap { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 64px; }
.brand { font-size: .95rem; font-weight: 720; letter-spacing: .02em; }
a.brand { color: inherit; text-decoration: none; }
main { padding-block: clamp(30px, 6vw, 60px) 64px; }
.detail { max-width: 760px; }
.compact { max-width: 560px; }
.narrow { max-width: 430px; }
.heading { margin-bottom: 24px; }
.heading .status { margin-top: 10px; }
.heading h1 { overflow-wrap: anywhere; }
.back { display: inline-block; margin-bottom: 14px; color: var(--accent); font-weight: 650; text-decoration-thickness: 1px; text-underline-offset: 3px; }
h1, h2, p { margin: 0; }
h1 { font-size: clamp(1.8rem, 4vw, 2.55rem); line-height: 1.2; letter-spacing: -.035em; font-weight: 730; }
h2 { font-size: 1.12rem; line-height: 1.35; font-weight: 680; }
.lede { max-width: 54ch; margin-top: 10px; color: var(--muted); }
.panel { min-width: 0; padding: clamp(18px, 3vw, 26px); border: 1px solid var(--line); border-radius: 16px; background: var(--paper); }
.grid { display: grid; grid-template-columns: minmax(250px, .8fr) minmax(0, 1.6fr); gap: 20px; align-items: start; }
.stack { display: grid; gap: 15px; }
.sections { display: grid; gap: 16px; }
.field { display: grid; gap: 7px; min-width: 0; }
.field label { font-size: .9rem; font-weight: 620; }
.numbers { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
input, textarea, button { font: inherit; }
input, textarea { width: 100%; min-width: 0; padding: 10px 12px; border: 1px solid #aab9af; border-radius: 8px; background: var(--paper); color: var(--ink); }
textarea { resize: vertical; overflow-wrap: anywhere; }
:focus-visible { outline: 2px solid #257650; outline-offset: 3px; }
button, .button { display: inline-flex; align-items: center; justify-content: center; min-height: 42px; padding: 8px 15px; border: 1px solid transparent; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; font-weight: 650; text-decoration: none; }
button:hover, .button:hover { background: var(--accent-hover); }
button[hidden] { display: none; }
.secondary { border-color: var(--line); background: var(--paper); color: var(--ink); }
.secondary:hover { background: var(--surface); }
.danger { background: #ab352b; }
.danger:hover { background: #842720; }
.danger-link { border-color: #e6c0bb; background: var(--paper); color: #982f25; }
.danger-link:hover { background: #fff2ef; }
.small { min-height: 34px; padding: 5px 10px; font-size: .85rem; white-space: nowrap; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
td .actions { flex-wrap: nowrap; }
.copy-feedback { color: var(--accent); font-size: .9rem; }
.options { border-top: 1px solid var(--line); padding-top: 10px; }
.options summary { width: fit-content; color: var(--accent); cursor: pointer; font-weight: 650; }
.options form { margin-top: 12px; }
.hint, .empty, .properties { color: var(--muted); font-size: .9rem; }
.hint { margin-top: 8px; }
.empty { padding-block: 5px; }
.feedback { margin-bottom: 18px; padding: 14px 16px; border: 1px solid #b6d1be; border-radius: 12px; background: #e9f3eb; }
.feedback.error { border-color: #e6b9b1; background: #fff2ef; color: #812d20; }
.records { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: .86rem; }
th, td { padding: 12px 8px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 620; }
th:first-child, td:first-child { padding-left: 0; }
th:last-child, td:last-child { padding-right: 0; }
tbody tr:last-child td { border-bottom: 0; }
.row-label { min-width: 88px; font-weight: 620; overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
.status { display: inline-block; padding: 2px 7px; border-radius: 6px; background: var(--surface); color: var(--muted); }
.status[data-active="true"] { background: #e9f3eb; color: var(--accent-hover); }
.steps { margin: 0; padding-left: 1.4em; }
.steps li + li { margin-top: 9px; }
code { padding: 2px 4px; border-radius: 4px; background: var(--surface); overflow-wrap: anywhere; font-size: .9em; }
.properties { display: flex; flex-wrap: wrap; gap: 7px 18px; margin: 0; }
.properties div { display: flex; gap: 7px; }
.properties dd { margin: 0; font-weight: 650; color: var(--ink); }
@media (max-width: 790px) { .grid { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 420px) { .wrap { width: calc(100% - 28px); } .top .wrap { min-height: 56px; } }
`

const inviteHTML = `
{{define "head"}}<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{.}} · DSH 远程接力</title>
  <style>` + inviteCSS + `</style>
</head>
<body>{{end}}

{{define "end"}}</body></html>{{end}}
{{define "brand"}}<header class="top"><div class="wrap"><span class="brand">DSH · 远程接力</span></div></header>{{end}}
{{define "error"}}{{if .Error}}<p class="feedback error" role="alert">{{.Error}}</p>{{end}}{{end}}
{{define "notice"}}{{if .Notice}}<p class="feedback" role="status">{{.Notice}}</p>{{end}}{{end}}
{{define "admin-header"}}<header class="top"><div class="wrap">
  <a class="brand" href="` + inviteAdminPath + `">DSH · 远程接力</a>
  <form action="` + inviteAdminPath + `/logout" method="post">
    <input type="hidden" name="csrf" value="{{.CSRF}}"><button class="secondary small" type="submit">退出</button>
  </form>
</div></header>{{end}}

{{define "login"}}
{{template "head" "管理员登录"}}
{{template "brand"}}
<main class="wrap narrow">
  <div class="heading"><h1>管理员登录</h1><p class="lede">登录中继后创建和管理桌面邀请。</p></div>
  {{template "error" .}}
  <form class="panel stack" action="` + inviteAdminPath + `/login" method="post">
    <input type="hidden" name="csrf" value="{{.CSRF}}">
    <div class="field">
      <label for="password">管理员密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
    </div>
    <button type="submit">登录</button>
  </form>
</main>
{{template "end"}}
{{end}}

{{define "admin"}}
{{template "head" "桌面邀请"}}
{{template "admin-header" .}}
<main class="wrap">
  <div class="heading"><h1>桌面邀请</h1><p class="lede">创建邀请链接，让用户自行下载 DSH 桌面配置。</p></div>
  {{template "error" .}}
  {{template "notice" .}}
  <div class="grid">
    <section class="panel stack" aria-labelledby="create-title">
      <h2 id="create-title">创建邀请</h2>
      <form class="stack" action="` + inviteAdminPath + `/invites" method="post">
        <input type="hidden" name="csrf" value="{{.CSRF}}">
        <div class="field"><label for="label">名称</label><input id="label" name="label" maxlength="80" value="{{.Label}}" autocomplete="off" required></div>
        <div class="numbers">
          <div class="field"><label for="hours">有效期（小时）</label><input id="hours" name="hours" type="number" min="1" max="720" step="1" value="{{if .Hours}}{{.Hours}}{{else}}168{{end}}" required></div>
          <div class="field"><label for="limit">领取上限</label><input id="limit" name="limit" type="number" min="1" max="50" step="1" value="{{if .Limit}}{{.Limit}}{{else}}1{{end}}" required></div>
        </div>
        <button type="submit">生成邀请链接</button>
      </form>
    </section>
    <section class="panel stack" aria-labelledby="records-title">
      <h2 id="records-title">邀请记录</h2>
      {{if .Invitations}}
      <div class="records" role="region" aria-labelledby="records-title" tabindex="0">
        <table>
          <thead><tr><th scope="col">名称</th><th scope="col">领取数</th><th scope="col">到期时间</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>{{range .Invitations}}<tr>
            <td class="row-label">{{.Label}}</td>
            <td class="nowrap">{{.Used}} / {{.Limit}}</td>
            <td>{{.Expires}}</td>
            <td class="nowrap"><span class="status" data-active="{{eq .Status "可领取"}}">{{.Status}}</span></td>
            <td><div class="actions">
              <a class="button secondary small" href="` + inviteAdminPath + `/invites/{{.ID}}" aria-label="管理邀请 {{.Label}}">管理</a>
              <a class="button danger-link small" href="` + inviteAdminPath + `/invites/{{.ID}}/delete" aria-label="删除邀请 {{.Label}}">删除</a>
            </div></td>
          </tr>{{end}}</tbody>
        </table>
      </div>
      {{else}}<p class="empty">暂无邀请记录。</p>{{end}}
    </section>
  </div>
</main>
{{template "end"}}
{{end}}

{{define "invite-detail"}}
{{template "head" "管理邀请"}}
{{template "admin-header" .}}
<main class="wrap detail">
  <div class="heading">
    <a class="back" href="` + inviteAdminPath + `">返回邀请列表</a>
    <h1>{{.Invite.Label}}</h1>
    <span class="status" data-active="{{eq .Invite.Status "可领取"}}">{{.Invite.Status}}</span>
  </div>
  {{template "error" .}}
  {{template "notice" .}}
  <div class="sections">
    <section class="panel stack" aria-labelledby="link-title">
      <h2 id="link-title">邀请链接</h2>
      <dl class="properties">
        <div><dt>已领取</dt><dd>{{.Invite.Used}} / {{.Invite.Limit}}</dd></div>
        <div><dt>到期时间</dt><dd>{{.Invite.Expires}}（北京时间）</dd></div>
      </dl>
      {{if .InviteURL}}
      <textarea id="invite-url" rows="2" aria-labelledby="link-title" readonly spellcheck="false">{{.InviteURL}}</textarea>
      <div class="actions">
        <button id="copy-invite" type="button" hidden>复制链接</button>
        <span id="copy-feedback" class="copy-feedback" role="status"></span>
      </div>
      {{else if .CanRestore}}
      <p class="hint">早期创建的邀请只保存了校验信息。粘贴手中的原链接即可恢复复制功能，也可重新生成链接。</p>
      <form class="stack" action="` + inviteAdminPath + `/invites/{{.Invite.ID}}/restore" method="post">
        <input type="hidden" name="csrf" value="{{.CSRF}}">
        <div class="field"><label for="original-url">原邀请链接</label><input id="original-url" name="original_url" type="url" maxlength="1024" autocomplete="off" spellcheck="false" required></div>
        <div class="actions"><button class="secondary" type="submit">保存原链接</button></div>
      </form>
      {{end}}
    </section>
    {{if .CanEdit}}
    <section class="panel stack" aria-labelledby="edit-title">
      <h2 id="edit-title">邀请设置</h2>
      <form class="stack" action="` + inviteAdminPath + `/invites/{{.Invite.ID}}" method="post">
        <input type="hidden" name="csrf" value="{{.CSRF}}">
        <div class="field"><label for="label">名称</label><input id="label" name="label" maxlength="80" value="{{.Invite.Label}}" autocomplete="off" required></div>
        <div class="numbers">
          <div class="field"><label for="expiry">到期时间（北京时间）</label><input id="expiry" name="expiry" type="datetime-local" value="{{.ExpiresInput}}" required></div>
          <div class="field"><label for="limit">领取上限</label><input id="limit" name="limit" type="number" min="{{if .Invite.Used}}{{.Invite.Used}}{{else}}1{{end}}" max="50" step="1" value="{{.Invite.Limit}}" required></div>
        </div>
        <div class="actions"><button type="submit">保存设置</button></div>
      </form>
    </section>
    {{end}}
    <section class="panel stack" aria-labelledby="actions-title">
      <h2 id="actions-title">链接操作</h2>
      {{if .CanRotate}}
      <details class="options">
        <summary>重新生成链接</summary>
        <p class="hint">原链接会立即失效，请将新链接发给用户。</p>
        <form action="` + inviteAdminPath + `/invites/{{.Invite.ID}}/rotate" method="post">
          <input type="hidden" name="csrf" value="{{.CSRF}}"><button class="secondary" type="submit">确认重新生成</button>
        </form>
      </details>
      {{end}}
      {{if .Invite.CanClose}}
      <details class="options">
        <summary>关闭邀请</summary>
        <p class="hint">关闭后停止新领取。邀请记录仍可在列表中查看。</p>
        <form action="` + inviteAdminPath + `/invites/{{.Invite.ID}}/close" method="post">
          <input type="hidden" name="csrf" value="{{.CSRF}}"><button class="secondary" type="submit">确认关闭</button>
        </form>
      </details>
      {{end}}
      <div class="actions"><a class="button danger-link" href="` + inviteAdminPath + `/invites/{{.Invite.ID}}/delete">删除邀请</a></div>
    </section>
  </div>
</main>
{{if .InviteURL}}<script>` + inviteCopyScript + `</script>{{end}}
{{template "end"}}
{{end}}

{{define "invite-delete"}}
{{template "head" "删除邀请"}}
{{template "admin-header" .}}
<main class="wrap compact">
  <div class="heading">
    <a class="back" href="` + inviteAdminPath + `/invites/{{.Invite.ID}}">返回邀请详情</a>
    <h1>删除邀请</h1>
  </div>
  {{template "error" .}}
  <section class="panel stack" aria-label="确认删除">
    <p>删除「<strong>{{.Invite.Label}}</strong>」会移除这条记录并使链接失效。此前领取的桌面配置可以继续使用。</p>
    <form class="actions" action="` + inviteAdminPath + `/invites/{{.Invite.ID}}/delete" method="post">
      <input type="hidden" name="csrf" value="{{.CSRF}}">
      <a class="button secondary" href="` + inviteAdminPath + `/invites/{{.Invite.ID}}">取消</a>
      <button class="danger" type="submit">确认删除</button>
    </form>
  </section>
</main>
{{template "end"}}
{{end}}

{{define "redeem"}}
{{template "head" "下载桌面配置"}}
{{template "brand"}}
<main class="wrap compact">
  <div class="heading"><h1>下载桌面配置</h1><p class="lede">在运行 DSH 会话的主机上领取配置。用来访问它的另一台电脑或手机只需要连接 ID 和密码。</p></div>
  {{template "error" .}}
  {{if .Available}}
  <section class="panel stack" aria-labelledby="install-title">
    <h2 id="install-title">配置 Windows 或 Linux 主机</h2>
    <ol class="steps">
      <li>下载 <code>desktop.json</code>。Windows 用户将文件保存到 <code>%LOCALAPPDATA%\DeepSeek_SSH\desktop.json</code>。Linux 用户保存到 <code>~/.deepseek-ssh/desktop.json</code>，目录权限设为 700，文件权限设为 600。如目录不存在，请先创建。</li>
      <li>在主机的 DSH「远程接力」插件中选择「共享本机」，输入你自己的 ID 和至少 12 个字符的密码，点击「登录并保存」。</li>
      <li>在另一台电脑选择「连接其他电脑」，输入同一组 ID 和密码，核对两台电脑的六位校验码后在主机批准。手机新登录时，先在主机点击「允许手机登录」，再在安卓应用中登录。两种操作均需在 3 分钟内完成。{{if .RelayURL}}中继地址为 <code>{{.RelayURL}}</code>。{{end}}</li>
    </ol>
    <dl class="properties">
      <div><dt>剩余名额</dt><dd>{{.Remaining}}</dd></div>
      <div><dt>到期时间</dt><dd>{{.Expires}}</dd></div>
    </dl>
    <form method="post">
      <input type="hidden" name="claim" value="{{.Claim}}">
      <button type="submit">下载 desktop.json</button>
    </form>
    <p class="hint">每次领取会使用一个名额。配置文件包含桌面部署令牌，请妥善保管。已配对的电脑请保留原配置。</p>
  </section>
  {{end}}
</main>
{{template "end"}}
{{end}}
`

const inviteCopyScript = `
const copyButton = document.getElementById('copy-invite');
const inviteURL = document.getElementById('invite-url');
const feedback = document.getElementById('copy-feedback');
copyButton.hidden = false;
copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(inviteURL.value);
    feedback.textContent = '链接已复制';
  } catch {
    inviteURL.focus();
    inviteURL.select();
    feedback.textContent = '链接已选中，请手动复制';
  }
});
`
