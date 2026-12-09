# KwinkVault 项目长期笔记

## 部署形态（1.2.4 起双形态）

1. **fnOS fpk**：统一网关注入 `X-Trim-Userid` 作为身份，Web UI 走 socket，插件走设备直连端口 39231。
2. **独立 Docker / 裸机**：`VAULT_STANDALONE=1`，Web 入口 8080 用管理口令登录换 HttpOnly 会话 Cookie，**独立模式绝不读取 `X-Trim-*` 头**；设备端口仍只认 Bearer。两形态共用同一份服务端代码与数据格式，`identityResolver` 注入 `Api` 是唯一分叉点。

- 独立模式必设 `VAULT_ADMIN_PASSWORD` 或 `VAULT_ADMIN_PASSWORD_HASH`，缺失时服务拒绝启动。
- `GATEWAY_PREFIX=none` = 根路径直服；`DEVICE_EXTERNAL_PORT` = 宿主映射端口（决定一键配对串是否正确）。
- Docker 数据卷 `/data` 只存密文；`/.env`、`/data/` 必须写进 .gitignore。
- **两种形态只选其一，不能同时部署 / 互为备份**（2026-11-09 用户要求写进 README）：
  同一台 NAS 上 `39231` 端口互斥（fpk `manifest.service_port=39231`，`cmd/main` 注入 `DEVICE_PORT`）；
  数据目录互不共享（fpk `${TRIM_PKGVAR}/data` vs Docker `./data`）；
  uid 不同（网关注入的数字 uid vs `uid-standalone`，`store.js` 按 `uid-*` 分目录），
  直接把 fpk 的 data 挂给容器也读不到。配对串是单一地址，插件一次只连一套。
- 换形态 = **一次性迁移**：原形态导出明文 CSV → 停/卸旧形态 → 新形态建库 → 导入 CSV → 重新配对插件。
- **密文备份 JSON 不能用 UI「导入密文备份」跨库迁移**：`#bk-import` 只搬 `data.vault.items`、
  不搬 `vaultKey`；`newVaultKey()` 每库随机生成，`fullReload` 解密失败只写 `console.warn`（静默失败）。
  2026-11-09 用 Node 探针实测：同库解密成功、换库解密抛 `OperationError`。
  密文备份只用于同一库离线存档；跨形态一律明文 CSV（CSV 导入会用当前库 `vaultKey` 重新加密）。

## Docker Hub 发布约定（2026-11-09 起）

- 官方镜像 `kwink/kwinkvault`（账号 `kwink`，与 KwinkOffice 同命名空间），公开仓库；tag 为 `:版本` + `:latest`，版本**只能**从 `kwinkvault/manifest` 的 `version=` 读取（`tools/publish-image.sh` 已固化），禁止手写以免与 fpk 漂移。
- 1.2.7 / latest digest `sha256:ac307a874026909735dd13dbc9eaacdba69716892144285c610ccfa0d2786b11`（2026-12-08 发布）；历史 1.2.4 digest `sha256:02ec85686af9411cd0b975b72c12328f052424ef487597cff281e3ce968dcf28`。`linux/amd64`，基础镜像 `node:22-alpine`，非 root 用户 `node`。ARM 主机须从源码构建。
- 凭据只存在 Docker Desktop 凭据助手（`docker-credential-desktop get`），脚本/文档不存明文；本机已 `docker login`。
- 首次发布新仓库必须**先**用 Hub API 创建为 `is_private:false`（`POST https://hub.docker.com/v2/repositories/`），否则自动创建默认是私有；该 API 的 `description` 硬上限 **100 字节**。
- 本机网络：Docker daemon 可直接 pull/push；Clash Verge 混合端口 `127.0.0.1:7897` 是调 Hub API / registry API 的可用代理（env 里的沙箱代理 57284 不通外网）。
- 两套 compose：`docker-compose.yml`（源码构建，走 `.env`）、`docker-compose.hub.yml`（官方镜像，
  **2026-11-09 起改为自包含**，所有值写死在 yml 里、不读 `.env`，Web 宿主端口默认 `18080`），
  两者共用 `./data/`。`.env.example` 只服务源码构建版。

