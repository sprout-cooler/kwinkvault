# KwinkVault —— 飞牛 fnOS 端到端加密密码管理器

NAS 上只存密文，主密码永不上传。含 Web 保险库 + Chrome / Edge / Firefox 通用浏览器插件。

```
kwink-vault/
├── shared/vault-crypto.js       # 唯一事实来源：Web UI 与插件共用同一份加密实现
├── kwinkvault/                   # fpk 应用包（fnpack build 的输入）
│   ├── manifest                 # 包名、版本、依赖、网关声明
│   ├── ICON.PNG / ICON_256.PNG
│   ├── cmd/                     # 生命周期脚本（main / install / upgrade / uninstall）
│   ├── config/                  # privilege、resource（共享目录声明）
│   ├── wizard/                  # 安装向导
│   └── app/
│       ├── ui/config            # 桌面入口（iframe + 网关 socket）
│       └── server/              # Node.js 零第三方依赖服务
│           ├── server.js        # 路由（含网关前缀剥离）
│           ├── lib/             # api / store / auth / pairing / ws / http-utils
│           └── public/          # 前端（原生 JS，无构建步骤）
├── shared/
│   ├── vault-crypto.js          # ★ 加密唯一事实来源（构建时内联 subtle-shim）
│   └── subtle-shim.js           # ★ 纯 JS 加密内核：非安全上下文下替代 crypto.subtle
├── extension/                   # 浏览器插件：一套源码构建三端
│   ├── src/                     # manifest.base + 各浏览器 overlay
│   └── dist/                    # chrome / firefox / edge 目录（源码编译产物，随源码入库）
├── releases/                    # ★ 唯一的构建产物落点：版本化 fpk + 插件 zip + build-log.json
├── tools/
│   ├── lib/state-sync.js        # 共享同步：合成「crypto.js + 内联内核」并拦顶层重名
│   ├── build-fpk.js             # 打包前同步 + 校验 + 递增版本号 + 调 fnpack + 归档到 releases/
│   ├── check_fpk_package.py     # 打包门禁：结构/版本/tag/留档/产物落点/编码自检
│   ├── test-crypto.mjs          # 加密模块单元测试
│   ├── test-csv.mjs             # CSV 互操作单元测试
│   ├── test-subtle-shim.mjs     # 纯 JS 内核 vs 原生 WebCrypto 逐字节交叉验证
│   ├── test-no-webcrypto.mjs    # 无 WebCrypto 环境回归（模拟装机）
│   ├── smoke-test.mjs           # API 端到端冒烟（需服务在跑）
│   ├── test-gateway.mjs         # 网关前缀 / 相对路径静态解析
│   ├── fake-gateway.mjs         # 本地复刻飞牛网关（只转发前缀内请求）
│   ├── browser-verify.mjs       # 真 Chromium 全链路（务必也跑局域网 IP 那一遍）
│   ├── probe-secure-context.mjs # 证明「回环有 subtle、局域网 IP 没有」
│   └── make_icons.py            # 图标生成
└── docs/
```

---

## 关于与仓库地址

| 项目 | 用途 | 地址 |
|---|---|---|
| 官网 | 项目对外主页 | <https://blog.kwink.cn> |
| Gitee 仓库 | 主远端（`gitee`） | <https://gitee.com/cool_fashion_palace_2514978304/kwinkvault> |
| GitCode 仓库 | 镜像远端（`gitcode`） | <https://gitcode.com/qq_38832318/kwinkvault> |

> `manifest` 的 `maintainer_url` / `distributor_url` 与插件 `homepage_url` 统一填官网地址；
> 仓库地址只在本节维护。应用中心上架审核会实际抓取这些地址，留占位符或填不存在的页面一律被拒。

---

## 一、加密模型

| 层 | 算法 | 说明 |
|---|---|---|
| 主密钥派生 | PBKDF2-SHA256，默认 310,000 次 | 每库独立随机盐 |
| 密钥分层 | HKDF-SHA256 | `fnosvault:enc`（AES 包裹）/ `fnosvault:hash`（内容摘要）/ `fnosvault:recovery`（恢复码） |
| 保险库密钥 | AES-GCM 256 随机 32 字节 | **真正加密数据的密钥**，由主密码包裹后存服务端 |
| 条目加密 | AES-GCM，AAD 绑定条目 id | 换 id 即解密失败，防记录被整体搬家 |
| 内容摘要 | HMAC-SHA256 截断 192bit | 服务端用它去重与并发控制，**不需要明文** |
| 恢复码 | 160bit 熵，Crockford Base32 | 独立 KDF（10 万次），与主密码密钥不可互推 |
| TOTP | RFC 6238，SHA-1 / 6 位 / 30 秒 | 密钥本地保管 |

