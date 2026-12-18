<div align="center">

# KwinkVault

**端到端加密的密码管理器 —— 主密码永不离开你的设备**

`NAS 应用 v1.2.8` · `浏览器插件 v1.3.5` · `Docker 镜像 kwink/kwinkvault:1.2.8` · `零第三方依赖`

一个服务端 + 一个浏览器插件，覆盖建库、自动填充、登录捕获与多端增量同步。  
服务端只保存密文：没有标题、没有用户名、没有网址，解不开任何一条记录。

[选部署形态](#deploy) · [形态互斥](#exclusive) · [Docker 部署](#docker) · [fnOS 安装](#fnos) · [插件配对](#pair) · [日常使用](#usage) · [备份恢复](#backup) · [排障](#trouble) · [验证清单](#verify) · [开发者](#dev)

</div>

---

<a id="updates"></a>

## 更新说明

本节记录**产品版本**的变更要点；开发者视角的完整清单见 [`docs/开发说明文档.md`](docs/开发说明文档.md) 的「更新说明」一节，
两者与 `manifest` 的 `changelog` 字段、`releases/build-log.json` 保持一致。

**NAS 应用（服务端）与浏览器插件是两条独立的版本线**，各自单独演进 —— 下表用「配套插件」列标出对应关系。

### NAS 应用（服务端）

| 版本 | 日期 | 变更要点 | 配套插件 |
|---|---|---|---|
| 1.2.12 | 2026-12-18 | 检查更新与共享胶囊的健壮性收口（不改版式、不改接口契约）：① 后端在更新源**响应体中途断连**时立即降级提示 —— 原来只监听了 `req` 的 error，`res` 的错误没人接，Promise 永不 settle（实测 3.5s 仍未返回，前端只能空转到自己 12s 超时）；② 响应体加 512 KiB 上限（实测现网发行版接口响应 2820 字节），异常大响应不再无上限缓冲；③ 版本号比较修正：`normalize()` 改为先 trim 再去 `v` 前缀（原来反着来，带空白的 tag 会被当成 0.x，且 `latest` 回给前端会变成 `vv1.2.3`）；④ 共享脚本：点 × 或点遮罩关闭弹窗后不再残留 document 级键盘监听，版本徽章请求加 `cache: 'no-store'` 不再显示升级前的旧版本号；⑤ 单测 7 → 13 条（补响应中断、超上限、非 JSON、版本比较边界）。 | — |
| 1.2.11 | 2026-12-13 | 为 /api/update-check 补 404 / 超时 / 无版本号三条负向单测，断言"降级返回而不是抛错" |
| 1.2.10 | 2026-12-12 | 新增「检查更新」与统一应用胶囊：顶栏版本号改为标题旁的带边框徽章（由公共脚本 `lib/fn-app-chrome.js` 读 `/api/health` 填充），右下角改为同一个胶囊里放「源码 / 检查更新」两个按钮，页内原先重复的内联仓库徽标与弹窗整段删除（改为整份引用 `_shared/fn-app-chrome.js` 的副本）；后端新增 `GET /api/update-check`，由服务端代取 Gitee `releases/latest`（公开仓库免 token，超时 6 秒，版本比较只看数字段），取不到更新源时仍返回 HTTP 200 + `ok:false`，前端降级为「请到应用中心更新」而不是报错白屏；应用内不做直接安装，只引导到飞牛应用中心并给出发行版地址与复制入口 | 1.3.5 |
| 1.2.9 | 2026-12-09 | releases/ 只保留最新版本：新增 `scripts/prune-releases.mjs`（按应用/插件分组只留最高版本，旧品牌归一，元数据不动），`release.mjs` 发布成功后自动清理（`--no-prune` 可跳过）；清理 releases/ 历史包 166 个，仅留 14 个当前版本包，三平台发行版附件不受影响 |
| 1.2.8 | 2026-12-09 | 条目编辑页内可直接新建模板与分类，不必跳去设置页 | 1.3.5 |
| 1.2.7 | 2026-12-08 | 新增字段模板与分类功能 | 1.3.4 |
| 1.2.6 | 2026-12-07 | Web 端新增仓库入口按钮；版本号同步；签名包归档 | 1.3.4 |
| 1.2.5 | 2026-12-03 | 仅版本号递增，无功能变更 | 1.3.3 |
| 1.2.4 | 2026-11-08 | 新增独立部署（Docker）形态：不装 fnOS、只跑 Docker 容器 + 浏览器插件即可完整使用 | 1.3.3 |
| 1.2.3 | 2026-10-24 | 修复浏览器插件「保险库里没有当前网站的密码，登录后却不提示保存」的漏捕获问题 | 1.3.3 |
| 1.2.2 | 2026-10-19 | 浏览器插件弹窗布局调整：「查重合并」入口移到弹窗右上角 | 1.3.2 |
| 1.2.1 | 2026-10-19 | 浏览器插件恢复页内「保存/更新登录信息？」气泡作为保存提示主通道 | 1.3.1 |
| 1.2.0 | 2026-10-16 | 品牌更名为 KwinkVault；插件填充匹配精确到 (域名/IP)+端口 组合 | 1.3.0 |

### 浏览器插件

| 版本 | 日期 | 变更要点 |
|---|---|---|
| 1.3.5 | 2026-12-09 | 编辑器内可直接新建模板与分类（与 Web 端一致，定义加密后随保险库同步）；新增「接管浏览器密码管理器」—— 默认接管，用 `privacy.services.passwordSavingEnabled` 关掉浏览器自带的「保存密码？」提示（Chrome 38+ / Edge 79+ / Firefox 56+ 支持，Safari 不支持）；分发 zip 的唯一落点改为 `releases/`，`extension/dist/` 只留解包目录形态 |
| 1.3.4 | 2026-12-08 | 支持套用字段模板与选择分类（配套服务端 1.2.7）；修复新建记录页表单布局异常 |
| 1.3.3 | 2026-10-24 | 修复「保险库里没有当前网站的密码，登录后却不提示保存」的漏捕获：点击登录类按钮立即捕获、submit 与回车按实际所在表单取值、同一动作多路触发用签名去重 |
| 1.3.2 | 2026-10-19 | 弹窗布局调整：「查重合并」入口自列表底部上移到弹窗右上角 |
| 1.3.1 | 2026-10-19 | 恢复页内「保存/更新登录信息？」气泡作为保存提示主通道（45 秒自动隐藏，角标与弹窗卡片兜底） |
| 1.3.0 | 2026-10-16 | 配合品牌更名；填充匹配精确到 (域名/IP)+端口 组合 |

> 插件各版本归档在 `releases/kwinkvault-{chrome,edge,firefox}-<版本>_<日期>.zip`；完整发版清单见 `releases/build-log.json` 与 Git tag。

> 完整发版清单见 `releases/build-log.json` 与 Git tag；浏览器插件版本独立演进（当前 1.3.4）。

---

## 发行版发布（一条命令发三平台）

打包产物（`releases/` 下的 fpk 与浏览器插件 zip）通过**本地一键入口**发布到
GitHub / Gitee / GitCode 三个平台的「发行版」页面，并挂上附件供用户下载。

**开发完成的标志不是「代码写完」，而是「用户能下载到这一版」** —— 所以构建成功后
直接跑一键发布，不必停在「等你发版」。

### 用法

```bash
# 1) 构建（自动递增版本号，产物落在 releases/）
node scripts/build-fpk.js <包目录> --tag      # KwinkGuide 用：bash scripts/build.sh --tag

# 2) 一键发布：提交 → 打 tag → 推 tag 到所有远端 → 发三平台发行版
node scripts/release.mjs --dry-run     # 先预演，确认附件与平台映射
node scripts/release.mjs --yes         # 真发布
```

一键发布会做四件事：

1. **预演**：先跑一次 `--dry-run`，确认附件清单与三平台映射正确（失败即中止，不会发半成品）
2. **提交 + 打 tag**：版本号与 tag 强绑定；已有 tag 则复用，不重复打
3. **推 tag**：推到所有远端
4. **发布 + 幂等**：创建发行版并上传附件；发行版已存在就复用，同名附件跳过不覆盖 —— 重跑安全

### 令牌

令牌存在**用户级目录**（不在项目里，不可能被 git 收进去）：

```
~/.workbuddy/credentials/fpk-release/tokens.enc（Windows DPAPI 加密）
```

```bash
node scripts/release.mjs --set-token gitee <Gitee 令牌>      # 首次配置，配一次 6 个项目通用
node scripts/release.mjs --set-token gitcode <GitCode 令牌>
node scripts/release.mjs --set-token github <GitHub PAT>
node scripts/release.mjs --show-tokens                        # 查看状态（不显示内容）
```

读取优先级：环境变量 > 令牌文件。令牌**绝不写进仓库、文档、提交记录或日志**。

未配置某个平台的令牌时，该平台会被跳过（不影响其余平台），**并且会明确告诉你
「哪几个平台发了、哪几个没发」**。

> **GitCode 注意**：git 用的个人访问令牌与 API 用的 AtomGit 用户访问令牌是**两种凭证**。
> git 层能用不代表 API 能用（API 会 401）。API 令牌请到
> <https://atomgit.com/setting/token-classic> 创建。

### 常用开关

| 开关 | 作用 |
|---|---|
| `--dry-run` | 只预演，不做任何实际改动 |
| `--no-commit` | 不自动提交（自己先提交好） |
| `--no-push` | 不推 tag |
| `--no-publish` | 只提交与推 tag，不发发行版 |
| `--platform gitee` | 只发一个平台 |
| `--tag v1.2.8` | 指定 tag（默认按 manifest 版本推算） |
| `--yes` | 跳过交互确认 |

### 发布后验证

一键发布后会做验证（不是「命令没报错」就算完）：

1. **匿名**读回发行版元数据（不带任何令牌）
2. **匿名**下载每个附件，与仓库正本**比对 sha256**
3. 插件 zip 另看：条目数 / `manifest.json` 在根 / 压缩包完整性
4. **重跑一次**验证幂等（发行版数量不变、附件数不变）

### 附件体积限制

| 平台 | 单附件上限 | 仓库总额 |
|---|---|---|
| GitHub | 2 GiB | 无限制 |
| Gitee | 100 MB（GVP 200 MB） | 1 GB（GVP 20 GB） |

超过上限时脚本会在**发布前**报错，而不是上传到一半才失败。

> 注：飞牛应用中心上架是另一条链路（需人工提交审核），不由本流程覆盖。

### 踩坑与经验

22 条真坑的症状→根因→修法→判据，见项目群根目录的
`发行版发布-踩坑与经验.md`。

## <a id="deploy"></a>一、两种部署形态（只选其一）

**问：可以只用 Docker + 浏览器插件吗？** 可以，这正是 1.2.4 起新增的独立形态，完全不需要飞牛 fnOS。  
容器自带 Web 管理界面，浏览器插件负责日常填密码；**首次必须打开一次 Web 界面建库**（建库属于管理操作，插件不提供），之后日常使用只需要插件，改主密码、导出备份、生成新配对码、管理设备时才需要回 Web 端。

|          | Docker 独立部署                                                                    | fnOS 应用（fpk）                                 |
| -------- | ------------------------------------------------------------------------------ | -------------------------------------------- |
| 适用环境     | x86_64 主机、NAS、云主机、本地电脑（官方镜像为 `linux/amd64`；ARM 主机从源码构建）                        | 飞牛 fnOS（应用中心）                                |
| Web 管理界面 | 容器内 `8080`（官方镜像 Compose 宿主 `18080`），管理口令登录                                     | fnOS 桌面图标，复用 NAS 登录态                         |
| 插件连接     | 容器 `39231` 端口，Bearer 设备令牌                                                      | 同一端口，Bearer 设备令牌                             |
| 身份来源     | `VAULT_ADMIN_PASSWORD` 管理口令 → HttpOnly 会话                                      | 统一网关注入的 `X-Trim-Userid`（按 NAS 用户隔离）          |
| 数据落点     | 卷 `/data`（纯密文）                                                                 | `/var/apps/kwinkvault/var/data`（升级保留）        |
| 交付物      | Docker Hub 镜像 `kwink/kwinkvault:1.2.8`，或源码 `Dockerfile` + `docker-compose.yml` | `releases/kwinkvault_1.2.8_all_20261209.fpk` |

> [!CAUTION]  
> **两种形态只能选其一，不能同时部署、不能互为备份、不能混用。**  
> 一套密码库只能由一种形态承载：**装了 fnOS fpk 就不要再起 Docker 容器，用了 Docker 就不要再装 fpk。**  
> 它们不是主备关系，而是两套互不相干的服务 —— 同时装不会带来冗余，只会带来端口冲突和数据分裂。  
> 即使分别放在两台机器上，也只是两个独立的库，插件一次只能连其中一个地址。

两种形态共用**同一份服务端代码与加密内核**，保险库数据格式一致；插件不区分后端形态。  
但「格式一致」只说明**数据可以迁移**，绝不表示**服务可以同时运行**。

#### <a id="exclusive"></a>为什么不能兼用

| 冲突点          | 代码 / 配置依据                                                                                                                             | 同时部署的后果                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 设备端口 `39231` | fpk 的 `manifest` 声明 `service_port=39231`，`cmd/main` 用 `TRIM_SERVICE_PORT` 注入 `DEVICE_PORT`；Docker 同样映射宿主 `39231`                      | 同一台 NAS 上第二个服务绑定端口失败，直接起不来               |
| 数据目录         | fpk 落在 `${TRIM_PKGVAR}/data`（`/var/apps/kwinkvault/var/data`）；Docker 落在卷 `./data` → `/data/vaults`                                    | 两套互不相干的库，写进其中一套，另一套永远看不到，也不会自动合并         |
| 用户归属键        | fpk 用网关注入的 `X-Trim-Userid`（如 `1000`）→ `vaults/uid-1000/`；独立模式固定 `uid-standalone` → `vaults/uid-standalone/`（`store.js` 按 `uid-*` 分目录） | 即便把一方的 `data` 目录直接挂给容器，也会落在不同子目录，读不到对方的库 |
| 插件配对         | 配对串由 `location.hostname + devicePort` 拼成**单一**服务端地址（`app.js`），设备令牌各存各的 `devices.json`                                                 | 插件只连其中一套；两边分别建库时极易误以为「已经同步了」             |

#### 已经装了另一种，想换形态怎么办

这是**一次性迁移**，不是兼用，顺序不能颠倒：

1. 在**原形态** Web 端：设置 → 备份与迁移 → **导出明文 CSV**（明文，用完立即删除文件）
2. 停掉并卸载原形态：Docker 用 `docker compose -f docker-compose.hub.yml down`（先保留 `./data` 以便回退）；fnOS 在应用中心卸载 fpk
3. 部署新形态 → Web 端建库 → 保存**新的**主密码与恢复码
4. 新库里：设置 → 备份与迁移 → 从 CSV 导入并核对条数 → **重新配对插件**（旧配对码和设备令牌属于旧服务，不会带过来）
5. 确认条目、网址、TOTP 全部可读后，再清理旧数据目录

> [!WARNING]  
> **不要用 Web 端「导入密文备份（JSON）」跨形态搬数据。** 该入口只导入条目密文、不搬  
> `vaultKey`；每个库建库时随机生成独立 `vaultKey`（`shared/vault-crypto.js` 的 `newVaultKey`），  
> 实测用另一库的密钥解密会抛 `OperationError`，而 `fullReload` 对解密失败只写 `console.warn` ——  
> 界面提示「已导入 N 条」但列表里看不到，属于**静默失败**。密文备份用于同一库的离线存档，  
> 跨形态一律走明文 CSV。也**不要**把 fpk 的 `data` 目录直接挂给容器当 `/data`。

```
   ┌────────────────────────┐         ┌──────────────────────────────┐
   │  浏览器插件 (Chrome/    │ Bearer  │  KwinkVault 服务端            │
   │  Edge/Firefox)         ├────────►│  设备端口 39231 · 只认令牌     │
   │  填表 / 捕获 / 本地解密 │  密文   │  Web 端口 8080 · 管理界面      │
   └────────────────────────┘         │  /data 卷 · 只存密文           │
              ▲                       └──────────────────────────────┘
              │ 主密码只在本机派生              ▲
              └──────── Web 端建库 / 配对 ──────┘
```

> [!IMPORTANT]  
> **管理口令 ≠ 保险库主密码。** 管理口令只用于进入 Web 管理界面；主密码只在你本机派生密钥，永不上传。  
> 丢了主密码还有**恢复码**；主密码和恢复码同时丢失，数据永久不可恢复 —— 端到端加密没有后门。

---

## <a id="quick"></a>二、快速开始

> [!WARNING]  
> **先选一种形态：Docker 或 fnOS fpk，只选其一。** 下面两组命令**只执行其中一组**，不要都跑。  
> 两者互斥，详见[为什么不能兼用](#exclusive)。

**Docker Hub 官方镜像（最快，不需要源码）**

```bash
docker run -d --name kwinkvault --restart unless-stopped \
  -p 8080:8080 -p 39231:39231 \
  -e VAULT_ADMIN_PASSWORD='换成一串强口令' \
  -v kwinkvault-data:/data \
  kwink/kwinkvault:1.2.8
# 浏览器打开 http://<主机IP>:8080 → 输入管理口令 → 创建保险库 → 保存恢复码
```

> 8080 是常用端口，常被其它容器 / 本地服务占用。若报 `address already in use`，  
> **只改冒号左边的宿主端口**（`-p 18080:8080`），浏览器改开 `http://<主机IP>:18080`；  
> 设备端口 `39231` 保持不变，配对串不受影响。详见[排障速查](#trouble)。

想用 Compose 管理，官方镜像版是**自包含**的（不建 `.env`，所有参数直接写在 yml 里）：

```bash
# 先用编辑器把 docker-compose.hub.yml 里的 VAULT_ADMIN_PASSWORD_HASH 换成自己的口令哈希
docker compose -f docker-compose.hub.yml up -d
# 浏览器打开 http://<主机IP>:18080
```

> 该文件默认把 Web 映射到宿主 `18080`（避开常见的 8080 占用）、设备端口 `39231`；  
> 想用 8080 就把端口行 `18080:8080` 改成 `8080:8080`。源码构建版 `docker-compose.yml`  
> 仍走 `.env` 模式，两个文件互不影响。

从源码自行构建（可定制 / ARM 平台）：`cp .env.example .env && docker compose up -d --build`，详见 [3.2 部署步骤](#docker)。

**fnOS**

从 `releases/` 取 `kwinkvault_1.2.8_all_20261209.fpk` → 应用中心「手动安装」→ 桌面打开 → 创建保险库 → 保存恢复码。

两种形态后续都走同一套：[安装插件并配对](#pair) → [日常使用](#usage)。

---

## <a id="docker"></a>三、Docker 部署手册

### 3.1 前置条件

- Docker Engine + Compose v2（`docker compose version` 能输出版本）
- 两个端口可用：Web 管理（官方镜像 Compose 默认宿主 `18080`，`docker run` 与源码版默认 `8080`）、插件直连 `39231`；映射值写在 yml 或 `.env` 里，`8080` 被占用时见[排障速查](#trouble)
- 首次部署需要一个管理口令（只管 Web 界面，与保险库主密码无关）
- **同一台机器上不能同时运行 fnOS fpk 版**：两者都占用设备端口 `39231`，且数据互不共享，见[为什么不能兼用](#exclusive)

### 3.2 部署步骤

**方式 A · 官方预构建镜像（推荐）**

镜像 `kwink/kwinkvault:1.2.8`（同时发布 `latest`），`linux/amd64`，压缩后约 59 MB，  
基于 `node:22-alpine`，以非 root 用户 `node` 运行，内置健康检查。不需要源码，也不需要本地装 Node。  
两个 tag 当前 digest 均为 `sha256:ac307a874026909735dd13dbc9eaacdba69716892144285c610ccfa0d2786b11`。

```bash
docker run -d --name kwinkvault --restart unless-stopped \
  -p 8080:8080 -p 39231:39231 \
  -e VAULT_ADMIN_PASSWORD='换成一串强口令' \
  -v kwinkvault-data:/data \
  kwink/kwinkvault:1.2.8
```

或用随仓库提供的 Compose 文件（**自包含，不读 `.env`**，不本地构建）：

```bash
# 用编辑器打开 docker-compose.hub.yml，把 VAULT_ADMIN_PASSWORD_HASH 换成自己口令的 sha256（64 位十六进制）
docker compose -f docker-compose.hub.yml up -d
docker compose -f docker-compose.hub.yml ps
# 浏览器打开 http://<主机IP>:18080
```

`docker-compose.hub.yml` 里所有值都是直接写死的：`image: kwink/kwinkvault:1.2.8`、  
端口 `18080:8080` 与 `39231:39231`、管理口令、会话时长、`./data:/data` 数据卷。  
改端口 / 口令 / 版本一律直接编辑这个文件再重跑 `up -d`；源码构建版 `docker-compose.yml`  
仍使用 `.env`，两个文件互不影响、共用同一份 `./data/`。

> 改了宿主直连端口时，`docker run` 需自行加 `-e DEVICE_EXTERNAL_PORT=<宿主端口>`；  
> Compose 里也必须同步改 `DEVICE_EXTERNAL_PORT`，否则配对串里的端口是错的。  
> 升级把 `image` 的 `1.2.4` 改成新版本号即可（默认锁定版本，避免 `latest` 意外跨版本）。  
> 两种部署方式的 `./data/` 完全兼容，来回切换不丢数据。

> [!NOTE]  
> **宿主 8080 被占用**：`docker run` 只把 Web 映射改成 `-p 18080:8080`（容器内端口不动），浏览器开  
> `http://<主机IP>:18080`；`docker-compose.hub.yml` 默认就用的 `18080`，无需改动；  
> 源码构建版则在 `.env` 设 `WEB_PORT=18080` 后重跑 `up -d`。设备端口 39231 不变，配对串无需调整。  
> 上一次启动失败可能留下 `Created` 状态的同名容器，先 `docker rm -f kwinkvault` 再启动。

**方式 B · 从源码构建**

```bash
git clone git@gitee.com:cool_fashion_palace_2514978304/kwinkvault.git && cd kwinkvault
# 或直接解压源码包。GitCode 镜像见文末「关于与仓库」
cp .env.example .env
```

编辑 `.env`：

```dotenv
VAULT_ADMIN_PASSWORD=换成一串足够长的随机口令   # 必填
WEB_PORT=8080                                  # Web 界面宿主端口
DEVICE_PORT=39231                              # 插件直连宿主端口
VAULT_SESSION_TTL_HOURS=12                     # Web 会话有效期（小时）
VAULT_COOKIE_SECURE=0                          # 经 HTTPS 反代时改为 1
```

```bash
docker compose up -d --build
docker compose ps          # STATUS 应为 Up (healthy)
docker compose logs vault  # 看到 "独立部署模式已启用" 即正常
```

浏览器打开 `http://<主机IP>:8080`，输入管理口令，进入 Web 保险库。

> [!TIP]  
> 改了宿主端口映射不用担心配对串：`compose` 会自动把 `DEVICE_EXTERNAL_PORT` 设为宿主端口，  
> Web 端「复制配对串」生成的插件地址因此始终正确。手动 `docker run` 时请自行加  
> `-e DEVICE_EXTERNAL_PORT=<宿主端口>`。

**不用 compose 也可以：**

```bash
docker build -t kwinkvault:local .
docker run -d --name kwinkvault \
  -p 8080:8080 -p 39231:39231 \
  -e VAULT_ADMIN_PASSWORD='你的管理口令' \
  -v kwinkvault-data:/data \
  kwinkvault:local
```

### 3.3 端口与数据

| 端口      | 用途                              | 鉴权                        | 谁能访问   |
| ------- | ------------------------------- | ------------------------- | ------ |
| `8080`  | Web 管理界面 + Web API + WebSocket  | 管理口令 → HttpOnly 会话 Cookie | 需要管理的人 |
| `39231` | 插件配对 / 同步 API（仅 `/api/*`，不提供页面） | 配对码一次性兑换的 Bearer 设备令牌     | 浏览器插件  |

数据全部落在 `/data`（compose 默认挂到项目下 `./data/`）：

```
data/
├── vaults/
│   ├── vaults/uid-standalone/vault.json     # 保险库密文 + 同步元数据
│   ├── vaults/uid-standalone/devices.json   # 设备令牌的 sha256（无明文）
│   └── pairing.json                          # 未兑换的配对会话
└── backups/                                  # 每日密文快照（保留 7 天）
```

**这里没有任何明文密码。** 即便整卷被拷走，没有主密码也解不开条目。

### 3.4 常用运维

下表的 `docker compose` 命令对**源码构建版**直接可用；官方镜像版请统一加  
`-f docker-compose.hub.yml`（例如 `docker compose -f docker-compose.hub.yml logs -f vault`）。  
改配置时，源码版改 `.env`，官方镜像版改 `docker-compose.hub.yml`。

| 想做什么      | 命令                                                                                                                                                                    |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 看日志       | `docker compose logs -f vault`                                                                                                                                        |
| 重启        | `docker compose restart`                                                                                                                                              |
| 升级（官方镜像）  | 改 `docker-compose.hub.yml` 里 `image` 的版本号 → `docker compose -f docker-compose.hub.yml up -d`（`/data` 保留）                                                              |
| 升级（源码更新后） | `git pull && docker compose up -d --build`（`/data` 保留）                                                                                                                |
| 改管理口令     | 官方镜像版改 `docker-compose.hub.yml` 的 `VAULT_ADMIN_PASSWORD_HASH`（须为 64 位十六进制）→ `-f docker-compose.hub.yml up -d`；源码版改 `.env` 的 `VAULT_ADMIN_PASSWORD` → `up -d`（旧会话立刻失效） |
| 备份        | `docker compose stop && tar czf kv-backup.tgz data/ && docker compose start`                                                                                          |
| 停止 / 卸载   | `docker compose down`（**不会删除** `./data/`；要彻底删除才手动删目录）                                                                                                                 |
| 健康检查      | `curl http://127.0.0.1:18080/api/health`（官方镜像 Compose 默认端口；`docker run` 与源码版为 8080）→ `{"ok":true,"version":"1.2.8",...}`                                              |

> [!WARNING]  
> `docker compose down -v`、`docker volume prune`、删除 `./data/` 都会导致**数据不可恢复**（除非另有导出的密文备份）。  
> 备份请用 Web 端「设置 → 导出密文备份（JSON）」，它不依赖容器是否运行。

### 3.5 国内网络拉不到基础镜像

**用官方镜像（方式 A）完全不需要拉基础镜像**，直接从 Docker Hub 取现成镜像即可，这是国内网络下最省事的路径。

从源码构建时默认基础镜像是 `node:22-alpine`。若 `docker build` 卡在 `auth.docker.io` 或报 502，在 `.env` 里换国内镜像站即可，无需改任何文件：

```dotenv
BASE_IMAGE=docker.m.daocloud.io/library/node:22-alpine
```

```bash
docker compose up -d --build
```

手动 `docker build` 时等价写法：`docker build --build-arg BASE_IMAGE=<镜像地址> -t kwinkvault:local .`

镜像内**没有任何 apt / npm 安装步骤**，构建只需拉一个基础镜像 + 拷入 268KB 源码。


### 3.6 用 HTTPS 反向代理（可选，推荐公网/半公网场景）

只反代 `8080`；`39231` 是插件直连端口，插件没有网页登录态，**不要套需要登录态的网关**。

```nginx
server {
    listen 443 ssl;
    server_name vault.example.com;

    location / {
        proxy_pass         http://127.0.0.1:8080;
        proxy_set_header   Host $host;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        # 实时同步信号走 WebSocket，Upgrade 头不能少
        proxy_http_version 1.1;
        proxy_set_header   Upgrade $http_upgrade;
        proxy_set_header   Connection "upgrade";
    }
}
```

同时把会话 Cookie 设为 Secure 并重建容器：源码版在 `.env` 设 `VAULT_COOKIE_SECURE=1`，  
官方镜像版把 `docker-compose.hub.yml` 里 `VAULT_COOKIE_SECURE` 改成 `"1"`。  
插件地址仍是 `http://<主机IP>:39231`（或你为它单独配置的 TLS 终结），应用路径留空。

> [!NOTE]  
> 直接走 `http://192.168.x.x:8080` 属于浏览器「非安全上下文」，没有 `crypto.subtle`。  
> 本项目内置纯 JS 加密内核自动接管，输出与原生 WebCrypto **逐字节一致**，代价是解锁时派生密钥慢 1–3 秒 ——  
> 界面会显示「正在派生密钥…」，属预期行为，不是卡死。

### 3.7 独立模式的安全边界

| 防线   | 实现                                                              |
| ---- | --------------------------------------------------------------- |
| 伪造身份 | 独立模式**完全不读** `X-Trim-*` 头；局域网内伪造这些头不会获得任何权限                     |
| 会话令牌 | 32 字节随机值，`HttpOnly` + `SameSite=Lax` Cookie，前端 JS 读不到；服务重启即失效   |
| 口令爆破 | 同一 IP 连续 5 次错误锁定 60 秒；口令可用 sha256 哈希提供，避免 `docker inspect` 泄露明文 |
| 端口隔离 | Web 会话 Cookie 在 `39231` 端口**无效**，设备端口只认 Bearer 设备令牌             |
| 写操作  | 沿用同源 CSRF 校验 + 强制 `Content-Type: application/json`              |
| 数据   | 服务端只有密文；管理口令泄露 ≠ 保险库内容泄露（仍需主密码）                                 |

管理口令支持明文或 sha256 哈希两种写法，服务端二选一（`^[a-f0-9]{64}$` 校验哈希格式）。  
源码构建版 `docker-compose.yml` 默认用明文（`.env` 里的 `VAULT_ADMIN_PASSWORD`），  
想改用哈希就把该行换成 `VAULT_ADMIN_PASSWORD_HASH: "${VAULT_ADMIN_PASSWORD_HASH:?请设置口令的 sha256 十六进制}"`。  
官方镜像版 `docker-compose.hub.yml` **已默认使用 `VAULT_ADMIN_PASSWORD_HASH`**（仓库被 Git 跟踪，  
不放明文口令）：文件里的 64 个 0 只是占位值，能启动但登不进去，部署前必须换成自己的哈希。

生成方式：`printf '你的口令' | sha256sum`，取输出开头的 64 位十六进制串。

---

## <a id="fnos"></a>四、fnOS 应用安装（fpk）

> [!WARNING]  
> 安装前确认这台 NAS 上**没有运行 KwinkVault 的 Docker 容器**：两种形态只选其一，见[为什么不能兼用](#exclusive)。  
> 已用 Docker 的请先在原容器导出明文 CSV，卸载/停用后再按本章安装。

1. 取包：`releases/kwinkvault_1.2.8_all_20261209.fpk`（版本化归档，只新增不覆盖）
2. fnOS 应用中心 → **手动安装** → 选择该 fpk
3. 桌面打开「KwinkVault 密码管理器」→ 设置主密码 → **离线保存恢复码**
4. 插件配对见下一节；配对串里的地址是 `http://<NAS-IP>:39231`（设备直连端口），**应用路径留空**

> [!IMPORTANT]  
> 不要把插件地址填成 `http://<NAS-IP>:5666/app/kwinkvault`：飞牛统一网关对每个请求校验 NAS 网页登录态，  
> 插件没有网页会话，会拿到登录页 HTML 而不是 JSON（报 `BAD_RESPONSE`）。

排障入口：`cat /var/apps/kwinkvault/var/app.log`。

---

## <a id="pair"></a>五、安装浏览器插件并配对

### 5.1 安装

三端 zip 的唯一落点是 `releases/`（版本 `1.3.5` 归档：`kwinkvault-{chrome,edge,firefox}-1.3.5_20261209.zip`）；也可自行 `cd extension && node build.js` 构建 —— 产物同样直接归档到 `releases/`，`extension/dist/` 下只留解包目录形态（本地「加载已解压」调试用）。

| 浏览器     | 本地加载                                                            | 商店包（`releases/` 归档）                     |
| ------- | --------------------------------------------------------------- | --------------------------------------- |
| Chrome  | `chrome://extensions` → 开发者模式 → 加载已解压的 `extension/dist/chrome/` | `kwinkvault-chrome-1.3.5_20261209.zip`  |
| Edge    | `edge://extensions` → 开发人员模式 → 加载解压缩                            | `kwinkvault-edge-1.3.5_20261209.zip`    |
| Firefox | `about:debugging#/runtime/this-firefox` → 临时载入                  | `kwinkvault-firefox-1.3.5_20261209.zip` |

### 5.2 一键配对（推荐）

1. Web 端「**设置 → 浏览器插件配对**」→ 点「生成配对码」→ 点「**复制配对串**」
2. 插件弹窗 → 设置页 → 把整串粘进第一个输入框，地址自动填好
3. 插件提示配对成功 → 回 Web 端完成建库（若还没建）→ 插件点「重新检查保险库」

配对串格式：

```
kwinkvault://pair?base=http%3A%2F%2F192.168.1.10%3A39231&code=XXXX-XXXX-XXXX
```

配对码 **10 分钟有效、只能用一次**；兑换后插件持有独立的 Bearer 设备令牌，与 Web 会话完全解耦（重启容器、退出 Web 登录都不影响插件同步）。

手动填写时：地址填 `http://<主机IP>:39231`，**应用路径留空**。

### 5.3 状态与重新授权

| 插件右上角   | 含义 / 处理                                  |
| ------- | ---------------------------------------- |
| 绿色「已同步」 | 正常                                       |
| 「同步异常」  | 悬停看具体错误；多为地址写错、端口不通、令牌被吊销                |
| ⟳ 刷新按钮  | 令牌失效时点击，后台走授权页重新授权，恢复同步；用配对码连接的设备会兜底跳设置页 |
| 角标「1」   | 有登录凭据待处理，点开插件即可看到保存卡片                    |

---

## <a id="usage"></a>六、日常使用手册

### 6.1 首次：建库与恢复码

Web 端首次打开点「创建保险库」：设置主密码 → 选派生强度（默认 310,000 次 PBKDF2-SHA256）→ 确认已记忆主密码 → 创建。  
创建成功后弹出**恢复码**，它是忘记主密码时唯一的退路，**只显示这一次**，请打印或存进另一个密码库。

> [!WARNING]  
> 恢复码明文从不上传，服务端只持有「用它包裹 vaultKey 的密文」。  
> 丢了它 + 主密码，任何人都救不回来，包括开发者。

#### <a id="import-guide"></a>从其他密码管理器导入

从 Bitwarden、1Password、LastPass、KeePass 等工具迁过来，走**明文 CSV 导入**这一条路。  
导入器按**表头列名**识别格式，因此多数工具导出的 CSV 直接可用；表头对不上的，见下方「其他格式怎么办」。
整个流程分三步：**在旧工具里导出 CSV → 在 KwinkVault 里导入 → 核对并清理源文件**。

**第一步：在旧工具里导出 CSV**

| 来源                               | 导出操作                                                                                                | 导出的表头                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Bitwarden                        | 桌面端或网页端 →「导出」→ 选「CSV 格式」→ 输入主密码 → 得到 `bitwarden_export.csv`                                         | `folder,favorite,type,name,notes,fields,login_uri,login_username,login_password,login_totp` |
| Chrome / Edge                    | 浏览器地址栏输入 `chrome://passwords`（Edge 输 `edge://passwords`）→ 右上角「⋮」→「导出密码」→ 选 CSV → 得到 `Passwords.csv` | `name,url,username,password,note`                                                           |
| 1Password / LastPass / KeePass 等 | 用各自的「导出 → CSV」功能                                                                                    | 表头各异，见下方说明                                                                                  |

**第二步：在 KwinkVault 里导入**

1. 浏览器打开 Web 端（Docker 形态 `http://<主机IP>:8080`，fnOS 形态走桌面图标），用主密码解锁。
2. 进「**设置 → 备份与迁移**」，展开「**从其他密码管理器迁移**」。
3. 点「**选择 CSV 文件**」，选中上一步导出的 CSV。导入器会按表头自动识别格式，**无需手动指定**。
4. 弹出「确认导入」窗口：核对**识别格式**是否正确（应为「Bitwarden 导出 CSV」或「Chrome / Edge 密码导出 CSV」）、**解析条数**是否与旧工具里的条数大致相符，抽查前 8 条的标题和用户名对不对。
5. 确认无误点「导入 N 条」，完成后页面提示「✅ 已导入 N 条记录」。

**第三步：核对并清理**

- 导入是**新增条目**，不是覆盖。旧工具里的同名条目不会被替换，导入后是两套并存，靠「查重合并」归并（见 6.2）。
- 导入完成后，**立即删掉旧工具导出的 CSV 文件**（它含全部明文密码），并清空旧工具的回收站与云端备份。
- 确认新库里数据无误后，再决定是否卸载旧工具。

**各来源的导入效果**

| 来源            | 会带过来                    | 不会带过来 / 需手动补                                                                                                                                  |
| ------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Bitwarden     | 标题、用户名、密码、网址、备注、TOTP    | **收藏标记 `favorite` 不导入**；**文件夹 `folder` 不映射为分类**，需导入后手动归类；`fields` 列的自定义字段不导入；安全笔记 / 卡片 / 身份类条目会作为一条普通记录导入，原 notes 内容保留（为空时标注「非登录条目，原内容未完整迁移」） |
| Chrome / Edge | 标题、网址、用户名、密码、备注         | 不含 TOTP 与分类，需要的条目导入后手动补                                                                                                                       |
| 本应用 CSV       | 标题、用户名、密码、网址、TOTP、备注、分类 | 自定义字段不在 CSV 列里，迁移前需另行核对                                                                                                                       |

**其他格式怎么办**

表头与上述三种都对不上时，导入器会直接报「无法识别的 CSV 格式」。处理办法是**把源 CSV 手工改表头**成下面任意一种，再导入：

- 想当 Chrome 格式用：把列名改成 `name,url,username,password,note`（`name` 放标题，`url` 放网址）
- 想当 KwinkVault 格式用：把列名改成 `title,username,password,url,totp,notes,category`

列名匹配不区分大小写，空格、下划线、连字符会被视为等价（`login_username`、`Login Username`、`loginusername` 都能识别），但**列的顺序无所谓**，按名字取不按位置取。

> [!TIP]  
> 导入器按**列名**取值而非列位置，所以不同版本的导出文件列顺序变了也能正确解析；密码里含逗号、引号、换行同样能被正确拆解。

**导入失败时**

| 现象              | 原因                                  | 处理                       |
| --------------- | ----------------------------------- | ------------------------ |
| 「无法识别的 CSV 格式」  | 表头与三种格式都不匹配                         | 按上表改表头                   |
| 「解析失败：文件为空」     | 选错文件，或源文件不是 CSV                     | 确认文件后重选                  |
| 「没有解析出任何条目」     | 表头正确但数据行全空，或旧工具导出的是加密/压缩格式          | 换用该工具的纯 CSV 导出           |
| 提示「跳过 N 条不完整记录」 | 这些行**有内容但既无标题、也无密码、也无用户名**，多为文件夹占位行 | 属正常，可忽略；数量异常时回源文件核对      |
| 导入的网址不对         | 源 CSV 里一个单元格塞了多个网址                  | 导入后用「＋ 添加网址」补齐；多个网址仅取第一个 |

> [!WARNING]  
> 导入走的是**明文 CSV**，文件在你导出到导入之间的这段时间里是**未加密**的。  
> 请在本地磁盘上完成导出与导入，不要经过聊天软件、网盘或邮件中转；导入完成后立刻删除源文件。  
> 需要的是**离线存档**（同一保险库、可解密回原样）而非迁移时，请改用「导出密文备份（JSON）」，见[备份与灾难恢复](#backup)。

### 6.2 条目管理

- **新建 / 编辑**：标题、用户名、密码、备注、TOTP、自定义字段
- **字段模板（1.2.7 新增）**：设置页定义一组常用自定义字段名；新建或编辑条目时一键套用，只补齐缺失字段，不覆盖已填内容。模板定义加密后随保险库跨端同步，浏览器插件也能套用
- **分类（1.2.7 新增）**：每条记录可归入一个分类；列表可按分类筛选，关键词搜索覆盖分类名，分类改名或删除会同步改写相关条目。分类与模板一样加密随库同步，并进入本应用 CSV 的 `category` 列
- **编辑器内直接新建模板 / 分类（1.2.8 新增）**：条目编辑页的「套用模板」旁点「＋ 新建模板」、分类旁点「＋ 新建分类」，就地展开表单，不用跳去设置页。表单在编辑器内部展开，**不会清掉已填的标题密码**；新建模板时字段名会按当前条目已填的自定义字段**预填**，建完自动套用到本条目；新建分类建完自动选中。两者都加密后随保险库同步，插件端随即可见  
- **插件端同样支持（插件 1.3.5 新增）**：浏览器弹窗的编辑器里也有「＋ 新建模板」「＋ 新建分类」，交互与 Web 端一致；定义加密后随保险库同步，两端互通
- **多个网址**：条目编辑页点「＋ 添加网址」，同一账密适用于多个站点时不再重复建条目；CSV 导入导出、搜索、填充匹配全部覆盖多网址
- **查重合并**：插件弹窗右上角或 Web 端列表底部「查重合并」，把用户名+密码完全相同的条目归组，网址归拢到最早创建的那条，其余删除（修改历史可恢复）
- **搜索**：标题 / 用户名 / 网址

### 6.3 自动填充与匹配排序

在登录框聚焦时，插件按「当前站点」给出候选，**排序精确到 (域名/IP) + 端口**：

| 优先级 | 匹配情况                        |
| --- | --------------------------- |
| 最高  | 同 host + 同端口 + 路径前缀命中       |
| 高   | 同 host + 同端口                |
| 中   | 同 host 异端口 / `www` 等价 + 同端口 |
| 低   | 同注册域的子域 + 同端口 / 域亲和异端口      |

插件弹窗列表里，当前标签页所属站点的条目置顶并标「本站」。同一主机不同端口（如 `:8080` 与 `:80`）分别保存、分别提示、互不合并。

### 6.4 保存 / 更新登录信息

登录动作发生的瞬间同步捕获凭据（兼容 SPA `fetch` 登录、点击式登录、密码框回车、表单跳转），三条通道互为兜底：

1. **页内气泡**：密码框旁弹「保存登录信息？」/「更新登录信息？」，45 秒自动隐藏；SPA 原地弹，跳转后在新页面重现
2. **工具栏角标「1」**：不受页面跳转影响，随时可点开
3. **插件弹窗保存卡片**：锁定状态下也暂存，解锁后出卡片

三个动作：「保存 / 更新」「忽略」「一律不」（把该站点 host+端口 拉黑，此后不再提示）。  
若同账密条目已存在，默认提示「**并入该条目**」而不是新建重复项。

**接管浏览器密码管理器（插件 1.3.5 新增）**：装上插件后，浏览器自带的「保存密码？」提示会被关掉，登录捕获统一走 KwinkVault —— 与 Vaultwarden 等同类插件的做法一致。插件「设置 → 行为」里有一个**「接管浏览器密码管理器」**开关，**默认开启**，可随时关掉把控制权交还浏览器。

| 浏览器 | 支持情况 |
|---|---|
| Chrome 38+ / Edge 79+ / Firefox 56+ | 支持，可接管 |
| Safari | **不支持**（浏览器未开放该 API），开关自动禁用并说明原因 |

> [!NOTE]
> 接管的只是「**要不要提示保存**」这一层。两个边界要清楚：
> 1. **浏览器里已存的旧密码搬不过来** —— 扩展没有读取浏览器密码库的权限（Chrome 的 `passwords` 接口只能删不能读）。需要迁移请在浏览器里导出 CSV，再用 Web 端「备份与迁移 → 从其他密码管理器迁移」导入；
> 2. **浏览器地址栏的自动填充下拉仍可能显示旧密码** —— 那是自动填充开关管的事，不在接管范围内。确认迁移完成后，可在浏览器里删掉旧条目。

### 6.5 同步与冲突

插件与 Web 端是**对等客户端**，一轮同步固定「拉 → 推 → 再拉」，以最后拉回的数据为准。  
冲突时记录整体加密、无法字段级合并：本地新则覆盖；服务端新则接受服务端版本，**本地改动另存为「（冲突副本）」**，任何一边都不会被静默丢弃。  
Web 端变更由 WebSocket 推 seq 信号触发，插件由定时拉取触发（MV3 service worker 会被休眠）。

### 6.6 锁定、退出、导入导出

| 操作       | 位置                       | 效果                                                                                         |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| 锁定       | Web 顶栏 / 插件弹窗            | 立即清除本机会话里的 vaultKey，需重新输主密码                                                                |
| 退出       | Web 顶栏（仅 Docker 独立模式）    | 结束管理会话，回登录页；**不影响已配对插件**                                                                   |
| 导出密文备份   | 设置 → 备份与迁移               | JSON，纯密文；**仅适合同一保险库**的离线存档 / 文件级恢复                                                         |
| 导出明文 CSV | 设置 → 备份与迁移               | 明文，**跨形态迁移的唯一推荐方式**，用完删除文件                                                                 |
| 导入密文备份   | 设置 → 备份与迁移               | 只导入条目密文；跨库因 `vaultKey` 不同会静默失败，见[为什么不能兼用](#exclusive)                                      |
| 导入 CSV   | 设置 → 备份与迁移 →「从其他密码管理器迁移」 | 支持 KwinkVault / Bitwarden / Chrome / Edge 导出的 CSV，导入前预览条数；操作指引见[从其他密码管理器导入](#import-guide) |

---

## <a id="backup"></a>七、备份与灾难恢复

**推荐顺序：Web 端导出密文备份 → 再备份 `/data` 卷。** 前者是自包含的单文件，数据格式跨形态一致，  
适合**同一保险库**的离线存档与文件级恢复；**换形态（Docker ↔ fnOS）请改用明文 CSV 导出后在新库导入**，  
原因与步骤见[为什么不能兼用](#exclusive)。

| 场景                | 处理                                              |
| ----------------- | ----------------------------------------------- |
| 容器被删但 `./data/` 在 | 重新 `docker compose up -d --build`，数据自动加载；插件令牌保留 |
| 主密码忘了             | 用恢复码在解锁页重置；成功后**换发新恢复码**，旧的立即作废                 |
| 恢复码丢了但还能解锁        | 设置 → 重新生成恢复码，旧的立即作废                             |
| 主密码 + 恢复码都丢了      | 不可恢复。若有密文备份，也仍需二者之一                             |
| 升级后异常             | `/data` 未动，可回退到旧镜像/旧 fpk；Web 端密文备份兜底            |

---

## <a id="trouble"></a>八、排障速查

| 现象                                                                   | 常见根因 / 处理                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同时装了 fpk 和 Docker：第二个服务起不来、插件连上是空库、新条目在另一边看不到                        | 两种形态**互斥**，见[为什么不能兼用](#exclusive)。只保留一套：原形态导出明文 CSV → 停掉并卸载其中一套 → 另一套建库后导入 CSV → 重新配对插件。两套不会自动同步，也不要把 fpk 的 `data` 目录直接挂给容器                                                                                                                                                                                                                                                                                       |
| `docker run` 报 `failed to bind host port ... address already in use` | 宿主 `8080` 被别的容器 / 进程占用（Docker Desktop 上常见于另一个正在运行的容器）。先查占用者：`docker ps -a --format '{{.Names}} {{.Ports}}'`、`netstat -ano \| findstr :8080`。推荐**只改宿主 Web 映射**为 `-p 18080:8080 -p 39231:39231`，浏览器开 `:18080`；设备端口不动则配对串不变（`docker-compose.hub.yml` 默认已是 `18080`；源码版在 `.env` 设 `WEB_PORT=18080` 后重跑 `up -d`）。别改容器内 `8080/39231`，也别用 `docker compose down -v`。上次启动失败可能留下 `Created` 的同名容器，先 `docker rm -f kwinkvault` |
| 容器起不来，日志提示「需要管理口令」                                                   | 源码构建版 `.env` 没设 `VAULT_ADMIN_PASSWORD`（或 HASH）；独立模式强制要求。官方镜像 Compose 内置的是占位哈希（64 个 0，格式合法所以能启动、但登不进去），把 `docker-compose.hub.yml` 里 `VAULT_ADMIN_PASSWORD_HASH` 换成自己口令的 sha256（64 位十六进制）即可；写错成非 64 位 hex 会被服务端拒绝启动                                                                                                                                                                                                 |
| 打开 Web 一直是登录页，输对口令也回登录页                                              | 会话 Cookie 没带上：检查是否经 HTTPS 反代却没设 `VAULT_COOKIE_SECURE=1`；或浏览器禁用了 Cookie                                                                                                                                                                                                                                                                                                                                            |
| 登录接口 429                                                             | 连续 5 次错误触发 60 秒锁定，等一会再试                                                                                                                                                                                                                                                                                                                                                                                           |
| 页面样式全丢 / 图标破图                                                        | Docker 形态也可能是把 `GATEWAY_PREFIX` 改成了非空值却没配好 `<base>`；独立部署应保持 `none`                                                                                                                                                                                                                                                                                                                                                |
| 创建/解锁特别慢（数秒）                                                         | 非安全上下文（HTTP + 局域网 IP）走纯 JS PBKDF2，比原生慢 10–30 倍，属预期；想快可上 HTTPS 或降低派生强度                                                                                                                                                                                                                                                                                                                                             |
| 插件提示 `BAD_RESPONSE` / 一直「配对中」                                        | 地址填成了网关注口或应用路径没留空；改用一键配对串，地址应为 `http://<IP>:39231`                                                                                                                                                                                                                                                                                                                                                                |
| 插件连不上                                                                | `curl http://<IP>:39231/api/health` 应返回 JSON；检查宿主端口映射、防火墙、配对码是否过期（10 分钟）                                                                                                                                                                                                                                                                                                                                          |
| 配对成功但提示「保险库还没创建」                                                     | 正常中间态：去 Web 端建库，回插件点「重新检查保险库」，不浪费配对码                                                                                                                                                                                                                                                                                                                                                                              |
| 改了宿主端口后配对串地址不对                                                       | `DEVICE_EXTERNAL_PORT` 要等于宿主端口；compose 已自动处理，手动 `docker run` 需显式传                                                                                                                                                                                                                                                                                                                                                 |
| Web 端复制配对码/恢复码没反应                                                    | 非安全上下文下 `navigator.clipboard` 不可用；界面会降级到选中文本提示手动 Ctrl+C                                                                                                                                                                                                                                                                                                                                                           |
| fnOS：打开 502 / 安装脚本错误                                                 | 看 `/var/apps/kwinkvault/var/app.log`；多为脚本 CRLF/BOM 或 node 路径，打包门禁已拦，手工改过需重跑构建                                                                                                                                                                                                                                                                                                                                     |
| fnOS：页面白屏、点什么都没反应                                                    | `lib/*.js` 全局名撞名或 `[hidden]` 遮罩；跑 `node tools/test-gateway.mjs` 与 `tools/browser-verify.mjs` 定位                                                                                                                                                                                                                                                                                                                   |

日志入口：Docker `docker compose logs -f vault`；fnOS `cat /var/apps/kwinkvault/var/app.log`。

---

<a id="verify"></a>


## 九、真机验证清单（请按项确认）

> 以下项目需要真实设备 / 真实浏览器环境，由你执行；我这边只完成了本地协议级与容器级验证（见 10.5「本次验证记录」）。
> 每项都写明了「怎么算通过」和「出问题时请把什么信息给我」。
> **验证前请确认只部署了一种形态**（Docker 或 fpk），见[为什么不能兼用](#exclusive)。

| # | 做什么 / 怎么操作 | 看到什么算通过 | 出问题时请给我 |
|---|---|---|---|
| 1 | `cp .env.example .env`，改好口令，`docker compose up -d --build`，再 `docker compose ps` | STATUS 为 `Up (healthy)`；`logs` 有「独立部署模式已启用」 | `docker compose logs vault` 全文 |
| 2 | 浏览器打开 `http://<局域网IP>:8080` | 出现「登录管理界面」，页面样式完整 | 截图 + 浏览器 Console 报错 |
| 3 | 输入管理口令登录 | 进入保险库界面，顶栏显示版本号 v1.2.8 与「退出」按钮 | 截图 + Console 报错 |
| 4 | 首次创建保险库，抄下恢复码 | 创建成功，解锁后能新建条目 | 截图 + 报错原文 |
| 5 | 局域网 IP（非 localhost）下解锁 | 显示「正在派生密钥…」，1–3 秒后正常解锁 | 截图 + 耗时描述 |
| 6 | 设置 → 生成配对码 → 复制配对串 → 粘进插件设置页 | 插件状态变绿「已同步」，Web 端设备列表出现新设备 | 插件 options 页 Console 输出 + 配对串（可隐去 code） |
| 7 | 在一个测试登录页输入新账密并点登录 | 页内气泡/角标/弹窗卡片至少一处出现保存提示；保存后 Web 端能看到 | 站点 URL（可脱敏）+ 页面截图 |
| 8 | `docker compose restart` 后刷新 Web 与插件 | Web 需重新输管理口令；**插件无需重新配对**且数据完整 | `docker compose logs vault` + 插件状态截图 |
| 9 | 改 `.env` 的 `DEVICE_PORT` 为非 39231 后重建，重新生成配对串 | 配对串里的端口与新宿主端口一致，插件能配对 | 新旧配对串（隐去 code）+ `.env` 端口项 |
| 10 | fnOS 装 1.2.4 fpk（回归） | 桌面打开正常、原数据完整、插件无需重新配对 | `/var/apps/kwinkvault/var/app.log` + 截图 |
| 11 | 在**另一台没构建过镜像、且没有 `.env` 的机器**上 `docker pull kwink/kwinkvault:1.2.8`，把 `docker-compose.hub.yml` 里的 `VAULT_ADMIN_PASSWORD_HASH`（占位值 64 个 0）换成自己口令的 sha256，再 `docker compose -f docker-compose.hub.yml up -d`，浏览器开 `http://<局域网IP>:18080` | 匿名拉取成功、无需 `.env` 即可启动、容器 `Up (healthy)`、`/api/health` 返回 `v1.2.8`、管理口令能登录；`docker image inspect kwink/kwinkvault:1.2.8 --format '{{json .RepoDigests}}'` 的 digest 与手册 3.2 一致 | `docker pull` 完整输出 + `docker compose -f docker-compose.hub.yml config` + `logs vault` 全文 |
| 12 | 在宿主 `8080` 已被占用的机器上，先 `docker rm -f kwinkvault` 清掉失败残留，再改用 `-p 18080:8080 -p 39231:39231` 启动（`docker-compose.hub.yml` 默认就是 18080，无需改配置），浏览器开 `http://<局域网IP>:18080`，最后用该容器生成配对串配对插件 | 容器 `Up (healthy)`、Web 管理口令可登录、配对串里的设备端口仍是 `39231`、插件状态变绿 | `docker ps -a` 输出 + `docker logs kwinkvault` 全文 + 浏览器 Console 报错 |

---

<a id="dev"></a>

## 十、开发者文档

> **完整版本变更清单见本文的[更新说明](#updates)一节**
> —— 本 README 面向使用者与部署，开发者视角的完整要点另见 [`docs/开发说明文档.md`](docs/开发说明文档.md)，
> 三者与 `manifest` 的 `changelog` 字段、`releases/build-log.json` 保持一致。

### 10.1 目录结构

```
kwinkvault/
├── shared/                       # 加密唯一事实来源（vault-crypto.js + subtle-shim.js）
├── kwinkvault/                   # fpk 包源码（fnpack build 输入）
│   ├── manifest                  # 包名 / 版本 / 网关与端口声明
│   ├── cmd/ config/ wizard/      # 生命周期脚本、权限、安装向导
│   └── app/server/               # 零第三方依赖 Node.js 服务
│       ├── server.js             # 双入口：Web/网关 + 设备直连端口
│       ├── lib/                  # api / auth / standalone-auth / store / pairing / ws
│       └── public/               # 前端（原生 JS，无构建步骤）
├── extension/                    # 一套源码构建三端插件
├── releases/                     # 唯一构建产物落点（fpk + 插件 zip + build-log.json）
├── tools/                        # 测试、门禁、假网关、打包与镜像发布脚本
├── Dockerfile / docker-compose.yml / docker-compose.hub.yml
├── .env.example / .dockerignore
└── docs/                         # 更细的专项文档（见文末）
```

### 10.2 加密与同步模型（要点）

| 层 | 算法 |
|---|---|
| 主密钥派生 | PBKDF2-SHA256，默认 310,000 次，每库独立随机盐 |
| 密钥分层 | HKDF-SHA256（`fnosvault:v1` / `:enc` / `:hash` / `:recovery` —— **协议常量永不改**，改了旧数据解不开） |
| 保险库密钥 | AES-GCM 256 随机 32 字节，由主密码包裹后存服务端 |
| 条目加密 | AES-GCM，AAD 绑定条目 id；内容摘要 HMAC-SHA256 截断 192bit |
| 恢复码 | 160bit 熵，Crockford Base32，独立 KDF，与主密码密钥不可互推 |
| TOTP | RFC 6238 / SHA-1 / 6 位 / 30 秒 |

改主密码只需重新包裹 `vaultKey`，**条目无需重加密**。服务端可见的只有
`{ id, rev, updatedAt, deleted, origin, contentHash, ct: { iv, ct } }` —— 去重与并发控制都不需要明文。

**双加密后端**：安全上下文（`https://` / `localhost`）走原生 WebCrypto；普通 HTTP + 局域网 IP 走自研纯 JS 内核
（`shared/subtle-shim.js`）。两条路径输出逐字节一致（官方向量 + 交叉验证测试）。
改动加密代码前必读：`shared/` 两个文件会内联进**同一个顶层作用域**，顶层重名会互相覆盖；
`node tools/build-fpk.js --check` 会拦截重名。

同步固定「拉 `GET /api/sync/changes?cursor=N` → 推 `POST /api/sync/push`（带 `baseRev` + 幂等键）→ 再拉」，
第 3 步是关键：推送结果不作为真相。

### 10.3 测试与构建

```bash
# 单元测试（不需要起服务）
node tools/test-crypto.mjs
node tools/test-csv.mjs
node tools/test-import-guide.mjs         # 导入指引断言（README 6.1 的每条说法都有实测背书）
node tools/test-no-webcrypto.mjs       # 模拟装机环境：无 crypto.subtle
node tools/test-subtle-shim.mjs        # 纯 JS 内核 vs 原生 WebCrypto 逐字节交叉验证
node tools/test-gateway.mjs            # 网关前缀 / 相对路径静态解析
node tools/test-standalone.mjs         # 独立部署形态（自启自停，35 条断言，含负向用例）
node tools/verify-extension-zip.mjs    # 插件发布包完整性校验（结构/版本/关键文件/载荷比对）
node tools/test-extension-popup.mjs    # 插件端 E2E：真实 Chromium 加载解包目录，实测接管与新建模板/分类

# 本地起服务（fnOS 形态）
cd kwinkvault/app/server
VAULT_DATA_DIR=./.dev-data PORT=8787 GATEWAY_PREFIX=/app/kwinkvault node server.js
# 另开终端：
node tools/smoke-test.mjs                       # 服务端需保持默认限流

# 假网关（强烈建议，复刻飞牛「只转发前缀内请求」的行为）
MSYS_NO_PATHCONV=1 node tools/fake-gateway.mjs --port=8899 --upstream=127.0.0.1:8787
node tools/test-gateway.mjs http://127.0.0.1:8899/app/kwinkvault

# 插件构建（三端目录 + 三个可上传商店的 zip）
cd extension && node build.js

# 打包前检查 / 出 fpk（自动递增版本 + 归档 releases/）
node tools/build-fpk.js --check
node tools/build-fpk.js
```

> **必须跑「非安全上下文」那一遍**：`localhost` 是安全上下文，只测回环地址
> 「加密内核缺失」永远测不出来（本地全绿、装机必炸）。服务与假网关都要监听局域网地址，
> 见 `tools/browser-verify.mjs` 与 `tools/probe-secure-context.mjs`。

`build-fpk.js` 会拦截装到 NAS 才暴露的问题：CRLF/BOM、可执行权限、启动入口、node PATH、
版本号三处一致、开发残留进包、`<base href>` 缺失、`lib/api.js` 未收口为 IIFE、`[hidden]` 兜底缺失、
包内 crypto 与 `shared/` 不一致。

### 10.4 版本与产物规则

- 每次 `node tools/build-fpk.js` 自动递增 `manifest.version`（默认 patch），同步更新 `lib/api.js` 的 `APP_VERSION`；版本号与 Git tag 强绑定，已存在的 tag 直接拒绝复用
- **NAS 应用版本（当前 1.2.8）与插件版本（当前 1.3.5）独立演进**，允许不同
- 所有 `.fpk` / 插件 zip 只落 `releases/`，命名 `<appname>_<version>_<platform>_<日期>.fpk`，**只新增不覆盖**
- 插件 zip 由 `extension/build.js` 自动归档，命名 `kwinkvault-<target>_<version>_<日期>.zip`；同一天重复构建时按**载荷内容哈希**判重，内容一致则复用既有包，不产生 `_1` / `_2` 重复品（zip 内嵌构建时间戳，字节级 md5 每次都变，不可用于判重）
- `node tools/verify-extension-zip.mjs` 校验三端 zip：结构、manifest 版本、关键文件、新功能标记，并与 `releases/` 归档做逐字节载荷比对
- 每次构建追加一条 `releases/build-log.json`；版本化产物与构建记录须提交 Git 留档
- 常用参数：`--bump minor` / `--set-version X.Y.Z` / `--tag` / `--check` / `--no-bump`
- Docker 镜像用 `bash tools/publish-image.sh` 发布：版本同样从 `manifest.version` 读取，同时打 `:版本` 与 `:latest`，避免镜像 tag 与 fpk 版本漂移；脚本不接触口令，前置条件是本机已 `docker login`

### 10.5 本次验证记录（本地实测，非真机）

| 项目 | 结果 |
|---|---|
| 独立模式冒烟 `tools/test-standalone.mjs` | 35 通过 / 0 失败（含伪造 X-Trim 头、跨端口提权、缺口令拒绝启动、限流） |
| fnOS 原生回归 `tools/smoke-test.mjs` | 39 通过 / 0 失败 |
| 网关链路 `tools/test-gateway.mjs`（含活体） | 23 通过 / 0 失败 |
| 加密 / CSV / 无 WebCrypto / shim 单测 | 43 / 37 / 22 / 35 通过，0 失败 |
| 模板与分类新增验证 | `tools/test-extras.mjs` 9 通过 / 0 失败；`tools/test-extras-api.mjs` 13 通过 / 0 失败（含未登录、Cookie 跨端口无效、非法密文 400、密文落盘不含明文）；本地浏览器 E2E 实测模板新建、套用两个字段、分类新建、条目保存与分类筛选均通过 |
| 开发文档同步（2026-12-09） | README 补独立「更新说明」章节（原先仅在第十章放指路块，不满足铁律 0-D「主文档须有一节独立更新说明且位置靠前」）；六份文档的更新说明标题统一为「更新说明」；按 `releases/build-log.json` 实物比对纠正 1.2.0/1.2.1 日期（原写 10-02 / 10-18，实为 10-16 / 10-19）与 1.2.5 条目（原记成插件归档，实为纯版本递增 —— 解包对比 1.2.4 与 1.2.5 的 fpk，应用层仅 `api.js` 的 `APP_VERSION` 一行不同）；`manifest` 的 `changelog` 补齐 1.2.5/1.2.6/1.2.7 三条，与文档一致；README / 开发说明文档 / build-log 三处版本与日期经脚本校验完全一致；全部 8 份 Markdown 的表格结构与相对链接经脚本校验 0 问题 |
| 导入指引断言 | `tools/test-import-guide.mjs` 37 条断言全部通过：覆盖 Bitwarden / Chrome 表头识别、列名大小写与分隔符等价、folder 不映射分类、favorite 与 fields 不导入、非登录条目降级规则、多网址仅取首个、全空行与文件夹占位行的跳过计数、错误文案 |
| 插件端 E2E（1.3.5） | `node tools/test-extension-popup.mjs` 29 通过 / 0 失败：真实 Chromium 加载 `extension/dist/chrome` 后实测 —— `privacy.services.passwordSavingEnabled` 读写闭环（关掉后读回 false、可复位回 true、`levelOfControl=controlled_by_this_extension`）；设置页接管开关默认勾选、切换会发 `SET_TAKEOVER` 并有反馈；编辑器内「＋ 新建模板」「＋ 新建分类」就地展开且编辑器不消失；分类/模板经 `SAVE_EXTRAS` 落库后自动选中、自动套用；字段为空时给出明确报错且不写入；编辑已有记录时字段名按该记录预填（实测 `["绑定手机","备用邮箱"]`）；无 JS 运行时错误 |
| 插件发布包（1.3.5） | `node tools/verify-extension-zip.mjs` 全项通过：三端 zip 各 18 个条目、manifest 版本 1.3.4、`manifest.json` 位于根目录、模板套用与分类与 extras 标记齐全、布局修复样式在位；`releases/` 三份归档与 `extension/dist/` 目录逐字节载荷比对一致 |
| Docker 镜像构建 | 成功：实测拉取官方 `node:22-alpine` 并完成构建，产物 `linux/amd64`、非 root、OCI 元数据齐全；构建上下文 156.39kB |
| 官方镜像发布（1.2.8） | `kwink/kwinkvault:1.2.8` 与 `:latest` 已推送 Docker Hub 公开仓库，两者 digest 同为 `sha256:67755d243a9f1c3350b1f1981e95ee08fa48cdd68f64c9c33d3db12f8227263f`；删掉本地镜像后**匿名实拉成功**、digest 一致；容器 `Up (healthy)`、`/api/health` 返回 `v1.2.8`；镜像内 `app.js` 实测含编辑器内新建模板/分类入口 |
| 官方镜像发布（1.2.7） | `kwink/kwinkvault:1.2.7` 与 `:latest` 已推送 Docker Hub 公开仓库，两者 digest 同为 `sha256:ac307a874026909735dd13dbc9eaacdba69716892144285c610ccfa0d2786b11`；版本由 `kwinkvault/manifest` 读取，未手写 |
| 官方镜像发布（历史 1.2.4） | `kwink/kwinkvault:1.2.4` 与 `:latest` 曾推送 Docker Hub 公开仓库，digest `sha256:02ec8568…cf28`；当时删掉本地镜像后匿名实拉成功、镜像可运行（Node v22.23.4） |
| 最终镜像容器级安全断言 | 未登录 API 401 / 伪造 `X-Trim-Userid` 401 / 错口令 401 / 设备端口不认 Web 会话 Cookie 401 / 未登录首页返回登录页 / 正确口令 200 且 `Set-Cookie: HttpOnly; SameSite=Lax` —— 6 项全通过 |
| 宿主 8080 冲突解法 | 本机实测：8080 被另一容器占用时，改用 `-p 18084:8080 -p 39231:39231` 启动成功；health 返回 `v1.2.4`、管理口令登录 200、设备端口仍监听 39231（配对串无需改动） |
| `docker compose up -d --build` 主路径 | 实测通过：`config` 变量展开正确（`BASE_IMAGE` / `DEVICE_EXTERNAL_PORT` / 端口映射），容器启动后 health 返回 `v1.2.4`，管理口令登录 200 |
| `docker compose -f docker-compose.hub.yml up -d` | 实测通过：先删除本地 `1.2.4` 镜像，compose 自动从 Docker Hub 拉取；容器 health 返回 `v1.2.4`，管理口令登录 200 |
| hub Compose 自包含改造（不依赖 `.env`） | 实测通过：项目目录无 `.env`、清空全部相关环境变量后 `config` 展开无 `${}` 残留；直接 `up -d` 容器 `Up (healthy)`，health 返回 `v1.2.4`、占位口令登录 200 且 `Set-Cookie: HttpOnly; SameSite=Lax`、未登录 API 401、设备端口不认 Web 会话 401 |
| 容器内协议级冒烟 | 13 通过 / 0 失败；容器 `healthy`；`/data/vaults/uid-standalone/vault.json` 正常落盘 |
| 编辑器内新建模板与分类（1.2.8） | 本地浏览器 E2E 实测：编辑页展开「＋ 新建模板」内联表单，字段名按当前条目已填的自定义字段预填，保存后自动套用并新增 2 个字段行；展开「＋ 新建分类」输入名称即建并自动选中；两条路径下编辑器已填的标题密码均未丢失；保存条目后设置页显示「E2E 模板 · 2 字段」与「E2E 工作」，列表条目带分类徽标 |
| fpk 包内自检（1.2.8） | `releases/kwinkvault_1.2.8_all_20261209.fpk` 已生成；`APP_VERSION=1.2.8` 与 manifest 一致，包内 `standalone-auth.js`、`login.html` 与加密兜底均在位 |
| fpk 包内自检（1.2.7） | `releases/kwinkvault_1.2.7_all_20261208.fpk` 已生成；`APP_VERSION=1.2.7` 与 manifest 一致，包内 `standalone-auth.js`、`login.html` 与加密兜底均在位 |
| fpk 包内自检（历史 1.2.4） | v1.2.4、`APP_VERSION=1.2.4`、`standalone-auth.js` 与 `login.html` 均打进包内 |

---

<a id="limits"></a>

## 十一、已知限制

- 主密码 + 恢复码同时丢失 = 数据永久不可恢复，无后门
- 插件默认把 vaultKey 缓存在本机（`chrome.storage.local`），防网页读取，防不了能读浏览器 profile 的人；设置里可关「记住保险库密钥」
- iframe 登录表单不识别（`all_frames: false`）、Shadow DOM 内的表单识别不到
- 「一律不」拉黑的站点暂无管理入口，需清插件存储才能恢复
- Safari 不在常规构建范围（需 Xcode 转换，见 `docs/safari.md`）
- 官方 Docker Hub 镜像目前仅 `linux/amd64`；ARM 主机（树莓派、部分 ARM NAS）请用 [方式 B](#docker) 从源码构建，服务端代码本身无平台依赖
- TOTP 只支持 SHA-1 / 6 位 / 30 秒
- Web 端刷新后 15 分钟内免解锁（点「锁定」立即清除）

<details>
<summary>后续开发计划（P0 / P1 / P2）</summary>

- **P0 真机实测**：插件全链路（配对 → 填充 → 捕获 → 同步）、多网址、重新授权、查重合并、排序、端口粒度、页内气泡、漏捕获修复、品牌更名迁移、商店与应用中心素材
- **P1**：安装向导页、密码健康度检查、条目附件、只读分享
- **P2**：多用户共享保险库、移动端适配、审计日志
- **技术债**：浏览器验证依赖外置 Playwright，考虑固化进 CI；前端仍是全局脚本命名空间，可迁 ES Module

</details>

---

## 关于与仓库

| 项目 | 地址 |
|---|---|
| 官网 | <https://blog.kwink.cn> |
| Gitee 主远端（`gitee`） | <https://gitee.com/cool_fashion_palace_2514978304/kwinkvault> |
| GitCode 镜像（`gitcode`） | <https://gitcode.com/qq_38832318/kwinkvault> |

> `manifest` 的 `maintainer_url` / `distributor_url` 与插件 `homepage_url` 统一填官网；
> 仓库地址只在本节维护。应用中心审核会实际抓取这些地址，占位符或不存在的页面会被拒。

专题文档：`docs/用户使用说明.md`、`docs/站长使用说明.md`、`docs/开发说明文档.md`、
`docs/开发避坑指南.md`、`docs/云端同步技术方案.md`、`docs/safari.md`。

---

<div align="center">

KwinkVault · NAS 只存密文，主密码永不上传

</div>
