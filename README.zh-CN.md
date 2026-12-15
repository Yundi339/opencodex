[English](README.md) | **简体中文**

# opencodex — skyhua 的加固分支

基于 **opencodex**（MIT）的分支。上游：<https://github.com/lidge-jun/opencodex>。
镜像：[GitHub](https://github.com/skyhua0224/opencodex) · [Gitea](https://gitea.sky-hua.xyz:24443/skyhua/opencodex)。
版本号自带上游基线（`<基线>-skyhua.<序号>`），基线直接从版本号读，文档里不写死，免得更新一次就过时。

跟随上游版本更新，并针对长时间的 Codex 会话，补充了会话路由、中继额度和更新方面的行为。
每项改动的实测依据，以及怎么迁移到新的上游版本，见 [FORK-NOTES.md](FORK-NOTES.md)（英文）。

## 这个分支多了什么

其余都是上游 opencodex 的行为。

- **总被拒绝的会话会换一条路走**。某个会话收到过载答复后，代理会丢掉它的路由线索（`x-codex-window-id`、
  `x-codex-turn-state`），让后端重新分配。10 分钟内过载 6 次，这个会话就改用 HTTP，先 30 分钟，再次触发依次是
  1 小时、2 小时。其他会话不受影响；路由重置的状态重启后还在。
- **官方后端过载时先等，不直接报错**。还没有任何输出就被拒绝的请求，会在 1.5 秒、4 秒后各重发一次，
  之后按 5 / 12 / 25 / 45 秒继续重试。夹在 200 响应里的拒绝、没有输出就断开的 WebSocket 也按这个办法处理。
  一旦开始有输出，或者后端明确说不能重放，就不再重发。
- **反复断开的线路会先歇一会儿**。官方 WebSocket 连续多次没有答复就断开时，官方流量暂时改走 HTTP，过后再试。
- **Combo 会继续往下走**。一个目标没反应或被拒绝，不再直接结束这一轮。持续过载的供应商会停用 10 分钟到 24 小时，
  探针答错的目标隔离 30 分钟；全部失败时返回带 `Retry-After` 的 `503`，让 Codex 自己重试。
- **能发现复读**。回复反复输出同一段文字或同一个工具调用时会被截断，产生它的目标往后排两分钟。
- **会记录悄悄的替换**。后端换了模型、降了服务等级或响应异常慢时，代理会写进本地日志。
- **中继额度可以影响路由**。有些中继只在网页面板上显示额度。把它导出到 `~/.opencodex/provider-quota.json`，
  控制台就会和其他额度一起显示，Combo 也会跳过额度用完的供应商。
- **主账号在外部重置后能自动解锁**。在 ChatGPT 里用掉一次重置后，代理会重新读取额度并解除锁定，不用等到窗口结束。
- **可以关掉官方 WebSocket**。设置 `provider.openai.upstreamWebsocket = false`，这部分流量就走 HTTP。
- **跨轮复用 WebSocket 默认关闭**。设置 `OCX_WS_CROSS_TURN_REUSE=1` 后，同一会话的下一轮会沿用原来的连接；
  复用开始失败时自动改用新连接。
- **Antigravity 模型列表只留三个**：`gemini-4-hydrogen`、`gemini-4-carbon`、`gemini-3.8-flash`。
- **只从本仓库更新**。`ocx update` 和控制台安装的都是这里发布的安装包，不会装回上游的 npm 包。

## 安装

装的就是本仓库自己发布的 release，一条命令就够：

```bash
npm install -g https://github.com/skyhua0224/opencodex/releases/latest/download/opencodex-skyhua.tgz
ocx setup
ocx start
```

这个地址是「最新一个 release 的 tarball」：`releases/latest/download` 和 `ocx update` 走的是同一条通道（不取预发布版），每次发版都会在 `opencodex-<版本>.tgz` 之外，再用这个不带版本号的名字附一份。tarball 自带 Bun 运行时，机器上除了 `npm`/Node 不需要别的东西；包名沿用上游的 scope（`@bitkyc08/opencodex`），所以命令里写的是文件地址而不是包名。

想钉死具体某一版，就从 Releases 页抄 tag，资产名是 `opencodex-<版本>.tgz`：

```bash
npm install -g https://github.com/skyhua0224/opencodex/releases/download/v<版本>/opencodex-<版本>.tgz
```

已经装过的机器更新走同一批 release：`ocx update`（`--tag preview` 跟随预发布版）；以后要发到自己的 npm scope 或者换源，用环境变量 `OCX_UPDATE_SPEC` 覆盖即可，不用改代码。卸载：`ocx uninstall`，然后 `npm uninstall -g @bitkyc08/opencodex`。

要在本仓库上改代码，就 clone 下来装，之后 `git pull` 完重跑一次 `npm install -g .`：

```bash
git clone https://github.com/skyhua0224/opencodex.git
cd opencodex
npm install -g .        # 或者 bun install -g .
ocx setup
ocx start
```

Node 18+ 就行，Bun 是 npm 装依赖时自带的，Windows 也不用 WSL。三个系统官方都支持：macOS（launchd）、Linux（systemd 用户服务）、Windows（任务计划程序，或者 `--native` 走 WinSW 原生服务）。

自测（需要 bun）：

```bash
bun test/thread-affinity-selftest.ts
bun test/codex-ws-cross-turn-selftest.ts
bun test/update-install-spec-selftest.ts
```

## 发布

版本号是 `<上游基线>-skyhua.<序号>`，产物名跟着版本走：`v2.100.25-skyhua.1` 对应 `opencodex-2.100.25-skyhua.1.tgz`。打包必须走 `tools/fork-release-pack.sh`，不要用裸 `npm pack`：面板在 `gui/dist`，仓库不跟踪它，脚本会在缺的时候先构建、打完再确认 tarball 里有它，并打印 sha256。其余理由在 [FORK-NOTES.md](FORK-NOTES.md) 第 12 节。

```bash
# 1. 改版本号、提交
$EDITOR package.json                       # "version": "<基线>-skyhua.<序号>"
git commit -am "release: <基线>-skyhua.<序号>"
git push origin HEAD:main && git push github HEAD:main   # 发版后两边的 main 都要指向这一版

# 2. 打包（缺 gui/dist 会先构建；没有面板的 tarball 会被拒绝）
tools/fork-release-pack.sh /tmp/ocx-pack

# 3. 两边打 tag
git tag -a v<基线>-skyhua.<序号> -m "<这次改了什么>"
git push origin v<基线>-skyhua.<序号>         # gitea-lan
git push github v<基线>-skyhua.<序号>         # github

# 4. 发 release，并把 tarball 附上
gh release create v<基线>-skyhua.<序号> -R skyhua0224/opencodex --latest \
  --title "v<基线>-skyhua.<序号>" --notes-file /tmp/notes.md \
  /tmp/ocx-pack/opencodex-<版本>.tgz /tmp/ocx-pack/opencodex-skyhua.tgz
```

四件事少一件都会安静地坏掉：release 必须带上 tarball（`ocx update` 读的就是它的摘要，没附件等于所有已安装的机器都停在原地）；不带版本号的那份别名 `opencodex-skyhua.tgz` 也要一起传（上面那条一键安装走的就是 `releases/latest/download` 找它）；必须是正式版而不是 pre-release（`--latest` 不看 pre-release，`ocx update` 就发现不了）；tarball 里必须有构建好的面板。`tools/fork-release-pack.sh` 会把两份都打出来，并打印要附上的命令。按用户的方式验一遍：

```bash
npm install -g "https://github.com/skyhua0224/opencodex/releases/download/v<版本>/opencodex-<版本>.tgz"
ocx --version                                 # 打印 <版本>
curl -s http://127.0.0.1:10100/ | head -c 15  # 输出 "<!doctype html>" 就说明面板带上了
```

tag 通过 SSH 推到 Gitea 就够了；Gitea 的 release 对象不带 admin token 会回 "Only signed in user is allowed to call APIs"，要么带上 token，要么在 tag 页面点两下。

## 几件要注意的

- 版本号形如 **`<上游基线>-skyhua.<序号>`**，基线就在版本号里；更新走本仓库自己的 release：`ocx update` 取的是这里发布、带打包 tarball 的版本，不会再装回官方版。要换源（比如以后发到自己的 npm scope）在环境里设 `OCX_UPDATE_SPEC` 即可；自己从 clone 装的话，`git pull` 后重跑 `npm install -g .`。
- `src/oauth/google-antigravity.ts` 里那两个 Google 标识是上游自带的（文件注释里写明是 Antigravity 桌面客户端的公开标识，可用环境变量覆盖）。想用自己的就设 `GOOGLE_ANTIGRAVITY_CLIENT_ID` / `GOOGLE_ANTIGRAVITY_CLIENT_SECRET`。仓库里没别的凭据。
- 阈值都是按 2026 年 9 月的实测调的，代码里每处常量都写了为什么，当起点用，别当真理。
- 只在 Linux 上实跑过。代码里没有平台相关的分支、自测也跨平台，但 macOS / Windows 上没跑过测试；哪边出问题先跑上面那几个脚本，能直接分清是改造逻辑还是环境问题。

许可证还是 MIT，保留上游的版权声明，见 [LICENSE](LICENSE)。