**改主密码不需要重加密任何条目** —— 只用新密钥重新包裹 `vaultKey`，几百条记录也是秒级完成。

### 双加密后端（重要）

密码学原语有两条实现路径，运行时自动择一：

| 环境 | 后端 | 说明 |
|---|---|---|
| `https://` 任意主机、`http://localhost`、`http://127.0.0.1` | **原生 WebCrypto** | `crypto.subtle` 可用，速度最快 |
| `http://192.168.x.x` 等普通 HTTP（**飞牛桌面就是这样打开应用的**） | **纯 JS 内核**（`shared/subtle-shim.js`） | `crypto.subtle` 与 `crypto.randomUUID` 都不存在，由自研内核接管 |

两条路径的输出**逐字节一致**（`tools/test-subtle-shim.mjs` 交叉验证 + FIPS-197 / NIST SP 800-38D / RFC 5869 / 4231 官方向量），
因此在 HTTP 下建的库，换到 HTTPS 也能正常打开，反之亦然。

代价：纯 JS 的 PBKDF2 比原生慢 10–30 倍，默认 310,000 次迭代约需 1–3 秒，界面会显示「正在派生密钥…」。

> ⚠️ 改动加密相关代码前必读：`shared/vault-crypto.js` 与 `shared/subtle-shim.js` 会被内联进**同一个顶层作用域**，
> 任何顶层重名都会互相覆盖（曾导致 `hkdf` 互相递归、创建保险库时爆栈，且只在浏览器里发作）。
> 构建脚本 `tools/lib/state-sync.js` 会拦截重名，改动后务必跑一次 `node tools/build-fpk.js --check`。

### 服务端能看到什么

```js
{ id, rev, updatedAt, deleted, origin, contentHash, ct: { iv, ct } }
```

没有标题、没有用户名、没有 URL。服务端能做的是去重、并发控制、增量同步 —— 都不需要明文。

### 恢复码的边界

服务端只持有「用恢复码包裹 vaultKey 的密文」，**恢复码明文从不上传**。丢了两样（主密码 + 恢复码）就真的没有了，这是端到端加密的代价，不是缺陷。

---

## 二、同步模型

插件与 Web UI 是**两个对等客户端**，不是 C/S 关系。一轮同步固定三步：

1. **拉** `GET /api/sync/changes?cursor=N` —— 本地解密；opLog 过期则服务端返回 `resync:true`，自动降级全量
2. **推** `POST /api/sync/push` —— 提交离线期间攒的队列，带 `baseRev` + `idempotencyKey`（幂等，重试不产生重复版本）
3. **再拉** —— 把刚写进去的版本拉回来对齐 `rev`

第 3 步是关键：**推送结果不作为真相**，写没写成功以拉回来的数据为准。

冲突裁决由客户端做（记录整体加密，无法字段级合并）：比 `updatedAtClient`，本地新则覆盖；服务端新则接受服务端版本，**本地改动另存为「（冲突副本）」** —— 任何一边的修改都不会被静默丢弃。

触发：Web UI 走 WebSocket（服务端只推 seq 信号，不发数据）；插件用 alarm 定时拉取（MV3 service worker 会被休眠，长连接保不住）。

---

## 三、构建

