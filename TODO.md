# TODO

## 已完成：插件 id 改为 netease-lx，补充 LX 音源说明（v0.3.0）

- 时间：2026-12-26；Alma 直接修改。
- 改动：`plugin.json` 的 id 从 `netease` 改为 `netease-lx`（避免与官方 `netease` 插件同 id 互相覆盖），版本 0.3.0；README 新增「LX 音源」说明，并把「VIP/版权限制」一类直白表述改成「部分歌曲拿不到可用播放地址」；LX 页面说明、设置项帮助文案、代码注释同步去掉 VIP 字样。
- 本机迁移：旧 `plugins/netease` 移到 `plugins-backup/v0.2.4-to-netease-lx-20261226-1608/plugin-netease`，新装 `plugins/netease-lx`；`plugin-data/netease` 复制到 `plugin-data/netease-lx`（登录态、4 个音源、12 条回退记录保留）；宿主 `settings.json` 的 `source` 与 `session.json` 里队列曲目的 `source`（26 首）改成 `netease-lx`。重启后 `list_sources` 显示 `netease-lx`、已登录、4 个音源与 12 条记录都在。
- 验证：`node --test index.test.mjs` 70 项通过（清单测试改为断言 id 为 `netease-lx` 且不出现 VIP 字样）。

## 已完成：设置里的链接没被导入的修复（v0.2.4）

- 时间：2026-12-26；Alma 直接修改。
- 问题：用户在设置里已经看到 4 个 LX 音源链接，但 LX 音源页面显示「尚未导入音源」。原因：宿主保存设置时只有在插件运行时才调用导出的 setSetting；应用刚重启、插件还没被调用过时只写了 settings.json，插件原来只在首次回退时才懒同步。
- 修复：新增 `lxEnsureSynced()`，设置里有尚未导入的链接时补做一次导入（12 秒预算，同一组链接 60 秒内只重试一次），在 `home()`、`browse({page:"lx"})` 和 `lxTryFallback()` 三处调用；`lxSyncUrls` 增加预算参数。保存设置（setSetting）仍走原来的立即同步。
- 验证：`node --test index.test.mjs` 70 项通过（新增 2 项：未收到 setSetting 时打开 LX 页/首页会自动导入；坏链接只尝试一次并记录错误、首页不报错）。

## 已完成：LX 音源可用性排查与沙箱兼容（v0.2.3）

- 时间：2026-12-26；Alma 直接修改。
- 背景：用户问「找一个可用的音源，我找到的都不可用吗」。用真实网络把 pdone/lx-music-source 全部 18 个脚本逐个导入、对 VIP 歌曲取流并实测返回地址能否下载音频。
- 结果：fish、hyw、xinghai、doubao 4 个对 5 首 VIP 歌曲（不染/唯一/一江水/旧事/童话镇Plus Live）全部成功（HTTP 206 音频，NetEase CDN 或酷我 CDN）；changqing/jiexiang/qdy 返回的地址是 522/404/HTML，huanyin 域名不可达，qingliang 多后端 403/500，feichangdao/suyin/xinglan/helloworld 超时或后端全挂，huibq/yuningxi 自身接口失败，grass 不支持 wy。
- 修复：`lxScriptConsole()` 增加 console.group/groupCollapsed/groupEnd/table/dir/trace/assert/count/time 等方法（Huibq 脚本因 console.group 缺失直接抛错）；脚本大小上限 512KB→2MB（fish 脚本约 600KB，之前 URL 导入被挡），内联导入也套用同一上限。
- 用户设置：应用内 lxSourceUrls 从 jiexiang 换成 fish、hyw、xinghai、doubao 四个 jsDelivr 链接（raw.githubusercontent.com 在本机常 503）；清掉旧 url 记录让插件在首次回退时懒同步导入；备份在 `MyGo Music/plugins-backup/plugin-data-netease-20261226-1500/`。
- 验证：`node --test index.test.mjs` 68 项通过；用真实数据副本跑通懒同步 + 回退（返 回 m801.music.126.net 320k mp3，HTTP 206）。

## 已完成：LX 音源独立侧栏页面（v0.2.2）

- 时间：2026-12-26；Alma 直接修改。
- 问题：用户找不到回退记录页面。原因：入口只是「发现音乐」首页最底部的一张卡片（推荐歌单下面），且宿主在 browse 页面不渲染 `Section.subtitle`，原页面每个 section 只剩一行标题，看起来几乎空白。
- 修复：`plugin.json` 的 `navigation` 增加 `{title:"LX 音源", page:"lx", icon:"star"}`，侧栏直接出现「LX 音源」页；`lxPage()` 改为全部用宿主会渲染的元素：页面 `description`（使用说明）+ `Links` 卡片（已导入音源、导入失败、最近回退，各自带标题与副标题）；新增 `lx:source:<n>`、`lx:error:<n>` 详情页，`lx:attempt:<n>` 改为 `description` 多行文本（失败原因按「；」拆行，避免截断）。首页 LX 卡片保留。
- 验证：`node --test index.test.mjs` 66 项通过（更新 3 项 LX 页面断言，新增 nav 声明测试）。真实数据核对：14:14 用户在应用内的回退已写入 attempts（演员 成功/320k；特别的人、玻璃、我好想你 失败），导入的 qingliang 音源生效。