## 不可违背的技术红线

- 加密协议常量 `fnosvault:v1` / `:enc` / `:hash` / `:recovery` **永不改**，改了既有数据解不开（品牌更名也不改）。
- `shared/vault-crypto.js` 与 `shared/subtle-shim.js` 会内联进同一顶层作用域，顶层重名互相覆盖；改完必跑 `node tools/build-fpk.js --check`。
- 非安全上下文（HTTP + 局域网 IP）无 `crypto.subtle`，靠纯 JS 内核兜底（派生慢 10–30 倍属预期）；只测 localhost 测不出装机问题。
- `server.js` 无条件 `require("./lib/standalone-auth")`：新增模块必须随包打进 fpk，否则装机即崩；出包后必须解包确认。
- 版本双轨：NAS 应用版本（当前 1.2.7）与插件版本（当前 1.3.4）独立演进；`build-fpk.js` 递增 manifest + `APP_VERSION`，产物只新增不覆盖，落 `releases/` 并写 `build-log.json`。
- 远端实际名：`gitee`（主）、`gitcode`（镜像）、`github`（第三远端）。三端均已配 main + tag。

## 模板与分类（2026-12-08 起）

- 模板与分类定义放在 vault 级 `extras` 字段中，`{iv, ct}` 对服务端不透明，用 `vaultKey` 加 `kwinkvault-extras` 作为 AAD 加解密；schema 仍为 1，旧客户端忽略未知字段。
- `GET/POST /api/extras` 同时服务 Web 会话与设备 Bearer；`publicVault/fullVault` 都带 extras，因此密文备份会带上定义，密文导入需单独回放 `data.vault.extras`。
- 模板只做自定义字段名集合，套用时按字段名补齐缺失项、不覆盖已填值；分类为单选字符串，改名/删除时 Web 端会改写相关条目的 category 并逐条重新加密同步。
- 本应用 CSV 增加第七列 `category`；Bitwarden/Chrome 格式不变。插件端能读取、套用和筛选模板/分类，但管理入口目前只在 Web 设置页。

## 协作约定

