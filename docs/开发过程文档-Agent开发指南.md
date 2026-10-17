# 「宝宝成长记」开发过程文档 —— AI Agent 开发方法指南

> 本文档复盘了一个完整飞牛 NAS 应用（FPK 格式）从零到上架材料交付的全过程，提炼出可复用的工作流程、决策逻辑与问题排查框架，供其他 AI agent 参考执行。
>
> 项目背景：在 Windows 开发机上为飞牛 fnOS（Linux NAS）从零开发「宝宝成长记」应用（Vue3 + Node.js，11 个功能模块），最终交付可安装的 `.fpk` 包并完成 Git 托管与上架材料。
>
> 生成时间：2026-10-03 ｜ 项目路径：`E:\fnapp` ｜ 仓库：Gitee `baby-growth-fpk`

---

## 一、开发流程概述

整个项目按以下七个阶段推进，每个阶段有明确的产出物与验证关卡：

```
┌─────────────┐   ┌─────────────┐   ┌─────────────┐   ┌─────────────┐
│ 1.领域知识准备 │ → │ 2.需求分析    │ → │ 3.方案设计    │ → │ 4.里程碑实施  │
│ 官方文档本地化 │   │ 决策点确认    │   │ Plan Agent   │   │ 核心自研+委派 │
└─────────────┘   └─────────────┘   └─────────────┘   └─────────────┘
                                                            ↓
┌─────────────┐   ┌─────────────┐   ┌─────────────────────────────┐
│ 7.发布与托管  │ ← │ 6.真实环境排障 │ ← │ 5.多层验证                    │
│ Git/上架材料  │   │ 安装/启动/渲染 │   │ 单测→冒烟→浏览器E2E→真实设备   │
└─────────────┘   └─────────────┘   └─────────────────────────────┘
```

**核心原则**（每一条都用实际代价验证过）：

1. **先拿领域知识，再动手写代码**——官方文档先本地化成一份完整参考文件，后续所有决策和排障都基于它。
2. **跨平台项目在开发机模拟目标环境**——Windows 开发、Linux 运行，所有"在 NAS 上才暴露"的问题都要在本地模拟环境提前拦截。
3. **架构性代码亲写，数据性工作委派**——双监听入口、数据库层、构建链路由主 agent 编写；纯数据生成（如 WHO 标准曲线 JSON）派给后台 subagent 并行。
4. **每个 bug 修复必须沉淀防复发机制**——修复只解决一次问题，固化到构建脚本/测试才能杜绝复发。

---

## 二、需求分析方法

### 2.1 需求输入的三个层次

用户需求通常分三层，处理方式不同：

| 层次 | 本案例表现 | 处理方式 |
|---|---|---|
| 明确功能点 | 4 个核心模块 + 7 个扩充模块 | 逐条映射为待实现项 |
| 约束条件 | "FPK 格式""飞牛应用规范""离线存储""隐私加密" | 转为架构约束，写进方案 |
| 模糊期望 | "性能优化，照片加载流畅" | 转为可验证指标（缩略图+懒加载+分页） |

### 2.2 决策点识别与确认（AskUserQuestion 的使用时机）

拿到需求后先扫描**影响架构、不可逆、有多个合理选项**的决策点，一次性向用户确认。本案例确认了 3 个：

1. **功能范围**：11 个模块全做（基础版）还是先做核心 4 个？→ 用户选全量基础版
2. **技术选型中的用户偏好项**：前端框架 Vue3（用户熟悉）vs React（官方示例）→ 用户选 Vue3
3. **有外部依赖风险的方案**：语音转文字（浏览器 Web Speech 国内不可用 / 本地 whisper 太重 / 录音保存+预留接口）→ 用户选录音+预留

**判断标准**：选项之间没有明显优劣、或依赖用户知识/偏好/账号资源时才问；有明显技术结论的自己定（如 SQLite 选中 better-sqlite3 还是 sql.js 属于技术判断，不问用户）。