```bash
# 1. 单元测试（不需要起服务）
node tools/test-crypto.mjs          # 加密模块
node tools/test-csv.mjs             # CSV 互操作

# 1b. 无 WebCrypto 回归（模拟装机环境：没有 crypto.subtle / crypto.randomUUID）
node tools/test-no-webcrypto.mjs
# 1c. 纯 JS 内核与原生 WebCrypto 逐字节交叉验证 + 官方向量
node tools/test-subtle-shim.mjs

# 2. 本地起服务（开发用，监听 HTTP 而非 socket）
cd kwinkvault/app/server
VAULT_DATA_DIR=./.dev-data PORT=8787 GATEWAY_PREFIX=/app/kwinkvault node server.js

# 3. API 冒烟（需服务在跑）
node tools/smoke-test.mjs                     # 服务端需开着限流（默认）
VAULT_RATE_LIMIT=0 node tools/smoke-test.mjs  # 想连跑多遍时关限流

# 4. 网关链路测试（防止「本地能跑、装到 NAS 白屏」）
node tools/test-gateway.mjs                                       # 静态解析检查，零依赖
node tools/test-gateway.mjs http://127.0.0.1:8787/app/kwinkvault   # 追加活体检查
node tools/test-gateway.mjs http://127.0.0.1:8899/app/kwinkvault   # 经 fake-gateway，最接近真机

# 5. 插件构建（产出三端目录 + 三个可上传商店的 zip）
cd extension && node build.js
#   dist/chrome/  dist/firefox/  dist/edge/
#   dist/kwinkvault-{chrome,firefox,edge}-<版本>.zip
#   node build.js --no-zip        只出目录，不打 zip
#   node build.js chrome edge     只构建指定目标

# 6. 打包前检查 + 打包
node tools/build-fpk.js --check   # 只检查
node tools/build-fpk.js           # 检查通过后调 fnpack build
```

`VAULT_RATE_LIMIT=0` 关掉服务端配对接口限流，否则冒烟脚本 10 分钟内只能跑一遍
（该用例会自动跳过，不算失败）。

### ⚠️ 必须跑「非安全上下文」那一遍（本项目最大的坑）

`crypto.subtle` 与 `crypto.randomUUID` **只在安全上下文存在**，而浏览器把
`localhost` / `127.0.0.1` 当可信来源 —— 即使走 HTTP 也有这两个 API。
飞牛桌面却是用 iframe 打开的，入口是 `http://<NAS-IP>:5666/app/kwinkvault`：
**非 HTTPS、非回环 → `crypto.subtle === undefined`**。

所以只测回环地址时，「加密内核缺失」永远测不出来（本地全绿、装机必炸）。
要复现真机，服务与网关都要监听局域网地址：

```bash
HOST=0.0.0.0 PORT=8787 node kwinkvault/app/server/server.js
MSYS_NO_PATHCONV=1 node tools/fake-gateway.mjs --port=8899 --upstream=127.0.0.1:8787 --host=0.0.0.0

node tools/browser-verify.mjs http://127.0.0.1:8899/app/kwinkvault      # 安全上下文
node tools/browser-verify.mjs http://192.168.x.x:8899/app/kwinkvault    # 非安全上下文（关键）
```

后者会在无 WebCrypto 的环境下完整跑完「创建 → 恢复码 → 新建条目 → 刷新 → 锁定」，
并在开头打印当前后端（`WebCrypto` 或 `pure-js`）。

**本地数据落点**：生产环境由 `cmd/main` 注入 `VAULT_DATA_DIR=${TRIM_PKGVAR}/data`
（= `/var/apps/kwinkvault/var/data`，升级保留）。本地直接 `node server.js` 时没有该
变量，**数据落项目根 `.devdata/data/`**（已在 `.gitignore`）——绝不落包目录，否则
测试数据会被 `fnpack` 打进 fpk 装到用户 NAS 上，升级即被覆盖。要指定别的目录：
`VAULT_DATA_DIR=/your/path node kwinkvault/app/server/server.js`。

### 本地假网关（强烈建议用）

`tools/fake-gateway.mjs` 复刻飞牛统一网关的行为：**只转发 `gatewayPrefix` 下的请求，其余按主站返回 404 HTML**。

为什么需要它：本服务同时接受 `/app/kwinkvault/xxx` 与 `/xxx` 两种路径，所以本地直连时，
页面里写错的相对路径（`styles.css` → `/styles.css`）**依然返回 200**，问题被掩盖到装到真机才炸。

```bash
MSYS_NO_PATHCONV=1 node tools/fake-gateway.mjs --port=8899 --upstream=127.0.0.1:8787
# 然后浏览器打开 http://127.0.0.1:8899/app/kwinkvault
```

> Windows Git Bash 下必须加 `MSYS_NO_PATHCONV=1`，否则 `/app/kwinkvault` 会被 MSYS 当成路径改写成 `C:/.../Git/app/kwinkvault`（脚本内部有兜底清洗，但会打印告警）。

### 真实浏览器验证（可选）