## 已完成：LX 回退可见性与 VIP 歌曲可播放（v0.2.1）

- 时间：2026-12-26；Alma 直接修改。
- 问题：真实使用中 VIP 歌曲灰色不可点（宿主对 `unavailable` 歌曲不调用 `stream`，所以既播不了也没有任何错误）；回退过程与失败原因不可见；回退超时 10 秒短于脚本内部多源竞速。
- 修复：`toTrack` 在启用 LX 回退（回退开关开着且已配置链接/脚本或已导入音源）时不再把受限歌曲标为 `unavailable`，关闭回退或未配置时保持原样；`lxSourceState` 新增 `attempts`（最近 12 次回退：时间、歌曲、请求音质、成功与否、使用音源、网易云原因、各音源失败原因），`lxRememberAttempt` 在成功/全失败时写入；`home()` 的 LX 入口增加「上次回退成功/失败」，`browse({page:"lx"})` 增加「最近回退」列表，新增 `browse({page:"lx:attempt:<n>"})` 详情页；失败提示改为 `LX 回退失败：<音源与原因>。网易云：<原因>。…详情见「发现音乐 → LX 音源」`；单次音源尝试超时 10s→20s、总回退预算 18s→25s（宿主 stream 调用上限 30s）；版本号显示避免 `vv5`。
- 验证：`node --test index.test.mjs` 65 项通过（新增 VIP 歌曲可点/关闭回退恢复标灰、回退记录与首页/LX 页/详情页展示 2 项，更新 2 项失败消息断言）；用真实网络 + 用户登录态实测：普通歌曲原生取流正常，VIP 歌曲 `不染`(536099160) 搜索返回 `unavailable:false`，回退记录写入并在 LX 页/首页/详情页正确显示。已导入的「非常刀」脚本本身失效（CHKSZ/长青/念心接口 404、星海 503、溯音163 返回结构变为 `data.items[0].url`），需更换可用音源。

## 已完成：LX 音源导入与网易云播放回退（v0.2.0）

- 时间：2026-12-26；Developer（Alma 委派）。
- 需求：在插件设置里导入 LX Music 自定义音源（在线链接或脚本全文），网易云因 VIP/版权限制无法播放时自动回退；回退全失败要给出明确提示且不改变播放队列与进度。
- 实现：`index.js` 新增 LX 协议 v2 的本地沙箱（`on/send/request`、`EVENT_NAMES`、`currentScriptInfo`、`utils.buffer/crypto`），支持 `require('lx')` 与 `globalThis.lx` 两种写法；`setSetting({key,value})` 处理 `lxSourceUrls/lxSourceCode/lxFallbackMode/lxQuality`；`host.storage` 键 `lxSourceState` 保存音源记录与导入错误；`loadStream` 拆成 `nativeStream` + 可选的 `lxTryFallback`（只在 `code:"unavailable"` 或 460/-460 时触发，全失败抛不带 `code` 的普通 Error）；`home()` 与 `browse({page:"lx"})` 增加 LX 入口与详情页。日志只记录音源名/版本/失败原因，不写脚本地址与完整播放地址。
- 清单：`plugin.json` 增加 4 项设置、`permissions.network` 增加 `*`，`plugin.json` 与 `package.json` 版本升到 0.2.0；README 增加「LX 音源回退」章节（用法、协议支持、通配网络权限、无内置音源、安全提示）。
- 验证：`node --check index.js` 通过；`node --test index.test.mjs` 63 项全部通过（原有 47 项语义未变，`setup()` 只新增可选 settings 参数；新增 16 项覆盖正常路径、内联/链接导入、全失败、关闭回退、无效脚本、音质映射、普通网络错误、`globalThis.lx`、`lx.request/utils`、首页与 LX 页）。
- 限制：未在真实 MyGo Music 0.1.27 上跑过真实音源脚本，也未验证真实宿主播放器对新 `headers` 的取值；插件不内置任何音源脚本，`aesEncrypt` 仅支持 AES-ECB，zlib/RSA 明确报错。旧任务条目保留在下方。

## 已完成：取流完成时的会话检查