### 2.3 需求中的隐含矛盾要及时澄清

用户中途说"我要的是飞牛应用 FPK 啊"（看到 Web 界面误以为做成了网站）。处理方式：
- 不辩解，先用**产物对照表**证明交付物就是 FPK（列出 manifest/cmd/config 等文件与官方规范的对应关系）
- 解释"Web 界面"与"FPK 应用"的关系（Native 应用 = NAS 上的服务 + Web UI）
- 给出后续步骤让用户看到最终形态（fpk → 桌面图标）

**经验**：用户对交付物形态的误解往往源于中间态演示，主动说明架构与最终产物的映射即可化解，无需返工。

---

## 三、任务拆解策略

### 3.1 里程碑制（M0-M8）

按**风险递减、每步可验证**原则拆分，M0 专门用于排掉全部架构风险：

| 里程碑 | 内容 | 为什么这个顺序 |
|---|---|---|
| **M0 脚手架+打包链路** | workspace、双实例 server、FPK 包目录、build 脚本 | **最高优先**：跨平台打包是最可能失败的环节，先证明"代码能装进 fpk 并在 NAS 跑起来"，再堆功能 |
| M1 数据层+子女档案 | sql.js 封装、schema、CRUD | 数据层是所有功能的地基 |
| M2-M4 时间轴/照片/曲线 | 核心模块 | 用户价值最高的顺序 |
| M5-M7 扩充模块 | 里程碑/语音/共享/报告/备份 | 轻量实现 |
| M8 打磨终验 | 响应式/错误兜底 | 收尾 |

### 3.2 依赖驱动的并行委派

识别出可并行的独立工作块后委派 subagent，主 agent 不空等：

- **委派给后台 subagent 的**：纯数据生成（WHO 生长标准 244 条、里程碑 33 项、故事模板、问答库 46 条）——规格明确、无架构耦合、量大机械
- **主 agent 必须亲写的**：双监听入口、数据库层、构建脚本、FPK 打包配置——架构一致性要求高

**委派要点**：prompt 中给出精确的 JSON 结构定义、数据锚点值（如 WHO 身高 p50 各月龄基准）、完成后自验命令（用 node 校验 JSON 合法性并报告条数）。

### 3.3 文件级拆解原则

- 一个模块一个路由文件（`routes/children.js`、`routes/events.js`...），路由汇总文件统一挂载
- 中间件独立（认证、分享鉴权），服务层独立（文件存储、备份服务）
- 前端 views/components/utils/stores/api 分层，公共组件（Modal/Toast/EmptyState）先行

---

## 四、执行步骤规范

### 4.1 环境准备（跨平台项目）

开发机缺什么就便携化什么，**不改系统配置**：

```powershell
# Node：官方 zip 解压到项目 .tools/，验证后使用
curl.exe -sL -o .tools\node.zip "https://nodejs.org/dist/latest-v22.x/node-v22.x-win-x64.zip"
# Git：GitHub 直连超时→切 npmmirror 镜像
curl.exe -sL -o .tools\mingit.zip "https://registry.npmmirror.com/-/binary/git-for-windows/v2.56.0.windows.1/MinGit-2.56.0-64-bit.zip"
# fnpack（平台打包工具）：官方下载地址直接下载
```

**坑**：GitHub release 下载在国内经常超时，npmmirror 的 binary 镜像（`registry.npmmirror.com/-/binary/...`）是可靠替代。

### 4.2 参考文档本地化

复杂平台的开发，第一步是把官方文档完整提取到项目内（本案例：2 个入口页 + 16 个子页面 → `飞牛开发者文档.md`）。价值：
- 后续 agent 对话可直接引用章节
- 排障时对照官方规范逐项核对
- 注意：部分页面由 JS 动态渲染，WebFetch 拿不全时改用**内置浏览器**提取（本项目"环境变量"页即如此）

### 4.3 编码规范（本项目实际执行的）