- 真机（真实 NAS / 容器 / 浏览器）验证由客户执行，交付时给逐项「操作 / 通过标准 / 回报信息」清单；本地只做单测、API 冒烟（含负向断言）、协议级与容器级冒烟。
- 2026-11-17 已完成 v1.2.4 Git 收尾：commit `2086f18` + annotated tag `v1.2.4`，gitee / gitcode 双远端 main 与 tag 均已同步核验一致，clone 级验证通过。11-08 那句「未代为 commit/tag/push」已过时。
- 2026-12-08 已完成 v1.2.7 Git 收尾：commit `268e5c2` + annotated tag `v1.2.7`，gitee / gitcode / github 三端 main 与 tag 均已 `ls-remote` 核验一致，工作区干净。
- 2026-12-09 补齐插件归档：commit `5cd69d0`（无新版本号，tag 仍为 v1.2.7），三端 main 已核验一致。**插件 zip 必须归档到 `releases/`**（`extension/build.js` 现已自动做，默认命名 `kwinkvault-<target>_<version>_<YYYYMMDD>.zip`，`--no-archive` 可关）；`extension/dist/` 被 `.gitignore` 的 `*.zip` 排除，**只放 dist 等于没留档**。
- 归档判重只能用**载荷内容哈希**（条目名 + 解压字节，忽略时间戳）：zip 内嵌构建时间戳，同一份源码两次构建的字节 md5 必不同，用字节哈希判重会误判成新包并堆出 `_1`/`_2` 重复品。
- `tools/verify-extension-zip.mjs` 是插件发布包的独立校验门禁（结构、manifest 版本、关键文件、新功能标记、与 dist/ 及 releases/ 归档的逐字节载荷比对），改插件代码后必跑。
- 2026-12-09 已完成 v1.2.8 Git 收尾：commit `57f3419` + annotated tag `v1.2.8`，gitee / gitcode / github 三端 main 与 tag 均已 `ls-remote` 核验一致，工作区干净。v1.2.8 = 编辑器内可直接新建模板与分类（Web 端）。
- 2026-12-09 完成开发文档全面同步（铁律 0-D）：commit `971ce64`，三端 main 已核验一致。**六份项目文档（README + docs/ 下 5 份）的版本更新章节标题统一为「更新说明」**（原混用「更新说明」与「版本更新记录」），README 自己有一节独立的「更新说明」（`<a id="updates">`，位置靠前），开发说明文档那份是开发者视角的完整版。
- **版本日期以 `releases/build-log.json` 的 ts 为准**（该文件用 `toISOString()`，即 **UTC 日期**）。2026-12-09 曾纠正两处漂移：1.2.0 / 1.2.1 原写 10-02 / 10-18，实为 **10-16 / 10-19**；1.2.5 原记成「插件归档」，解包比对证实其与 1.2.4 的 fpk 应用层**仅 `api.js` 的 `APP_VERSION` 一行不同**，是纯版本递增、无功能变更。写版本记录前先查 build-log，别凭印象。
- **`openModal()` 是单层覆盖**（`#modal-root` 的 innerHTML 整体替换）：编辑器里**不能**再开设置页的模板弹窗，会把编辑器连同已填内容一起冲掉。要在编辑器内加子表单，一律**内联展开**（如 `#e-tpl-new` / `#e-cat-new`），别叠弹窗。
- 插件端 popup 是**单视图**（`view.innerHTML` 整体替换），同样不能叠弹窗；插件端新建模板/分类用内联展开（`#e-tpl-new` / `#e-cat-new`），与 Web 端同构。
- **接管浏览器密码管理器**（插件 1.3.5）：用 `privacy.services.passwordSavingEnabled = false` 关掉浏览器自带的「保存密码？」提示。Chrome 38+ / Edge 79+ / Firefox 56+ 支持，**Safari 不支持**（无此 API）。**读不到浏览器已存的密码**（`chrome.passwords` 只能删不能读），旧密码只能让用户导出 CSV 再用 Web 端导入。默认接管、可在设置页关闭；未生效时要回滚开关并如实说明原因（别的扩展已接管 / 企业策略锁定 / 不支持）。
- **`tools/test-extension-popup.mjs`** 是插件端 E2E（真实 Chromium 加载 `extension/dist/chrome`）。三个必踩的坑：① playwright 的 `headless:true` 走**旧 headless，不加载扩展**（实测 `serviceWorkers` 为空），必须 `headless:false`；② 必须 `launchPersistentContext`（隔离上下文不加载扩展，`chrome://extensions` 还会被 URL 校验拦掉）；③ mock 后台消息必须「**先装后 boot**」—— popup 加载即 `boot()` 一次，事后注入的 mock 赶不上首屏，要用 `addInitScript` 轮询等 `ExtApi` 出现再替换 `sendMessage`，装好后显式调 `window.boot()`。另：进编辑要点条目的「编辑」按钮 `[data-a="edit"]`（点条目本身只是展开操作区）。
- 内联子表单展开时，Escape 必须先收起子表单再关编辑器 —— 否则用户已填的标题密码全丢（`closeModal()` 里已加这级拦截）。
- 1.2.7 / latest digest `sha256:ac307a874026909735dd13dbc9eaacdba69716892144285c610ccfa0d2786b11`；1.2.8 / latest digest `sha256:67755d243a9f1c3350b1f1981e95ee08fa48cdd68f64c9c33d3db12f8227263f`（2026-12-09 发布，匿名实拉验证一致）。`linux/amd64`，基础镜像 `node:22-alpine`，非 root 用户 `node`。ARM 主机须从源码构建。
- **Docker Desktop 不在 `C:\Program Files\Docker\`**，而在 `C:\Users\kwink\AppData\Local\Programs\DockerDesktop\`（`Docker Desktop.exe`）。发布镜像前若报 `npipe` 连不上，需手动启动它并等约 25 秒 daemon 才就绪；`sc query` 被安全策略拦截，别用。