- 更新时间：2026-11-15 10:03 UTC；Codex（ChatGPT 委派 / Mac mini）。
- 结果：隔离修复index.js中响应已完成、外层调用尚未恢复时退出登录仍返回旧音源的竞态；所有共享请求等待者返回前检查epoch。index.test.mjs增加完成时退出和共享失败清理回归，14项相关检查通过；真实moejs合成回归原版失败、修复版通过。没有真实网络或账号操作，不涉及UA/风控，不声称修复460。
- 发布：准备v0.1.13；只含独立竞态修复，PR26不包含在内。

- [x] 2026-11-07 01:57 +0800 · Codex（ChatGPT 委派 / Mac mini）· 用户授权发布后已推送 93e9a4e 并公开发布 v0.1.1，附 netease-0.1.1.zip；语法检查、17 项测试及包清单核对通过，GitHub 资产 SHA-256 与本地一致。发布链接：https://github.com/sogud/mygo-music-netease/releases/tag/v0.1.1 。未操作 issues，汽水保持暂停；本机已安装的 local.2 与发布版功能代码一致，-460 仍仅缓解。

- [x] 2026-11-07 01:54 +0800 · Codex（ChatGPT 委派 / Mac mini）· 修复发现页六个入口未提供 imageUrl 的问题：使用公开推荐歌单封面配图，漫游列表可独立加载封面；更新 index.js、现有异步测试及版本清单。已安装 local.2 到正式 MyGo Music 0.1.6，实际窗口确认六张封面显示，原登录数据保留；访客 moejs 与相关测试通过。按用户“发一版本”准备 0.1.1，远端 main 无新增差异。

- [x] 2026-11-07 01:48 +0800 · Codex（ChatGPT 委派 / Mac mini）· 按“安装下”将 `plugin.json` 标为 `0.1.1-local.1`，备份旧代码至 `tmp/mygo-music-verification/netease-before-local-fix.zip`，安装 5 个发布文件到 `~/Library/Application Support/MyGo Music/plugins/netease/`；逐文件确认与源码相同，plugin-data 文件元数据未改变。重启正式 MyGo Music 0.1.6，窗口确认新导航及首页入口可见、已有登录和歌单保留；已安装代码在隔离访客 moejs 中返回 24 个公开歌单，3 种漫游与全部私人页面登录门控通过。未操作个人推荐或播放；-460 仍仅缓解。未安装汽水、提交、推送或发布。

- [x] 2026-11-07 01:45 +0800 · Codex（ChatGPT 委派 / Mac mini）· 补查 #1：旧 Go 客户端与插件使用相同 player/url/v1 接口及音质参数；访客探针中 413829859（详情 st=0/pl=320000）在原版和修复版均恢复完整 MP3；1855204126（st=-200/pl=0）首次 HTTP 200/code=-460，一次延迟重试后返回音频 code=404/无 URL，插件正确拒绝播放。证实 -460 可为暂时拒绝，尚不能确定服务端具体触发规则或宣称根治。探针 `tmp/mygo-music-verification/netease-460-probe.mjs` 仅使用内存访客状态、输出允许的错误和权限字段。补验 #2 真实 moejs：首页 3 个推荐入口、3 种漫游、24 个公开歌单；日推/雷达/个性化歌单及全部 3 种漫游的访客登录门控通过。未改生产代码、读取真实凭据或推送发布；已登录内容仍待用户扫码验收。

- [x] 2026-11-07 01:39 +0800 · Codex（ChatGPT 委派 / Mac mini）· 按更正后的任务修复 `index.js`、`index.test.mjs`、`plugin.json`，同步 README 和许可参考：#3 保留缺失详情占位，#4 同步清除过期持久会话；两项原版回归失败、修复版通过。#2 加入每日推荐、私人雷达、个性化歌单和 DEFAULT/FAMILIAR/EXPLORE 漫游。语法检查与 17 项测试通过；真实 moejs 菜单、三种漫游声明及访客登录门控通过。保留原有 TODO 改动，未提交、推送、发布、安装或操作 issues；汽水仍暂停。
- [ ] 2026-11-07 01:39 +0800 · Codex（ChatGPT 委派 / Mac mini）· #1 已复现服务端 -460，新增同账号同音质的一次延迟重试、并发请求合并及持续拒绝提示；真实 moejs 中歌曲 3431158072 返回 MP3，413829859 重试后仍被拒绝，不能标为彻底解决。#2 已用网易云公开响应确认私人雷达入口 3136952023，但日推/雷达/漫游的已登录个性化内容仍待账号验收；未读取真实凭据。验证工具及原版回归对照留在 `tmp/mygo-music-verification/verify_netease_revision.go`、`netease-regression-baseline.test.mjs`。

- [x] 2026-11-07 01:25 +0800 - Codex (ChatGPT delegation / Mac mini): Read-only review of published commit 302aaf4 and host pagination; existing 8 tests passed. Created nonduplicate issues #3 (missing details desynchronize pagination) and #4 (server cookie deletion leaves persisted session). Both explicitly distinguish static evidence from live-account verification. Source/test files unchanged; Qishui remains paused. Links: https://github.com/sogud/mygo-music-netease/issues/3 and https://github.com/sogud/mygo-music-netease/issues/4.