`tools/browser-verify.mjs` 用 Playwright 真的开一次 Chromium：检查资源全部 200、
CSS 真的生效、图片解码成功、`[hidden]` 元素不渲染、没有透明层拦截点击，
并跑一遍「创建保险库 → 保存恢复码 → 新建条目 → 锁定 → 刷新」全链路。

playwright 不进项目依赖，装在外面即可：

```bash
mkdir -p ~/pw && cd ~/pw && npm i playwright && npx playwright install chromium
PLAYWRIGHT_ENTRY=~/pw/node_modules/playwright/index.mjs \
  node tools/browser-verify.mjs http://127.0.0.1:8899/app/kwinkvault docs/ui-verify.png
```

`build-fpk.js` 不只做同步，它拦的是**装到 NAS 上才暴露**的问题：

| 检查项 | 不拦会怎样 |
|---|---|
| CRLF / UTF-8 BOM | `cmd/*` 在 Linux 上 `bad interpreter`，应用根本起不来 |
| 可执行权限 | Windows 不保留 git mode 位，脚本没有 +x |
| 启动入口存在性 | 抄模板改了目录就 502 Bad Gateway |
| nodejs_v22 PATH 注入 | 依赖装了但 `node` 找不到 |
| 版本号三处一致 | 排障时对着错误版本的日志查 |
| 开发残留进包 | `.dev-data` 把测试库带进生产 |
| **包内 `index.html` 缺 `<base href>`** | 网关下样式/脚本/图标全 404，页面只剩裸 HTML |
| **包内 `lib/api.js` 不是 IIFE** | 与 `app.js` 解构撞名 → 解析期 SyntaxError → 整页不执行 |
| **包内缺 `[hidden]` 兜底** | 带 `display` 的元素盖掉 `[hidden]`，透明遮罩吃掉全部点击 |
| 包内 `crypto.js` 与 `shared/` 不一致 | 改完唯一事实来源忘了同步，各端行为分叉 |


编码清洗后会**回读校验字节**，不只验证源文件。

### fnpack

官方打包 CLI，**不需要全局安装** —— 它是个便携 exe（约 4MB）。从 https://developer.fnnas.com → 开发者工具 下载后，放到项目 `.tools/` 下即可：

```
.tools/fnpack.exe        # Windows
.tools/fnpack            # Linux / macOS
```

探测顺序：`FNPACK_PATH` 环境变量 → 项目 `.tools/` → 系统 PATH。三处都没有时脚本给出放置指引，不会静默跳过。

打包完成后脚本会**解包自检产物**，分两层：

1. **结构**：确认是 tar.gz、顶层含 `manifest` / `app.tgz` / `cmd/` / `config/` / 两个图标，且 `cmd/` 下不少于 8 个生命周期脚本；
2. **内容**：钻进 `app.tgz`，按 `app/ui/config` 的 `gatewayPrefix` 反查包内 `index.html` 是否带正确的 `<base href>`、`lib/api.js` 是否为 IIFE、`styles.css` 是否带 `[hidden]` 兜底、`lib/crypto.js` 是否与 `shared/vault-crypto.js` 逐字节一致。

只验结构不验内容，就会出现「包看着没毛病、装到机器上却白屏」。

---

## 四、部署到 NAS

1. `node tools/build-fpk.js` —— 自动递增版本号、打包，并把产物归档到 `releases/`
2. 从 `releases/` 取最新的 `<appname>_<version>_<platform>_<日期>.fpk`（**不要去项目根找包**，那里不会再有产物）
3. fnOS 应用中心 → 手动安装 → 选该 fpk
4. 首次打开设置主密码 → **务必离线保存恢复码**
5. 装完把 `releases/` 提交留档：`git add releases/ && git commit -m "v<版本>: <改动>" && git push origin main --tags`

### 排障入口

```bash
cat /var/apps/kwinkvault/var/app.log     # 第一入口
ls  /var/apps/kwinkvault/target/server   # 确认入口文件在
```