- server 端 CommonJS + 逐模块注释头（说明模块职责与关键决策）
- 前端 ESM + Vue SFC，CSS 变量集中主题（`theme.css`）
- 中文注释，注释写"为什么"而非"是什么"
- 零外部 CDN 依赖（NAS 可能离线），图标内联 SVG/emoji，图表自绘 SVG

### 4.4 构建链路设计（跨平台交付的核心）

```
npm run build =
  ① vite build（前端）
  ② 组装 dist/：server 源码（滤 node_modules）+ 前端产物 → public/
  ③ 生成 combined package.json（仅生产依赖）
  ④ dist 内 npm install --omit=dev   ← 关键：全纯 JS 依赖，产物跨架构
  ⑤ 拷入 baby-growth/app/server/
  ⑥ normalize-encoding.js（UTF-8 无 BOM + LF 规范化）← 防复发固化
  ⑦ build-fpk.js：自动递增 manifest.version（同步 api.js 的 APP_VERSION）
     → fnpack build → 产物自检 → 版本化归档到 releases/ → 写 build-log.json
```

> **打包产物规则（fnos-app-sync-expert 金标准 A1/A3，强制）**：每次打包自动递增版本号，绝不复用版本号重复出包；本项目版本号需**两处同步**（`manifest.version` + `app/server/lib/api.js` 的 `APP_VERSION`），否则会出现包与后端自报版本串台；所有 `.fpk` 与构建中间产物（`appdir/`、`output/`、解包目录、临时 `*.tgz`）**只能落在本项目 `releases/`**，归档命名 `<appname>_<version>_<platform>_<YYYYMMDD>[_n].fpk` 且只新增不覆盖；每次构建追加 `releases/build-log.json`；版本号与 Git tag 强绑定（`v<版本>` 已存在则拒绝构建）；版本化包必须提交 Git 留档。浏览器插件 zip 同样归档到 `releases/`。打包前先跑 `python3 tools/check_fpk_package.py kwinkvault`。

**核心决策**：凡是有原生二进制的依赖（better-sqlite3、sharp）一律用纯 JS/WASM 替代（sql.js、前端 canvas 生成缩略图），否则 Windows 上 `npm install` 装入的 win-x64 产物在 NAS（linux x86/arm）上必挂。验证手段：`tar -tzf app.tgz | grep .node` 应为 0。

---

## 五、问题解决框架

### 5.1 通用排查流程

```
现象复现 → 分层定位（网络层/路由层/逻辑层/数据层）→ 根因确认（字节级/最小复现）→ 修复 → 回归测试 → 防复发固化
```

关键工具箱：
- **API 层**：写独立冒烟测试脚本（fetch 逐接口断言），避免手工 curl 的转义地狱
- **前端白屏/空数据**：`performance.getEntriesByType('resource')` 看实际请求 URL → 浏览器 console → 直接 `fetch()` 对比
- **Vue 状态排查**：`document.querySelector('#app').__vue_app__.config.globalProperties.$pinia.state.value`
- **浏览器缓存干扰**：URL 加时间戳参数强制刷新
- **二进制问题**：字节级检查（BOM、换行符、魔数），不猜

### 5.2 真实案例库（含完整排查路径）

#### 案例 1：安装报"执行脚本时发生错误"（根因：UTF-8 BOM）

- **现象**：fpk 在 NAS 上安装失败，错误信息无具体原因
- **排查**：逐字节检查包内脚本 → `BOM=True`（PowerShell `Set-Content -Encoding UTF8` 默认写 BOM，Linux bash 无法识别 BOM 开头的 shebang）
- **修复**：写 `normalize-encoding.js` 统一 UTF-8 无 BOM + LF
- **固化**：挂入 build-combined.js 打包前自动执行；解包 fpk 字节级验证
- **教训**：**Windows 上生成任何给 Linux 的文本文件后必须做编码规范化，且要验证产物本身而非只验证源文件**

#### 案例 2：打开应用报 Bad Gateway（根因：启动命令与入口不匹配）