- [x] 2026-11-06 22:54 +08:00 · Codex（ChatGPT / Mac mini）· 为公开仓库 `sogud/mygo-music-netease` 添加 `mygo-music-plugin` 话题；GitHub API 已确认话题和 PUBLIC 状态，插件目录收录尚未确认。

- [x] 2026-11-06 14:53 UTC · Codex（ChatGPT 委派 / Mac mini）· 按用户后续要求公开发布 `sogud/mygo-music-netease` 与 `v0.1.0` ZIP；按用户要求简化 `README.md` 和 Release 说明，移除“来源与限制”章节。保留许可证及独立署名文件。

- [x] 2026-11-06 14:47 UTC · Codex（ChatGPT 委派 / Mac mini）· 新增 `index.js`、`plugin.json`，移植搜索、歌单、歌词、扫码登录、喜欢列表及授权播放；新增 `index.test.mjs`、`pack.py`、README、AGPL 许可和来源说明。8 项测试及上游 `internal/plugin` 测试通过；真实 moejs 验证四类搜索、24 推荐歌单、65 榜单、59 首歌单、歌词、专辑、歌手 50 首/30 专辑、扫码生成及 HTTP 206 音频解码（48000 Hz）。
- [x] 2026-11-06 14:47 UTC · Codex（ChatGPT 委派 / Mac mini）· 官方 MyGo Music 0.1.6 已安装到 `/Applications/MyGo Music.app`，SHA-256 与官方发布值一致，签名和公证通过；插件 ZIP 通过宿主安装器安装到 `~/Library/Application Support/MyGo Music/plugins/netease/`，原生界面已显示推荐歌单和搜索结果。
- [ ] 2026-11-06 14:47 UTC · Codex（ChatGPT 委派 / Mac mini）· 用户扫码后的个人歌单、真实喜欢操作、VIP/无损播放权限和重启后的真实会话恢复仍需账号验收；未读取已有其他客户端凭据，未进行真实喜欢/取消喜欢写操作。

- [x] 2026-11-12 10:06 UTC · Codex（ChatGPT 委派 / Mac mini）· v0.1.9 独立修复候选：index.js 隔离扫码期间旧账号请求，喜欢与歌单显式绑定会话，区分响应解析失败与网络错误，保留 ±460 诊断代码；index.test.mjs 三项新增回归在 v0.1.8 失败、修复后通过，既有断言随新消息更新后23项通过；MyGo 0.1.22 实际 moejs 列表/喜欢检查通过。真实只读喜欢30首、播客13个成功，取流仍失败，登录文件未改；无真实换账号/UI验收，不声称解决460或重启红心。未混入待验收功能。

- [x] 2026-11-12 11:03 UTC · Codex（ChatGPT 委派 / Mac mini）· v0.1.10 独立格式修复：index.js 接受宿主已支持的 m4a/mp4/aac，plugin.json/README 要求MyGo>=0.1.21；权限/试听拒绝保留。专项旧版失败、修复后6项取流回归通过。真实云盘样本首次-460、同身份内置重试成功；M4A 1534152字节经内存由MyGo0.1.22原生解码器解码192512采样/48kHz并seek成功，未落盘音频或凭据。云盘页面未混入此包，#18完整功能与UI验收待完成。

- [x] 2026-11-12 11:08 UTC · Codex（ChatGPT 委派 / Mac mini）· v0.1.11在c82696f主线整合云盘分页入口、周/总榜及热评前置去重分页，并包含已合并逐字歌词/封面/漫游提示和v0.1.9–10修复。修改index.js/index.test.mjs/plugin.json/README；42项插件检查、moejs新页面/评论/歌词回退/喜欢播客检查、6项现有宿主自动界面测试通过。最终候选真实只读云盘两页60首、周22/总100、逐字475字/普通LRC回退、评论两页60唯一；此前相同取流函数云盘M4A原生解码及seek通过。用户桌面未目视验收，账号及本地插件未改；不声称修复460/重启红心或实现听歌次数列/时长上报。

- [x] 2026-11-12 11:16 UTC · Codex（ChatGPT 委派 / Mac mini）· #20真实小页复现offset0/5/10返回相同5条且hasMore=true，GET与POST相同。index.js 增加仅停滞时有界扩大首页恢复：真实limit10=>10、20=>13且hasMore=false，返回13唯一，登录文件未改。专项原版失败/修复通过，持续截断仍报错、上限2000；原分页及实际moejs列表/喜欢检查通过。v0.1.12仅此修复。最新上游0.1.24仅设置控件等变化，无新增队列/批量下载/时长回调；#19无新反馈，不操作代理。