| 现象 | 常见根因 |
|---|---|
| 安装报"执行脚本错误" | 脚本带 BOM/CRLF（build-fpk 已拦，但手工改过就要重跑） |
| 打开 502 | 服务没起来：看 `app.log`，多为入口路径或 node 找不到 |
| **页面出来了但没样式、图标是破图、只有一行文字和一个「–」** | 页面里的相对路径被解析到了站点根（缺 `<base href>`）。用 `node tools/test-gateway.mjs` 复查；本地直连测不出来，必须经 `tools/fake-gateway.mjs` |
| **样式正常但界面一片空白、点什么都没反应** | 两个可能：① 某个 `lib/*.js` 泄漏了全局名与 `app.js` 撞名（解析期 SyntaxError），`test-gateway.mjs` 阶段 1b 会报；② 有元素带 `display` 盖掉了 `[hidden]`，铺出透明遮罩挡住点击，看 `browser-verify.mjs` 的「[hidden] 元素」与「命中测试」两项 |
| **点「创建保险库」报 `Cannot read properties of undefined (reading 'importKey')`** | `crypto.subtle` 不存在 —— 页面在非安全上下文（HTTP 且非 `localhost`），这正是飞牛桌面打开应用的方式。1.0.2 起内置纯 JS 加密内核自动兜底；若仍报错，说明包内没打进内核，跑 `node tools/test-no-webcrypto.mjs` 与 `node tools/build-fpk.js --check` |
| **点「新建」报 `crypto.randomUUID is not a function`** | 同上的成因（`randomUUID` 也只在安全上下文有）。代码里不要直接调 `crypto.randomUUID()`，统一用 `VC.newUuid()` |
| **创建/解锁卡特别久（数秒）** | 正常现象：非安全上下文下走纯 JS PBKDF2，比原生慢 10–30 倍。界面会显示「正在派生密钥…」；想更快可把派生强度从 310k 降到 100k |
| 页面正常但数据空 | 看浏览器实际请求的 URL 是不是少了斜杠 |
| 改完没生效 | manifest `version` 没递增，覆盖了但没重装 |
| **插件一直「配对中」，options 控制台报 `Cannot read properties of null (reading 'kdf')`** | 插件把地址填成了统一网关入口（`/app/kwinkvault`）：飞牛网关对每个请求强制校验 **NAS 网页登录态**，插件没有网页会话，拿到的是登录页 HTML 而非 JSON。1.0.3 起新增**设备直连端口**（`service_port=39231`，只认 Bearer 令牌、忽略可伪造的 X-Trim 头）。处理：Web 端设置页点「复制配对串」整串粘进插件（自动填好 `http://<NAS-IP>:39231`、应用路径留空）；手动填时 NAS 地址带 39231 端口、应用路径留空 |
| 插件提示「NAS 返回了网页而不是接口数据（BAD_RESPONSE）」 | 同上，仍是网关入口/登录态问题，改用一键配对串或 39231 直连地址。此错误不会清空已兑换的令牌，地址改对后点「重新检查保险库」即可，不用重新生成配对码 |
| 配对成功但提示「保险库还没创建」 | 正常的中间态：令牌已保存，去飞牛桌面打开本应用完成建库，回插件点「重新检查保险库」（配对码一次性，此流程不浪费配对码） |
| **Web 端点「复制配对码/恢复码」没反应** | 飞牛桌面是 HTTP 非安全上下文 + 跨源 iframe：`navigator.clipboard` 不存在，`execCommand("copy")` 还可能被 Permissions Policy 拒绝。1.0.3 起复制统一走三级降级（Clipboard API → execCommand → 弹出顶层 blob 窗口一键复制）；若弹窗也被拦截，界面会选中文本提示手动 Ctrl+C |
| 插件连不上 | 确认 39231 设备端口可达（`curl http://<NAS-IP>:39231/api/health`）、配对码未过期（10 分钟）、设备令牌未被吊销 |

---

## 五、插件分发

一套源码 → 三端产物，`cd extension && node build.js` 一次出齐。

| 目标 | 内核 | background | 安装（本地调试） | 商店上传 |
|---|---|---|---|---|
| Chrome | Chromium | MV3 `service_worker` | `chrome://extensions` → 开发者模式 → 加载已解压 | `kwinkvault-chrome-*.zip` → Chrome Web Store |
| Edge | Chromium | MV3 `service_worker` | `edge://extensions` → 开发人员模式 → 加载解压缩 | `kwinkvault-edge-*.zip` → Edge Add-ons |
| Firefox | Gecko | MV3 `background.scripts` + `gecko.id` | `about:debugging#/runtime/this-firefox` → 临时载入 | `kwinkvault-firefox-*.zip` → AMO |

zip 用 Node 内置 `zlib` 手工构造（crc32 + deflateRaw），**零第三方依赖**；打包后回读校验，确认 `manifest.json` 在 zip 根目录（商店硬要求），坏包不出门。