- **现象**：安装成功，桌面打开 502
- **排查**：502 = 网关转发失败 = 应用服务未启动 → 读启动脚本发现 `node server.js`（照抄官方案例），实际入口是 `src/index.js` → NAS 日志确认 `Cannot find module`
- **修复**：改启动命令；**版本号递增**确保覆盖安装
- **教训**：**抄官方模板时，每一行与环境相关的代码都要对照本项目实际结构核对**；跨机器问题先看目标机日志（`/var/apps/{appname}/var/app.log`）

#### 案例 3：前端数据永远为空（根因：URL 拼接丢斜杠）

- **现象**：页面渲染正常但一直"加载中"，API 手动测试正常，无 console 报错
- **排查路径**（示范了逐层排除法）：
  1. 手动 `fetch('/app/baby-growth/api/children')` → 200 + 正确 JSON ✓
  2. 读 pinia store 状态 → `children:[], loaded:true`（load 执行了但拿到空）
  3. hook fetch 记录请求 → 无请求被记录（hook 方式失败，换方法）
  4. **`performance.getEntriesByType('resource')` → 实际请求是 `/app/baby-growthapi/children`** ← 缺斜杠！
- **根因**：`BASE.replace(/\/$/,'')` 去尾斜杠后拼接 `${BASE}${path.slice(1)}`，两头去斜杠导致中间缺 `/`
- **教训**：**"手动测试正常但应用异常"时，第一优先看应用实际发出的请求 URL，而不是继续测 API**

#### 案例 4：级联删除静默失效（单测发现，最隐蔽）

- **现象**：单元测试"删除子女后事件应级联删除"失败，但独立验证 sql.js 级联正常
- **排查**：二分定位——最小复现脚本逐步加入真实流程的每个环节 → **`db.export()`（落盘）会重置 sql.js 连接的 `PRAGMA foreign_keys`** → 应用启动时立即落盘一次，之后所有级联删除失效
- **修复**：persist() 尾部重新执行 PRAGMA；测试加回归断言
- **教训**：**这类 bug 线上无任何报错（只丢功能不报错），只有单测能兜住**；引入带隐藏副作用的库 API（如 export/reset）时要查文档并写回归测试

#### 案例 5：路由双前缀（网关架构特有）

- **现象**：统一网关转发保留完整路径 `/app/{appname}/api/...`，而 API 挂在 `/api` → 请求掉进 SPA fallback 返回 200+HTML，前端 JSON 解析失败
- **修复**：路由同时挂 `/api` 和 `${gatewayPrefix}/api` 两个前缀；API 404 兜底中间件同样挂两份（否则未匹配 API 返回 HTML 造成前端假象）
- **教训**：**网关转发路径语义要实测确认**（保留 vs 重写），修复后冒烟测试脚本同步覆盖两种前缀

### 5.3 沙盒/权限类问题处理

- git 写 `~/.gitconfig` 被沙盒拦截 → `GIT_CONFIG_GLOBAL` 指向项目内文件隔离
- 测试用 `os.tmpdir()` 被沙盒 EPERM → 测试辅助模块把临时目录放项目内（.gitignore 覆盖）
- **原则**：遇到 EPERM 先看路径是否在沙盒白名单内，能换项目内路径就不申请越权

---

## 六、协作机制说明

### 6.1 与用户的交互节奏

| 时机 | 方式 | 案例 |
|---|---|---|
| 不可逆/多选项/依赖用户偏好的决策 | AskUserQuestion 一次性问 2-3 个 | 功能范围、语音方案、技术栈 |
| 方案设计完成 | 计划文件 + NotifyUser 请求批准 | 全量计划文档 |
| 重大障碍改变计划时 | 说明现象+已试方案+新路径 | Bad Gateway 排障过程 |
| 中间态被误解 | 产物对照表澄清，不返工 | "要的是 FPK 不是网站" |
| 阶段性交付 | 交付物清单 + 验证结果表 | v0.1.1/v0.2.0 交付说明 |

