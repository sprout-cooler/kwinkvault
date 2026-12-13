# KwinkVault

**端到端加密的密码管理器 —— 主密码永不离开你的设备**

`NAS 应用 v1.2.11` · `浏览器插件 v1.3.5` · `Docker 镜像 kwink/kwinkvault:1.2.11` · `零第三方依赖`

一个服务端 + 一个浏览器插件，覆盖建库、自动填充、登录捕获与多端增量同步。  
服务端只保存密文：没有标题、没有用户名、没有网址，解不开任何一条记录。

---

## 核心特性

- **端到端加密**：主密码只在本地派生，永不上传；即使服务器被攻破也无法解密数据
- **双部署形态**：支持 Docker 独立部署和飞牛 fnOS 应用（只选其一）
- **浏览器插件**：自动填充、登录捕获、多端同步、支持 Chrome/Edge/Firefox
- **恢复机制**：主密码遗忘可用恢复码重置
- **零第三方依赖**：纯原生 JS 加密内核，安全上下文走 WebCrypto，非安全上下文走纯 JS 实现

---

## 快速开始

### Docker 部署（推荐）

```bash
# 官方镜像一键启动
docker run -d --name kwinkvault --restart unless-stopped \
  -p 18080:8080 -p 39231:39231 \
  -e VAULT_ADMIN_PASSWORD='your-secure-password' \
  -v kwinkvault-data:/data \
  kwink/kwinkvault:1.2.11

# 浏览器打开 http://<主机IP>:18080 创建保险库
```

### fnOS 应用安装

1. 从 `releases/` 下载 `kwinkvault_1.2.11_all_*.fpk`
2. 飞牛应用中心 → 手动安装
3. 桌面打开应用，创建保险库并保存恢复码

---

## 部署形态选择

### 两种形态只选其一

| 特性 | Docker 独立部署 | fnOS 应用 |
|------|-----------------|-----------|
| 适用环境 | x86_64 主机、NAS、云主机 | 飞牛 fnOS |
| Web 端口 | 18080（默认） | 应用图标 |
| 设备端口 | 39231 | 39231 |
| 身份验证 | 管理口令 | NAS 用户登录 |
| 数据位置 | 卷 `/data` | `/var/apps/kwinkvault/var/data` |

> ⚠️ **重要**：两种形态互斥，不能同时部署。已用 Docker 就不要再装 fpk，反之亦然。

详见 [Docker 部署手册](#docker) 和 [fnOS 安装](#fnos)。

---

## <a id="docker"></a>Docker 部署手册

### 前置条件

- Docker Engine + Compose v2
- 两个可用端口：Web 管理（默认 18080）、设备直连（39231）
- 管理口令（只管 Web 界面，与保险库主密码无关）

### 部署步骤

**方式一：官方镜像（推荐）**

```bash
# 修改 docker-compose.hub.yml 里的 VAULT_ADMIN_PASSWORD_HASH 为你的口令 SHA256
# 然后启动
docker compose -f docker-compose.hub.yml up -d

# 访问 http://<主机IP>:18080
```

**方式二：源码构建**

```bash
git clone https://gitee.com/cool_fashion_palace_2514978304/kwinkvault.git
cd kwinkvault
cp .env.example .env
# 编辑 .env 设置 VAULT_ADMIN_PASSWORD
docker compose up -d --build
```

### 常用运维命令

```bash
docker compose logs -f vault    # 查看日志
docker compose restart          # 重启服务
docker compose down             # 停止（数据保留）
```

---

## <a id="fnos"></a>fnOS 应用安装

1. 从 `releases/` 下载 `kwinkvault_1.2.11_all_*.fpk`
2. fnOS 应用中心 → 手动安装
3. 桌面图标打开 → 设置主密码 → 保存恢复码
4. 复制配对串配对浏览器插件

---

## <a id="pair"></a>浏览器插件配对

### 安装

| 浏览器 | 安装方式 |
|--------|----------|
| Chrome | 加载已解压 `extension/dist/chrome/` 或安装 `kwinkvault-chrome-*.zip` |
| Edge | 加载已解压 `extension/dist/edge/` 或安装 `kwinkvault-edge-*.zip` |
| Firefox | 临时加载 `extension/dist/firefox/` 或安装 `kwinkvault-firefox-*.zip` |

### 配对步骤

1. Web 端「设置 → 浏览器插件配对」→ 生成配对码 → 复制配对串
2. 插件设置页粘贴配对串
3. 配对成功后插件状态显示「已同步」

---

## <a id="usage"></a>日常使用

### 首次使用

1. 打开 Web 端 → 创建保险库 → 设置主密码
2. **务必保存恢复码**（忘记主密码的唯一退路）
3. 安装并配对浏览器插件

### 自动填充

插件根据当前网站域名+端口精准匹配，自动填充用户名和密码。

### 登录捕获

登录时自动捕获凭据，提供三种保存方式：
- 页内气泡提示
- 工具栏角标
- 插件弹窗卡片

### 密码生成

支持自定义长度和字符类型，自动生成安全密码。

---

## 备份与恢复

| 操作 | 位置 | 说明 |
|------|------|------|
| 导出密文备份 | 设置 → 备份与迁移 | JSON 格式，仅适合同一保险库 |
| 导出明文 CSV | 设置 → 备份与迁移 | 跨形态迁移的唯一方式 |
| 导入 CSV | 设置 → 备份与迁移 → 从其他密码管理器迁移 | 支持 Bitwarden/Chrome/Edge 格式 |
| 恢复主密码 | 解锁页 → 使用恢复码 | 成功后需重新生成恢复码 |

---

## 排障速查

| 现象 | 解决方案 |
|------|----------|
| 端口 8080 被占用 | 改用 `-p 18080:8080`，浏览器开 `:18080` |
| 插件提示 BAD_RESPONSE | 地址应为 `http://IP:39231`，不要填网关路径 |
| 创建/解锁特别慢 | 非安全上下文（HTTP+局域网IP）走纯 JS 加密内核，属正常现象 |
| 同时装了 Docker 和 fpk | 两种形态互斥，只能保留一套，导数据后卸载另一个 |

---

## 更新说明

| 版本 | 日期 | 变更要点 |
|------|------|----------|
| 1.2.11 | 2026-12-13 | 完善更新检查 API 的负向测试用例 |
| 1.2.10 | 2026-12-12 | 新增「检查更新」功能，统一应用胶囊样式 |
| 1.2.9 | 2026-12-09 | releases/ 只保留最新版本包 |
| 1.2.8 | 2026-12-09 | 编辑器内可直接新建模板与分类 |
| 1.2.7 | 2026-12-08 | 新增字段模板与分类功能 |
| 1.2.4 | 2026-11-08 | 新增独立 Docker 部署形态 |

---

## 关于与仓库

| 项目 | 地址 |
|------|------|
| 官网 | https://blog.kwink.cn |
| Gitee 主仓库 | https://gitee.com/cool_fashion_palace_2514978304/kwinkvault |
| GitCode 镜像 | https://gitcode.com/qq_38832318/kwinkvault |

---

<div align="center">

KwinkVault · NAS 只存密文，主密码永不上传

</div>