### 插件怎么连上 NAS（1.0.3 起）

**推荐：一键配对串。** Web 端「设置 → 浏览器插件配对 → 复制配对串」，在插件设置页第一个输入框整串粘贴即可，地址全自动：

```
kwinkvault://pair?base=http%3A%2F%2F192.168.1.10%3A39231&code=XXXX-XXXX-XXXX
```

- `base` 指向**设备直连端口 39231**（manifest 的 `service_port`，NAS 上由 `TRIM_SERVICE_PORT` 注入）。该端口与 NAS 网页登录态无关，只接受配对兑换的 Bearer 设备令牌；端口上出现的 `X-Trim-*` 头一律不采信（局域网可伪造）。
- 手动配对时：NAS 地址填 `http://<NAS-IP>:39231`，**应用路径留空**；只有在浏览器恰好有 fnOS 网页登录态时，走 `/app/kwinkvault` 网关入口才可能通（不推荐，登录态一失效就拿到登录页 HTML）。
- 插件侧任何响应都必须是 JSON：拿到 HTML 登录页会报 `BAD_RESPONSE` 而不是静默返回 null；配对成功后读取保险库失败**不清令牌**，可「重新检查保险库」。

> Safari 不在常规构建范围（需在装 Xcode 的 Mac 上转换宿主 App）。如需，见 `docs/safari.md`。

---

## 六、版本与产物规则

**版本号（强制）**

- 每次 `node tools/build-fpk.js` **自动递增 `manifest.version`**（默认 patch），绝不复用同一版本号重复出包
- 可选 `--bump major|minor|patch` 选段，或 `--set-version X.Y.Z` 显式指定；`--no-bump` 仅供排障
- 递增时**同步更新 `app/server/lib/api.js` 的 `APP_VERSION`**（脚本自动做）—— 否则会出现「包是 1.2.1、后端自报 1.2.0」的版本串台，排障时两边打架
- **版本号与 Git tag 强绑定**：若 `v<新版本>` tag 已存在，脚本直接报错退出（该版本发过），且此时 manifest 尚未改写，失败构建不消耗版本号

**产物落点（强制）**

- **所有 `.fpk` 与构建中间产物只落在本项目 `releases/`**，不得散落到项目根、包目录、`dist/`、`build/`、`dist-archive/` 或用户主目录
- 归档命名 `<appname>_<version>_<platform>_<YYYYMMDD>[_n].fpk`，**只新增不覆盖**；用**移动**而非复制，构建完项目根不留残骸
- 每次构建向 `releases/build-log.json` 追加一条记录（时间/版本/平台/文件名/commit/备注）
- `releases/` 下的版本化包与构建记录**必须提交 Git 留档**（`.gitignore` 已放行），发版时 `git add releases/` 一并提交并推双远端
- 浏览器插件 zip 同样归档到 `releases/`（`<appname>-<browser>-<version>_<date>.zip`）
- 打包前先跑门禁：`python3 tools/check_fpk_package.py kwinkvault`

```bash
node tools/build-fpk.js --check              # 只同步 + 校验，不打包不递增
node tools/build-fpk.js                      # 校验 + patch 递增 + 打包 + 归档
node tools/build-fpk.js --bump minor --tag   # minor 递增 + 自动打注解 tag
```

---

## 七、已知限制

- **主密码 + 恢复码同时丢失 = 数据永久不可恢复**，无后门。
- 插件默认把 vaultKey 缓存在本机（`chrome.storage.local`），能防网页读取，防不了能读浏览器 profile 的人。设置里可关掉「记住保险库密钥」改为每次手输。
- Web 端改主密码后，插件若处于「每次输主密码」模式会自动拉取最新 kdf 重试一次，无需手动重连（P0-1 已处理）。
- Safari 不支持（需 Xcode 转换，不在常规构建范围）；如需见 `docs/safari.md`。
- TOTP 只支持 SHA-1 / 6 位 / 30 秒 —— 这是绝大多数站点的配置，少数用 SHA-256 或 8 位的会算错。
- Web 端刷新后 15 分钟内免解锁（`sessionStorage` 缓存 vaultKey）。这是有意的取方便设计，点「锁定」会立即清除；如需更严格可改成每次刷新都要输主密码。

---

## 八、后续开发计划