**原则**：执行期不打断用户；每个自然里程碑（构建通过/测试全绿/打包成功）简报一次。

### 6.2 与 subagent 的协作

- **Explore/Plan agent**：方案设计阶段委托规划，prompt 中必须包含完整背景（项目路径、必读参考文档、已定决策、输出要求清单）
- **后台 general-purpose agent**：独立数据/文档工作 run_in_background 并行，主 agent 继续写代码，完成通知后验收（检查产物数量与合法性）
- **委派红线**：架构代码、跨模块契约（API 形状、表结构）不由 subagent 决定

### 6.3 与外部系统的协作（凭证类）

- Gitee/GitHub 推送需令牌：指引用户生成**最小权限私人令牌**（勾 projects 即可），推送用 `https://user:token@host/...`，**完成后立即 set-url 还原干净 URL**，并建议用户删除令牌
- 涉及凭据的操作不把令牌写进任何持久化文件

---

## 七、成果交付标准

### 7.1 验证矩阵（交付前全绿）

| 层级 | 手段 | 本案例结果 |
|---|---|---|
| 单元测试 | node:test，核心模块纯函数+数据层 | 39/39 |
| API 冒烟 | 独立脚本逐接口断言（含边界：参数校验/权限拒绝/失效 token） | 41/41 |
| 专项流程 | 照片上传 multipart/备份导出导入 | 通过 |
| 浏览器 E2E | 真实渲染截图核对（时间轴月龄计算/曲线/里程碑/设置页） | 通过 |
| 打包体检 | fpk 解包：脚本字节（无 BOM）/无原生模块/入口存在/manifest 版本 | 通过 |
| **真实设备** | 安装→启动→启停 3 次→桌面打开→核心流程 | 用户确认 |

### 7.2 交付物清单

1. 可安装产物（fpk）+ 版本号递增规则（功能新增 bump 次版本，bug 修复 bump 修订号）
2. Git 仓库（远程托管，规范化提交信息：`feat:/test:/docs:` 前缀 + 正文说明动机）
3. 测试资产（可重复执行的冒烟脚本，注意：跑前需清测试库，断言假设全新数据）
4. 上架/发布材料（应用简介长短两版、截图清单、提交流程指引）
5. 经验沉淀文档（本文件 + 项目 memory）

---

## 八、关键注意事项（避坑清单速查）

### 平台类（飞牛 NAS 特有）

- [ ] fnpack 要求 `cmd/` 全套生命周期脚本存在（官方文档未明说），空脚本 `#!/bin/bash\nexit 0` 即可
- [ ] FPK 实为 tar.gz：`manifest + ICON* + cmd/ + config/ + wizard/ + app.tgz`
- [ ] 统一网关转发**保留完整路径**，API 路由必须双前缀挂载
- [ ] 网关强制 NAS 登录态——面向未登录用户的分享必须走独立端口 + 应用层 token
  - 【1.0.3 实战】浏览器插件带 Bearer 走 `/app/<name>/*` 会被网关拦成**登录页 HTML（200）**，`res.json()` 静默失败返回 null，前端再读 `meta.kdf` 直接崩 → 表现为「一直配对中」。解法：manifest 声明 `service_port`（端口服务），服务端双监听——网关 socket 信 X-Trim 头、设备端口只认 Bearer；`resolveIdentity` 必须按入口区分 `trustGatewayHeaders`，设备端口上的 X-Trim 头一律视为伪造；设备端口只暴露 `/api/*`、拒绝 WS、网关专属接口（init/devices/pair-create）在该侧 401/403
  - 【1.0.3 实战】客户端响应解析必须先读 text 再 JSON.parse，2xx 但 body 是 HTML → 抛带操作指引的 `BAD_RESPONSE`，绝不允许把 null 当数据返回
  - 【1.0.3 实战】配对码一次性：兑换成功后**先落 token**，后续拉 vault 失败也不清令牌（否则一次网络/地址错误就白白浪费一枚码）；保险库未创建（configured=false）是正常中间态，给「重新检查保险库」入口而不是报错
  - 【1.0.3 实战】多入口地址用「一键配对串」`kwinkvault://pair?base=<直连origin>&code=xxxx` 打包下发，避免用户手填错网关地址
