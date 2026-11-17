# Safari 扩展打包说明

`extension/dist/safari` 是已经构建好的 Web Extension 源码，但 **Safari 不能直接加载目录** —— 必须包进一个 macOS 宿主 App。这一步只能在装了 Xcode 的 Mac 上做，本项目（Windows 开发机）无法代劳，所以这里给出完整可执行的步骤与需要手工确认的每一项。

## 前置

- macOS + Xcode（含 Command Line Tools）
- Safari → 设置 → 高级 → 勾选「在菜单栏中显示"开发"菜单」
- 有 Apple 开发者账号（免费账号可本地签名，仅 7 天有效；正式分发需付费账号）

## 步骤

### 1. 生成 Xcode 工程

```bash
xcrun safari-web-extension-converter \
  /path/to/kwink-vault/extension/dist/safari \
  --project-location /path/to/kwink-vault/extension/dist/safari-xcode \
  --app-name "KwinkVault" \
  --bundle-identifier com.example.kwinkvault.extension \
  --macos-only
```

转换器会生成一个含两个 target 的 `.xcodeproj`：宿主 App + Extension。

### 2. 必须手工确认的项

| 项 | 要求 | 不做的后果 |
|---|---|---|
| Bundle Identifier | 两个 target 都要改成自己的，且前缀一致（App: `com.you.kwinkvault`，Extension: `com.you.kwinkvault.extension`） | 签名失败或安装后不出现在 Safari |
| Signing | 两个 target 各自选 Team | 无法编译到真机 |
| Deployment Target | 建议 macOS 11.0+（Web Extension 最低要求） | 低版本系统装不上 |
| 沙盒 | 宿主 App target 勾选 **Outgoing Connections (Client)** | 连不上 NAS |

### 3. 构建与运行

Xcode 里选宿主 App 的 scheme → Run。首次运行后：

Safari → 设置 → 扩展 → 勾选「KwinkVault」。

### 4. 分发

- **自用**：直接把 `.app` 拷到 `/Applications`
- **正式**：Xcode → Product → Archive → Distribute App → Developer ID，需公证（notarization）

## 与 Chrome / Firefox 的差异（已在构建时处理）

| 差异点 | 本项目的处理 |
|---|---|
| `background.service_worker` 不支持 | Safari overlay 改用 `background.scripts`（持久化 background page） |
| `chrome.*` API 命名空间 | 统一走 `src/lib/browser-api.js` 适配层，运行时探测 `chrome` / `browser` |
| `chrome.storage.session` 可能不可用 | 适配层降级到 `storage.local` |
| manifest `version_name` | 构建时剥离（Safari 不认） |

这些由 `extension/build.js` 根据 `manifest.safari.json` 自动完成，**改 Safari 相关配置请改 overlay 而不是产物**。

## 验证清单

- [ ] popup 能打开、能解锁
- [ ] 在 https 页面上右键菜单能看到填充项
- [ ] 配对 NAS 成功，同步后条目数一致
- [ ] 关闭 Safari 再打开，已解锁状态能恢复（持久化 background page 的行为）