按优先级排列，P0 为发布前应处理项。

### P0（发布前）
- [ ] **插件在真实浏览器实测**：`manifest` 合法 ≠ 能填密码。需跑通「加载 → 配对 → 表单填充 → 凭据捕获（含 1.2.6 起：保存提示为工具栏角标 + 弹窗卡片，不受页面跳转影响；锁定时暂存、解锁后出卡片）→ 多端同步」全链路（`tools/browser-verify.mjs` 已可复用来驱动 Chromium；凭据捕获可用 `tools/login-capture-test.mjs` 本地复现「提交 → 302 跳转」场景）。
- [ ] **多网址功能实测（1.2.7 / 1.1.5）**：编辑器（插件弹窗 + Web 端）添加多个网址 → 双向同步后两端编辑页都能看到 → 在附加网址的站点上自动填充命中、保存提示判定正确（同账密不重复提示）→ Web 端详情页显示全部网址且可逐条打开 → CSV 导出含全部网址。
- [ ] **刷新按钮重新授权实测（1.2.7）**：在 NAS 上吊销设备令牌 → 插件右上角显示「同步异常」（悬停可见错误）→ 点 ⟳ → 自动弹出授权窗口 → 授权后恢复同步、状态变绿；用配对码连接的设备（无 gatewayBase）应兜底跳设置页。
- [ ] **查重合并实测（1.2.8 / 1.1.6）**：制造两条同账密不同网址的条目 → 插件列表「查找重复账密」/ Web 端「查重合并」各跑一次合并 → 保留条目网址归拢、其余删除且修改历史可恢复 → 双端同步后一致；登录捕获在同账密条目存在的新站点应默认「并入该条目」而非新建。
- [ ] **填充匹配排序实测（1.2.9 / 1.1.7）**：分别用 `example.com` 与 `www.example.com`、`login.example.com` 保存凭据后交叉访问 → 填充面板初始列表应稳定出现当前站凭据且排最前（www/子域变体不再消失或被标「其他站点」，host 不同时副行标注）；插件弹窗列表当前标签页所属站点条目置顶带「本站」标记（需确认新 tabs 权限在商店审核说明中补充）。
- [ ] **端口粒度匹配实测（1.3.0）**：同一主机不同端口（如 `192.168.1.10:5666` 与 `:80`）分别保存凭据 → 填充面板按「host+端口」精确排序（同端口最前、异端口靠后且副行显示 host:port）→ 保存提示按端口分别触发、互不合并。
- [ ] **品牌更名迁移实测（1.3.0 / 1.2.0）**：NAS 端卸载旧 fnosvault 应用（先取走 fnosvault/backups 快照或导出备份）→ 安装 kwinkvault 包（启动脚本自动搬迁旧数据目录的 vaults/）→ 解锁验证数据完整 → 旧版导出的密文备份（fnosvault-cipher-backup）可导入 → 插件升级 1.3.0 后配对/解锁态保留（storage 键自动迁移）→ 全部界面无 fnOS Vault 字样（docs 截图除外，待重制）。
- [ ] 商店上架素材：三端截图 + 文案 + 权限说明（`<all_urls>` 需要理由说明）。
- [ ] 应用中心展示素材：截图、更新日志、`wizard/README.md` 里补首次使用向导。

### P1（体验与安全）
- [ ] 安装向导页：首次打开引导「创建主密码 → 保存恢复码 → 配对插件」。
- [ ] 密码健康度检查：重复密码、弱密码、长期未改、无 TOTP 的站点。
- [ ] 保险库条目附件（加密后存 NAS，注意 fnOS 出网/磁盘配额）。
- [ ] 只读分享：生成一次性只读链接（密文 + 前端解密，注意链接本身的密钥传递方式）。

### P2（规模与协作）
- [ ] 多用户共享保险库（当前按 `X-Trim-Userid` 严格隔离）。
- [ ] 移动端访问优化（当前 H5 布局在窄屏可用但未专门适配）。
- [ ] 审计日志：记录设备配对/吊销、保险库导出等敏感操作。

### 技术债
- [ ] `tools/*` 的浏览器验证依赖外置 Playwright，考虑在 CI 里固化。
- [ ] 前端仍是「全局脚本 + `window.*` 命名空间」，可迁移到 ES Module（能从根本上消除全局撞名这类问题；但那会让 `file://` 直开失效，需权衡）。