- [ ] `install_dep_apps` 声明运行时依赖（如 nodejs_v22）；启动脚本 PATH 注入 `/var/apps/nodejs_v22/target/bin`
- [ ] 启动命令与实际入口文件必须一致（抄模板最易翻车处）；发新版必须递增 manifest version
- [ ] NAS 排障第一入口：`cat /var/apps/{appname}/var/app.log`

### 跨平台类

- [ ] 给 Linux 的文本文件：UTF-8 **无 BOM** + **LF**；git 用 `.gitattributes` 强制 `* text=auto eol=lf` + `core.autocrlf=false`
- [ ] Windows 构建的 node_modules 含原生模块（.node）则不可跨架构，依赖选型优先纯 JS/WASM
- [ ] 系统盘 Temp 目录可能被沙盒限制，测试临时文件放项目内

### 前端类

- [ ] 【1.0.3 实战】剪贴板在飞牛桌面三重受限：HTTP+局域网 IP 是非安全上下文（`navigator.clipboard===undefined`）、应用在跨源 iframe 里（`execCommand("copy")` 可能被 Permissions Policy 拒绝）。复制功能必须三级降级：Clipboard API → 隐藏 textarea + execCommand（须在用户手势同步链里）→ `window.open` 一个自包含 blob 顶层页（真实点击复制，跨源 iframe 不受限）；全挂时选中文本提示手动 Ctrl+C。自动化浏览器里 window.open 的返回值可能为 null 但标签页仍会创建，勿据此误判
- [ ] 【1.0.3 实战】排查「按钮点了没反应」先在控制台看 `window.isSecureContext` 与 `!!navigator.clipboard`，不要假设剪贴板 API 永远可用；toast 类提示 3 秒自毁，自动化验证要用 MutationObserver 捕获而不是事后读 textContent
- [ ] Vue3 SPA 初始数据必须在 App.vue onMounted 显式加载（watch immediate 在依赖为 null 时会被 early-return 跳过）
- [ ] API 基础路径拼接：BASE 去尾斜杠后要补回分隔符
- [ ] SVG 图表 text-anchor=end 的文字会向左溢出 viewBox 被裁剪，预留左边距

### 数据库类（sql.js 特有）

- [ ] `export()` 会重置连接级 PRAGMA（含 foreign_keys），每次导出后重新设置
- [ ] 落盘用"临时文件 + rename"原子写；恢复替换 db 前必须取消 pending 的 debounce 定时器（否则旧内存库会覆盖新文件）

---

## 九、快速复用清单（新项目启动模板）

接到同类任务（为特定平台从零开发应用）时按此顺序执行：

1. **提取平台官方文档**到项目内（JS 渲染页用内置浏览器），标注必读章节
2. **检查开发机环境**（node/git/平台 CLI），缺失则便携化到项目 `.tools/`，下载超时切国内镜像
3. **扫描需求中的决策点**，AskUserQuestion 一次确认 2-4 个关键项
4. **EnterPlanMode** → 委派 Plan agent（prompt 含全部背景与已定决策）→ 计划文件 → 用户批准
5. **M0 排险**：先搭"最小产物链路"（能打包、能装、能启动），在真实环境验证通过后再堆功能
6. **实施**：架构代码亲写，数据性工作后台委派；每完成一个里程碑跑一次回归
7. **验证矩阵全绿**后才出正式产物；每个 bug 修复伴随回归测试与防复发固化
8. **交付**：产物 + 仓库 + 测试资产 + 发布材料 + 经验文档，全程分阶段 git 提交

---

*本文档由实际开发过程复盘生成，所有案例均真实发生于本项目，排查路径可复现。*
