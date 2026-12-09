#!/usr/bin/env python3
"""
check_fpk_package.py —— 飞牛 fnOS 应用包（.fpk 源目录）结构自检

在 `fnpack build` 之前跑一遍，避免打包到一半才发现缺文件 / JSON 非法 / 入口对不上。

用法:
    python3 check_fpk_package.py <app-dir> [--json]

检查项:
  1. fnpack 打包必需文件/目录是否存在
  2. manifest 必填字段与常见取值合法性（含对外 URL 占位符检查）
  3. config/privilege、config/resource 是否合法 JSON 且字段合理
  4. app/ui/config 是否合法 JSON，入口 ID 前缀与 desktop_applaunchname 是否一致
  5. 统一网关入口的 gatewayPrefix / gatewaySocket 规则
  6. 端口入口的 port 与 manifest.service_port 是否一致
  7. cmd/* 九脚本是否齐全、可执行、退出码规范（status: 0 运行 / 3 未运行）
  8. 脚本里是否有硬编码 /var/apps 路径（应用 TRIM_* 环境变量）
  9. releases/ 的版本化 fpk 是否已提交 Git 留档（同步留档、双远端）
 10. Git 仓库存在性、remote URL 是否内嵌 token 明文
 11. Docker 形态一致性（版本化 image 标签 / docker-project 语义 / socket 对齐）
 12. 包目录内是否有运行时数据残留（会被打进 fpk）
 13. 文本文件是否有 UTF-8 BOM / CRLF（Linux 侧 bad interpreter 根因）
 14. fpk 构建产物是否只落在项目自己的 releases/（散落在包目录/项目根/dist/build/
     家目录/桌面/下载目录即报错）
 15. 浏览器扩展 manifest*.json 的对外身份字段（homepage_url / Firefox gecko id）
     是否仍为占位符 —— gecko id 上架后不可更改，必须在提交 AMO 前定稿
 16. 项目主文档是否有「关于」小节，且同时含官网 + Gitee + GitCode 三项地址

以上第 7 / 10 / 11 / 12 / 13 / 14 / 15 / 16 项对应 references/golden-standards.md 的强制条款。
"""

import sys
import os
import re
import json
import subprocess
from pathlib import Path

errors, warnings, infos = [], [], []


def err(msg):
    errors.append(f"[ERROR] {msg}")


def warn(msg):
    warnings.append(f"[WARN ] {msg}")


def info(msg):
    infos.append(f"[INFO ] {msg}")


def _git(args, cwd):
    """在 cwd 跑 git 命令；非 git 仓库 / 没有 git 命令时返回 None。"""
    try:
        return subprocess.run(
            ["git"] + args, cwd=str(cwd),
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def resolve_project_root(app_dir: Path) -> Path:
    """探测「项目根」—— 也就是 releases/ 与 .gitignore 所在的那一层。

    fpk 项目有两种常见布局，不能一律用 app_dir.parent：
      A) 包目录在子目录下：<repo>/<appname>/manifest  → 项目根是 <repo>
      B) 包目录就是仓库根：<repo>/manifest            → 项目根是 <repo>
    布局 B 下若还用 app_dir.parent，releases/ 会被算到仓库外面，
    产物落点检查就会误判（甚至漏掉真实的散落产物）。

    判定顺序：优先用 git rev-parse --show-toplevel（最权威）；
    没有 git 时看包目录自身是否含 .git / .gitignore / releases / package.json；
    都不满足才退回上一层。
    """
    here = app_dir.resolve()
    parent = here.parent

    r = _git(["rev-parse", "--show-toplevel"], here)
    if r is not None and r.returncode == 0 and r.stdout.strip():
        top = Path(r.stdout.strip())
        # show-toplevel 返回的必须是本目录或其祖先，否则说明 git 命令跑在了别处
        try:
            here.relative_to(top)
        except ValueError:
            pass
        else:
            return top

    markers = [".git", ".gitignore", "releases", "package.json"]
    if any((here / m).exists() for m in markers):
        return here
    return parent


def parse_manifest(path: Path):
    """manifest 是 ini 风格的 key=value，没有扩展名。"""
    data = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith(("#", ";", "//")):
            continue
        if "=" not in line:
            continue
        k, _, v = line.partition("=")
        data[k.strip()] = v.strip().strip('"').strip("'")
    return data


def check_required_structure(app_dir: Path):
    must_files = ["manifest", "config/privilege", "config/resource", "ICON.PNG", "ICON_256.PNG"]
    must_dirs = ["app", "cmd", "wizard"]

    for rel in must_files:
        if not (app_dir / rel).exists():
            err(f"缺少必需文件: {rel}")
    for rel in must_dirs:
        if not (app_dir / rel).is_dir():
            err(f"缺少必需目录: {rel}/")


def check_manifest(app_dir: Path):
    mf = app_dir / "manifest"
    if not mf.exists():
        return None

    data = parse_manifest(mf)

    for field in ("appname", "version", "display_name", "source"):
        if not data.get(field):
            err(f"manifest 缺少必填字段: {field}")

    appname = data.get("appname", "")
    if appname and not re.match(r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$", appname):
        err(f"manifest.appname 含非法字符: {appname}（建议只使用字母数字、下划线、连字符）")

    if data.get("source") and data["source"] != "thirdparty":
        warn(f"manifest.source={data['source']}，第三方应用通常为 thirdparty")

    platform = data.get("platform", "")
    if platform and platform not in ("x86", "arm", "all"):
        err(f"manifest.platform 取值非法: {platform}（应为 x86 / arm / all）")
    if not platform:
        warn("manifest 未声明 platform，建议显式声明 x86 / arm / all")

    version = data.get("version", "")
    if version and not re.match(r"^\d+\.\d+\.\d+", version):
        warn(f"manifest.version 不像语义化版本: {version}")

    ctl_stop = data.get("ctl_stop", "")
    if ctl_stop and ctl_stop not in ("true", "false"):
        err(f"manifest.ctl_stop 应为 true / false，当前: {ctl_stop}")

    # 对外 URL 字段不得留占位符（金标准 B7：example.com 上架必被拒）
    for field in ("maintainer_url", "distributor_url", "homepage_url"):
        url = data.get(field, "")
        if not url:
            continue
        if re.search(r"example\.(com|org|net)|yourdomain|placeholder|TODO", url, re.I):
            err(
                f"manifest.{field} 仍是占位符: {url} —— 上架必被拒，请填真实地址"
            )

    return data


def check_about_links(app_dir: Path):
    """项目主文档必须含「关于」小节，含官网 + Gitee + GitCode 三项地址（金标准 B7）。

    单靠 manifest 的 URL 字段不够 —— 文档是用户与维护者真正会看的地方，
    必须如实反映官网与双远端。只读检查，不修改任何文件。
    """
    if not app_dir or not app_dir.exists():
        return
    project_root = resolve_project_root(app_dir)

    # 定位主文档：优先 README.md，其次主开发文档
    doc = None
    for name in ("README.md", "开发说明.md"):
        for cand in (project_root / name, app_dir.parent / name):
            if cand.exists():
                doc = cand
                break
        if doc:
            break
    if doc is None:
        warn("项目根与包目录上级都没找到 README.md / 开发说明.md，无法核查「关于」小节")
        return

    try:
        text = doc.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        return

    rel = doc.relative_to(project_root) if str(doc).startswith(str(project_root)) else doc.name
    has_section = re.search(r"^#{1,3}\s*关于", text, re.M) is not None
    has_site = "blog.kwink.cn" in text
    has_gitee = re.search(r"gitee\.com/[\w.-]+/[\w.-]+", text) is not None
    has_gitcode = re.search(r"gitcode\.com/[\w.-]+/[\w.-]+", text) is not None

    if not has_section:
        warn(f"{rel} 没有「关于」小节，应补一节「关于与仓库地址」")
    missing = [n for n, ok in (
        ("官网 blog.kwink.cn", has_site),
        ("Gitee 仓库地址", has_gitee),
        ("GitCode 仓库地址", has_gitcode),
    ) if not ok]
    if missing:
        err(
            f"{rel} 的「关于与仓库地址」缺少: {'、'.join(missing)} —— "
            "每个 fpk 项目都必须同时具备官网、Gitee、GitCode 三项链接"
        )


def check_browser_extension_identity(project_root: Path):
    """扩展 manifest 的对外身份字段不得留占位符（金标准 B7 / X5b）。

    扫src/ 与 dist/ 下的 manifest*.json，检查两类字段：
    1. `homepage_url` —— 与 fpk manifest 同理，占位符会被商店拒
    2. `gecko.id`      —— Firefox AMO 扩展唯一身份，**上架后不可更改**，
       改了等于换一个新扩展，历史版本 / 用户订阅 / 更新通道全部断开

    只扫manifest*.json，不全仓 grep，避免误伤第三方库与代码示例。
    """
    if not project_root or not project_root.exists():
        return
    placeholder = re.compile(r"example\.(com|org|net)|yourdomain|placeholder", re.I)
    seen_dirs = set()

    for mf in sorted(project_root.rglob("manifest*.json")):
        rel = mf.relative_to(project_root)
        # 跳过依赖目录与版本化归档
        parts = set(rel.parts)
        if parts & {"node_modules", "releases", "appdir", "output"}:
            continue
        # 同一浏览器只报一次（src 与 dist 同时命中时只算 src）
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue

        home = data.get("homepage_url")
        if home and placeholder.search(str(home)):
            err(f"{rel} 的 homepage_url 仍是占位符: {home} —— 请填真实地址")

        gecko_id = (data.get("browser_specific_settings") or {}).get(
            "gecko", {}
        ).get("id")
        if gecko_id and placeholder.search(str(gecko_id)):
            key = f"{gecko_id}@{rel.parts[0] if len(rel.parts) > 1 else ''}"
            if key not in seen_dirs:
                seen_dirs.add(key)
                err(
                    f"{rel} 的 Firefox gecko id 仍是占位符: {gecko_id} —— "
                    "该值是 AMO 扩展唯一身份，上架后不可更改，务必在提交 AMO 前改为真实域名"
                )


def check_cmd_scripts_complete(app_dir: Path):
    """cmd/ 生命周期脚本必须齐全（金标准 C12）。

    fnpack 要求全套钩子脚本存在，缺一个直接报
    `Required file "cmd/xxx" is missing`；空实现 exit 0 也要占位。

    注意：start / stop / status **不是独立文件**，而是 cmd/main 里的 case 分支，
    因此这里不检查它们（由 check_cmd_scripts 检查 main 内部是否处理）。
    """
    required = (
        "main",
        "install_init", "install_callback",
        "upgrade_init", "upgrade_callback",
        "uninstall_init", "uninstall_callback",
    )
    cmd_dir = app_dir / "cmd"
    if not cmd_dir.is_dir():
        return
    missing = [f for f in required if not (cmd_dir / f).exists()]
    if missing:
        err(
            f"cmd/ 缺少生命周期钩子: {', '.join(missing)} —— "
            "fnpack 要求全套存在（空实现 exit 0 也要占位），缺一个直接拒绝打包。"
            "（start/stop/status 是 cmd/main 里的 case 分支，不需要独立文件）"
        )


def check_git_repo(app_dir: Path):
    """Git 仓库存在性与 remote URL 安全（金标准 A4 / B6，反面案例 X1 / X2）。

    仓库根不一定等于 app_dir 的上级（有些项目包目录就在仓库根下，
    如 KwinkGuide 的 manifest 与 app/ 同级），所以用 git rev-parse 反查。
    """
    r = _git(["rev-parse", "--git-dir"], app_dir)
    if r is None or r.returncode != 0:
        r = _git(["rev-parse", "--git-dir"], resolve_project_root(app_dir))
    if r is None or r.returncode != 0:
        warn(
            f"{app_dir} 及其上级都不是 Git 仓库。每个 fpk 项目必须有 Git + 双远端，"
            "否则版本号与 tag 的强绑定无执行者、build-log.json 的 commit 会全是 null。"
            "请先 git init 并向用户索取本项目的 Gitee/GitCode 地址。"
        )
        return

    repo_root = _git(["rev-parse", "--show-toplevel"], app_dir)
    cwd = repo_root.stdout.strip() if repo_root and repo_root.returncode == 0 else resolve_project_root(app_dir)

    # remote URL 不得内嵌 token 明文
    r = _git(["remote", "-v"], cwd)
    if r is not None and r.returncode == 0 and r.stdout.strip():
        flagged = set()
        for line in r.stdout.splitlines():
            if not re.search(r"https?://[^/\s:@]+:([^@\s]+)@", line):
                continue
            remote = line.split()[0] if line.split() else ""
            if remote in flagged:
                continue
            flagged.add(remote)
            warn(
                f"git remote '{remote}' 的 URL 内嵌了明文凭证 —— "
                "凭证会随 clone / fork / 备份扩散。请立即吊销轮换该 token，"
                "改用 git -c credential.helper=... 临时传入、系统凭据管理器或 SSH 部署密钥"
            )


def check_docker_form(app_dir: Path, manifest):
    """Docker 形态一致性（金标准 C2 / C3 / C7，反面案例 X3）。

    1) compose 必须带版本化 image 标签 —— fpk 升级只换磁盘文件，运行容器仍是旧镜像；
    2) docker-project 是「容器应用身份开关」：有 docker-project 却找不到实际服务进程
       （既无 app/docker 也无 compose）会导致启动后 ~7s APP_CRASH；
    3) 注入的 TRIM_SERVICE_PORT 升级不更新，换端口必须用运行时真值。
    """
    if not manifest:
        return

    resource = app_dir / "config" / "resource"
    docker_projects = []
    if resource.exists():
        try:
            docker_projects = (json.loads(resource.read_text(encoding="utf-8"))
                               .get("docker-project") or {}).get("projects", []) or []
        except json.JSONDecodeError:
            return

    if not docker_projects:
        return

    for pr in docker_projects:
        docker_dir = app_dir / "app" / pr.get("path", "docker")
        compose = docker_dir / "docker-compose.yaml"
        if not compose.exists():
            compose = docker_dir / "docker-compose.yml"
        if not compose.exists():
            err(
                f"config/resource 声明了 docker-project '{pr.get('name')}'，"
                f"但 {docker_dir}/docker-compose.yaml 不存在。"
                "docker-project 是「容器应用身份开关」，声明了却没有实际容器 → "
                "框架按容器未运行判存活，启动后约 7 秒 APP_CRASH。"
                "要么纯 Native，要么本体进容器，没有中间态。"
            )
            continue

        text = compose.read_text(encoding="utf-8", errors="ignore")
        # 版本化 image 标签：避免 fpk 升级后容器仍跑旧镜像
        images = re.findall(r"^\s*image:\s*(\S+)", text, re.M)
        untagged = []
        for img in images:
            name = img.strip("\"'")
            if "${" in name or ":" not in name.rsplit("/", 1)[-1]:
                untagged.append(name)
        if images and untagged:
            warn(
                f"docker-compose 的 image 未带版本/标签: {untagged} —— "
                "fpk 升级只换磁盘文件、运行容器仍是旧镜像，这是「改了没生效」的头号根因。"
                "请改成 image: <appname>:${APP_VERSION}（版本号构建时从 manifest 烧入），"
                "并用 compose up -d --build 重建"
            )

        # 构建上下文瘦身：fnpack 不看 .dockerignore，打包需另做 slim
        if (docker_dir / ".dockerignore").exists():
            info("存在 .dockerignore（注意：它只作用于 docker build，fnpack 打包需另做 slim）")
        else:
            info("建议补 app/docker/.dockerignore 缩小 docker build 上下文（不影响 fnpack 打包）")

    # 端口纪律：注入的 TRIM_SERVICE_PORT 升级不更新
    main = app_dir / "cmd" / "main"
    if main.exists():
        text = main.read_text(encoding="utf-8", errors="ignore")
        if re.search(r"\b(ss|netstat|lsof)\b", text):
            warn(
                "cmd/main 用了 ss / netstat / lsof 探测端口占用 —— "
                "Trim 环境下这些命令不存在，探测分支会退化成「视为空闲」，"
                "从而静默选中已被占用的端口。请删除脚本侧的端口猜测。"
            )


def check_package_residue(app_dir: Path):
    """包目录内不应有运行时数据/构建中间产物（反面案例 X4 / X8 / X9）。"""
    residue_dirs = ["data", "node_modules", ".dev-data", "dist", ".data"]
    for name in residue_dirs:
        d = app_dir / name
        if not d.is_dir():
            continue
        try:
            size_mb = sum(f.stat().st_size for f in d.rglob("*") if f.is_file()) / 1024 / 1024
        except OSError:
            size_mb = 0
        if name == "data":
            err(
                f"包目录内存在 data/（约 {size_mb:.1f} MB）—— "
                "运行时数据绝不能放在安装目录（TRIM_APPDEST 升级会被覆盖）。"
                "用户资产请用 data-share，运行数据请用 TRIM_PKGVAR。"
                "残留的 data/ 还有被打包进 fpk 的风险（可能含密钥库/设备记录）"
            )
        else:
            warn(
                f"包目录内存在 {name}/（约 {size_mb:.1f} MB）—— "
                "会被打进 fpk 虚增体积。打包前请用 slim 机制移出（打完恢复）"
            )

    for pat, hint in (
        ("*.log", "日志文件"),
        (".DS_Store", "macOS 垃圾文件"),
    ):
        hits = list(app_dir.rglob(pat))
        if hits:
            warn(f"包目录内有 {len(hits)} 个{hint}（如 {hits[0].name}），建议清理或加入 slim 清单")


def check_text_encoding(app_dir: Path):
    """文本文件的 UTF-8 BOM / CRLF 检查（金标准 A5，反面根因 bad interpreter）。

    这里检查的是**源目录**。产物字节的清洗与回读校验由 build-fpk.js 负责，
    两者互补：源目录干净不代表产物干净（fnpack 可能在 Windows 上重新写权限位）。
    """
    bom_files, crlf_files = [], []
    text_ext = {".sh", ".cgi", ".js", ".mjs", ".cjs", ".json", ".yaml", ".yml",
                ".ts", ".vue", ".html", ".css", ".md", ".txt", ".ini", ".conf"}
    binary_ext = {".png", ".jpg", ".jpeg", ".ico", ".gz", ".zip", ".fpk",
                  ".woff", ".woff2", ".ttf", ".wasm", ".node", ".so", ".wasm"}
    bare_names = {"manifest", "main", "start", "stop", "status"}
    skip_dirs = {"node_modules", ".git", ".tools", "releases", "dist"}

    for f in app_dir.rglob("*"):
        if not f.is_file():
            continue
        if any(part in skip_dirs for part in f.parts):
            continue
        # 二进制扩展名直接跳过（PNG 里恰好含 \r\n 字节不是换行问题）
        if f.suffix.lower() in binary_ext:
            continue
        if f.suffix not in text_ext and f.name not in bare_names:
            continue
        try:
            raw = f.read_bytes()
        except OSError:
            continue
        if raw[:3] == b"\xef\xbb\xbf":
            bom_files.append(f.name)
        # 进一步排除伪文本：可打印字符占比过低说明不是文本文件
        sample = raw[:4096]
        printable = sum(1 for b in sample if 9 <= b <= 13 or 32 <= b <= 126)
        if sample and printable / len(sample) < 0.85:
            continue
        if b"\r\n" in raw:
            crlf_files.append(f.name)

    if bom_files:
        err(
            f"{len(bom_files)} 个文件带 UTF-8 BOM（{bom_files[:3]}）—— "
            "Linux bash 无法识别 BOM 开头的 shebang，安装会报「执行脚本时发生错误」。"
            "请用无 BOM 的 UTF-8 重写，并在打包脚本里做字节级清洗 + 回读校验"
        )
    if crlf_files:
        warn(
            f"{len(crlf_files)} 个文件含 CRLF 换行（{crlf_files[:3]}）—— "
            "请配 .gitattributes（* text=auto eol=lf + cmd/* text eol=lf）"
            "并设置 core.autocrlf=false"
        )


def check_privilege(app_dir: Path):
    p = app_dir / "config" / "privilege"
    if not p.exists():
        return
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        err(f"config/privilege 不是合法 JSON: {e}")
        return

    run_as = (data.get("defaults") or {}).get("run-as", "")
    if not run_as:
        err("config/privilege 缺少 defaults.run-as")
    elif run_as == "root":
        warn(
            "config/privilege 使用 run-as=root。仅在生命周期脚本确有必要时使用，"
            "长期运行的对外服务请 runuser 降权到包用户"
        )
    elif run_as != "package":
        err(f"config/privilege.defaults.run-as 取值非法: {run_as}（应为 package / root）")

    if run_as == "package" and not data.get("username"):
        info("config/privilege 未指定 username，系统将按 manifest.appname 生成")

    if data.get("join-groups"):
        warn(f"声明了附加用户组 {data['join-groups']}，请确认每一项都是必需的")


def check_resource(app_dir: Path, manifest):
    p = app_dir / "config" / "resource"
    if not p.exists():
        return
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        err(f"config/resource 不是合法 JSON: {e}")
        return

    valid_scopes = {
        "trim.file.sharedAccess",
        "trim.file.userAccess",
        "trim.file.userAcl",
        "trim.file.path",
        "trim.system.getPlatformConfig",
    }
    scopes = data.get("api-scope", [])
    unknown = [s for s in scopes if s not in valid_scopes]
    if unknown:
        err(f"config/resource.api-scope 含未知 Scope: {unknown}")
    if len(scopes) >= 4:
        warn(f"api-scope 声明了 {len(scopes)} 项，请确认全部实际用到（Scope 应克制）")

    for sh in (data.get("data-share") or {}).get("shares", []):
        name = sh.get("name", "")
        if not name:
            err("data-share.shares 中存在缺少 name 的条目")
        elif name and "/" not in name:
            warn(f"共享目录 '{name}' 未使用应用名顶级目录，建议形如 myapp/data 以减少命名冲突")

    for pr in (data.get("docker-project") or {}).get("projects", []):
        rel = app_dir / "app" / pr.get("path", "")
        if pr.get("path") and not (rel / "docker-compose.yaml").exists():
            err(f"docker-project '{pr.get('name')}' 指向 {rel}，但找不到 docker-compose.yaml")


def check_ui_config(app_dir: Path, manifest):
    desktop_uidir = (manifest or {}).get("desktop_uidir", "ui")
    cfg_path = app_dir / "app" / desktop_uidir / "config"
    if not cfg_path.exists():
        if (manifest or {}).get("desktop_uidir"):
            err(f"manifest 声明 desktop_uidir={desktop_uidir}，但 {cfg_path} 不存在")
        else:
            info("未找到 app/ui/config（无桌面入口的应用可忽略）")
        return

    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        err(f"app/{desktop_uidir}/config 不是合法 JSON: {e}")
        return

    entries = data.get(".url") or {}
    if not entries:
        err(f"app/{desktop_uidir}/config 中没有 .url 入口定义")
        return

    appname = (manifest or {}).get("appname", "")
    launch = (manifest or {}).get("desktop_applaunchname", "")
    service_port = (manifest or {}).get("service_port", "")

    if launch and launch not in entries:
        err(f"manifest.desktop_applaunchname='{launch}' 在入口配置中不存在")

    for eid, e in entries.items():
        if appname and not eid.startswith(appname):
            warn(f"入口 ID '{eid}' 未以 appname '{appname}' 作为前缀")
        if not e.get("title"):
            err(f"入口 '{eid}' 缺少 title")
        if not e.get("icon"):
            err(f"入口 '{eid}' 缺少 icon")

        is_gateway = bool(e.get("gatewayPrefix"))
        is_cgi = "index.cgi" in (e.get("url") or "")

        if is_gateway:
            prefix = e["gatewayPrefix"]
            if not prefix.startswith("/app/"):
                err(f"入口 '{eid}' 的 gatewayPrefix 应以 /app/ 开头: {prefix}")
            if "." in prefix.rsplit("/", 1)[-1]:
                warn(f"入口 '{eid}' 的 gatewayPrefix 含点号，公开路径建议避免: {prefix}")
            if not e.get("gatewaySocket"):
                err(f"入口 '{eid}' 声明了 gatewayPrefix 但缺少 gatewaySocket")
            elif "/" in e["gatewaySocket"]:
                err(f"入口 '{eid}' 的 gatewaySocket 只应填文件名，不应含路径: {e['gatewaySocket']}")
            if e.get("protocol") or e.get("port"):
                warn(f"入口 '{eid}' 是统一网关入口，protocol/port 会被忽略")
        elif is_cgi:
            if e.get("protocol") or e.get("port"):
                warn(f"入口 '{eid}' 是 CGI 入口，protocol/port 不参与路由")
            cgi_file = app_dir / "app" / desktop_uidir / "index.cgi"
            if not cgi_file.exists():
                err(f"入口 '{eid}' 使用 index.cgi，但 app/{desktop_uidir}/index.cgi 不存在")
        else:
            port = str(e.get("port", ""))
            if service_port and port and port != service_port:
                err(
                    f"入口 '{eid}' 的 port={port} 与 manifest.service_port={service_port} 不一致"
                )
            if not port and not (e.get("protocol") == ""):
                warn(f"入口 '{eid}' 看起来是端口服务入口，但未声明 port")

        if e.get("allUsers") is False and not (e.get("control") or {}).get("accessPerm"):
            info(f"入口 '{eid}' 仅管理员可见，建议同时配置 control.accessPerm=readonly")


def read_manifest_field(app_dir: Path, field: str):
    """容错读 manifest 的单个字段；文件缺失或非法时返回 None。"""
    mf = app_dir / "manifest"
    if not mf.exists():
        return None
    try:
        return parse_manifest(mf).get(field)
    except (OSError, UnicodeDecodeError):
        return None


def _is_project_zip(filename: str, project_root: Path) -> bool:
    """判断一个 zip 是否是本项目的最终分发包（而非第三方归档 / 素材包）。

    只在文件名带本项目特征时才判为最终产物，避免误伤 vendored 的第三方 zip：
      - 含项目名（manifest.appname 或仓库目录名）
      - 或带浏览器目标后缀（-chrome / -edge / -firefox）
      - 或带插件/扩展/采集器等分发包常见关键词
    """
    low = filename.lower()
    appname = (read_manifest_field(project_root, "appname") or "").lower()
    names = {appname, project_root.name.lower()}
    if appname:
        names.add(appname.replace("-", ""))
        names.add(appname.replace("-", "_"))
    if any(n and n in low for n in names):
        return True
    if any(k in low for k in ("-chrome", "-edge", "-firefox", "-ext-", "-plugin", "-collector")):
        return True
    return False


def check_artifact_placement(app_dir: Path):
    """产物唯一落点检查（金标准 A3 / 铁律 0-E）：最终打包产物只能留在 releases/。

    覆盖的产物类型：
      - 最终打包产物：*.fpk、浏览器插件分发 *.zip、镜像归档 *.oci.tar / *.tar、
        以及临时 *.tgz
      - 目录：appdir/、output/、*.unpacked/、build-log.json 同级的杂散产物目录
      - 检查范围：包目录本身、项目根（含 dist/ build/ dist-archive/ extension/ plugins/
        等一级子目录）、以及用户主目录 / 桌面 / 下载目录（只按产物名匹配，不递归全盘）

    **不报**的情况：源码编译产物（前端 dist/、插件解包目录 extension/dist/chrome/ 等）
    ——它们是构建输入，不是最终交付包。判据是「这个文件能不能直接发给用户装？」。
    """
    project_root = resolve_project_root(app_dir)
    releases_dir = project_root / "releases"

    residue_dirs = {"appdir", "output"}

    # 最终打包产物的扩展名。zip 里既有插件分发包、也有无关的第三方归档，
    # 因此对 zip 额外按文件名过滤（见 is_final_package）。
    FINAL_EXTS = (".fpk", ".tgz", ".oci.tar", ".tar")

    # 这些目录里的 zip 视为「插件分发包」等最终产物，需要检查落点；
    # 但目录本身（解包后的扩展目录）不算最终包，不报。
    # 反之：node_modules / .git / .tools / .workbuddy / 前端 dist 一律跳过。
    SKIP_DIRS = {
        "node_modules", ".git", ".tools", ".workbuddy", "__pycache__",
        ".venv", ".playwright-cli", ".tmp-shots", ".devdata", ".dev-data",
    }

    def is_releases(p: Path) -> bool:
        try:
            p.resolve().relative_to(releases_dir.resolve())
            return True
        except (ValueError, OSError):
            return False

    # 1) 包目录内：产物绝不能留在待打包的目录里（会被打进 fpk / 造成双份真相源）
    for e in app_dir.iterdir():
        if e.is_file() and (e.name.endswith(".fpk") or e.name.endswith(".tgz")):
            err(
                f"包目录内残留 fpk 构建产物: {e.name}。"
                f"所有产物（含中间产物）只能留在 {releases_dir.name}/ 下——"
                f"请移进 releases/ 并按 <appname>_<version>_<platform>_<YYYYMMDD>[_n].fpk 命名。"
            )
        elif e.is_dir() and (e.name in residue_dirs or e.name.endswith(".unpacked")):
            err(
                f"包目录内残留构建中间目录: {e.name}/，它会被打进 fpk。"
                f"构建中间产物只能落在 {releases_dir.name}/ 下（构建后可删）。"
            )

    # 2) 项目根及其一级子目录：根目录 / dist / build / dist-archive 等
    if project_root.is_dir():
        for e in project_root.iterdir():
            if e.resolve() == app_dir.resolve() or is_releases(e):
                continue
            if e.is_file() and e.name.endswith(".fpk"):
                err(
                    f"项目内散落 fpk 构建产物: {e.relative_to(project_root)}。"
                    f"产物只能留在 {releases_dir.name}/ 下，请移进去（移动，不要删）。"
                )
            elif e.is_file() and e.name.endswith(".tgz"):
                warn(
                    f"项目根残留 .tgz: {e.name}。若是 fpk 手工复刻/打包的中间产物，"
                    f"只能生成在 {releases_dir.name}/ 下；若是有意保留的第三方源码归档，忽略此条。"
                )
            elif e.is_dir() and e.name in residue_dirs:
                err(
                    f"项目根残留构建中间目录: {e.name}/，只允许出现在 {releases_dir.name}/ 下。"
                )
            elif e.is_dir() and e.name not in ("node_modules", ".git", ".tools", ".workbuddy"):
                # 项目根的自建输出目录（dist-archive/、packages/、artifacts/ 等）
                # 里同样不许出现 fpk 产物——扫一层就够，不递归全项目
                try:
                    inner = list(e.iterdir())
                except OSError:
                    continue
                strays = [
                    x.name for x in inner
                    if x.is_file() and (x.name.endswith(".fpk") or x.name.endswith(".tgz"))
                ]
                if strays:
                    err(
                        f"项目子目录 {e.name}/ 内散落 fpk 产物: {', '.join(sorted(strays)[:5])}。"
                        f"产物只能留在 {releases_dir.name}/ 下，请移进去（移动，不要删）。"
                    )

    # 2b) 最终打包产物（插件分发 zip / 镜像 tar）在 releases/ 之外的落点检查
    #     递归扫项目内（跳过 node_modules/.git/.tools 等），但对源码编译目录
    #     只看「文件级最终包」，不看目录本身（解包目录是构建输入，不算最终包）。
    if project_root.is_dir():
        strays = []
        for dirpath, dirnames, filenames in os.walk(project_root):
            rel_dir = Path(dirpath).relative_to(project_root)
            # releases/ 及其子目录：放行
            if rel_dir.parts and rel_dir.parts[0] == "releases":
                dirnames[:] = []
                continue
            # 跳过依赖 / 工具 / 缓存 / 运行时数据目录
            dirnames[:] = [
                d for d in dirnames
                if d not in SKIP_DIRS and not d.startswith(".dev-data")
            ]
            for fn in filenames:
                low = fn.lower()
                if low.endswith(".fpk") or low.endswith(".tgz"):
                    continue  # 上面第 1/2 段已按 fpk/tgz 规则报过，避免重复
                if low.endswith(".oci.tar"):
                    strays.append((rel_dir / fn, "镜像归档（docker save 输出）"))
                elif low.endswith(".tar"):
                    strays.append((rel_dir / fn, "归档包"))
                elif low.endswith(".zip") and _is_project_zip(fn, project_root):
                    strays.append((rel_dir / fn, "插件分发包"))
        for rel, kind in strays[:20]:
            err(
                f"项目内散落{kind}: {rel}。"
                f"最终打包产物只能留在 {releases_dir.name}/ 下——"
                f"请移进去并按 <name>_<version>_<target>_<YYYYMMDD>[_n] 命名（移动，不要删），"
                f"同时确认 .gitignore 放行了 {releases_dir.name}/ 下的该类文件。"
            )

    # 3) 用户主目录 / 桌面 / 下载：只按本应用名匹配（避免别人的包误伤），不递归全盘
    appname = (read_manifest_field(app_dir, "appname") or project_root.name).lower()
    home = Path.home()
    probe_dirs = [home, home / "Desktop", home / "Downloads", home / "桌面"]
    for d in probe_dirs:
        if not d.is_dir():
            continue
        try:
            entries = list(d.iterdir())
        except OSError:
            continue
        for e in entries:
            if not (e.is_file() and e.name.endswith(".fpk")):
                continue
            if appname and appname not in e.name.lower():
                continue  # 不是本应用的包，不归本项目管
            err(
                f"用户主目录区域发现本应用的 fpk 安装包: {e}。"
                f"包是项目级资产，必须待在项目自己的 {releases_dir.name}/ 下，"
                f"不能散落在主目录/桌面/下载目录。"
            )

    if not releases_dir.is_dir():
        warn(
            f"项目还没有 {releases_dir.name}/ 目录。"
            "首次构建后产物会由 build-fpk.js 自动归档到该目录，请确认它已加入 .gitignore 放行规则。"
        )


def check_release_no_reuse(app_dir: Path, manifest):
    """版本化归档冲突检查：禁止复用/覆盖已有 fpk 安装包。

    build-fpk.js 每次构建会自动递增 manifest.version，因此正常情况下
    releases/ 里不会再次出现同一版本。若当前 manifest.version 已经存在于
    releases/（例如手工改回旧版本号、或没走 build-fpk.js），这里给出警告，
    提醒先递增版本号再打包，避免覆盖/复用历史包。
    """
    if not manifest:
        return
    version = manifest.get("version", "")
    appname = manifest.get("appname", "")
    if not version or not appname:
        return

    releases_dir = resolve_project_root(app_dir) / "releases"
    if not releases_dir.is_dir():
        return

    existing = [
        f.name for f in releases_dir.glob(f"{appname}_{version}_*.fpk")
    ]
    if existing:
        warn(
            f"releases/ 已存在版本 {version} 的包（{existing[0]} 等）。"
            f"每次打包应通过 build-fpk.js 自动递增版本号，禁止复用/覆盖已有 fpk 安装包；"
            f"若确实需要该版本，请先递增 manifest.version 再构建。"
        )

    # 版本号与 Git tag 强绑定：v<version> 已存在 = 该版本发过，同样禁止复用
    r = _git(["tag", "--list", f"v{version}"], resolve_project_root(app_dir))
    if r is not None and r.returncode == 0 and r.stdout.strip():
        warn(
            f"Git 已存在 tag v{version}——版本号与 tag 强绑定，该版本已发版过，禁止复用。"
            "请用 build-fpk.js 递增版本（--bump minor/major 或 --set-version X.Y.Z）后再构建。"
        )


def check_release_git_archival(app_dir: Path):
    """版本化 fpk 同步留档检查：releases/ 里的版本化包与构建记录必须进 Git。

    规则：版本化 fpk「盘上不覆盖、git 里也留档」——.gitignore 虽然用 *.fpk
    挡掉全部构建产物，但必须用 !releases/ + !releases/**/*.fpk +
    !releases/build-log.json 放行 releases/ 下的版本化产物。这里检查两件事：
      1) .gitignore 是否误把 releases/ 的版本化包挡在库外（check-ignore）；
      2) releases/ 是否有未提交留档的版本化 fpk / build-log.json（status）。
    均为警告；非 git 仓库或没有 git 命令时自动跳过。
    """
    releases_dir = resolve_project_root(app_dir) / "releases"
    if not releases_dir.is_dir():
        return

    fpk_files = sorted(releases_dir.glob("*.fpk"))
    log_file = releases_dir / "build-log.json"
    if not fpk_files and not log_file.exists():
        return

    repo_root = resolve_project_root(app_dir)

    def git(args):
        return _git(args, repo_root)

    # 1) .gitignore 必须放行 releases/ 下的版本化产物
    #    例外：项目若显式采用「fpk 本体不入库、checksum 记录留档」的口径
    #    （releases/CHECKSUMS.txt 已入库且含 fpk 记录），则 fpk 不入库是
    #    有意为之，不再报「被 gitignore 挡在库外」——避免对既定口径误报。
    checksum_trace = releases_dir / "CHECKSUMS.txt"
    fpk_checksum_traced = False
    if checksum_trace.exists():
        try:
            body = checksum_trace.read_text(encoding="utf-8", errors="ignore")
            fpk_checksum_traced = ".fpk" in body
        except OSError:
            fpk_checksum_traced = False

    probes = []
    if not fpk_checksum_traced:
        probes += [f"releases/{p.name}" for p in fpk_files[:1]]
    if log_file.exists():
        probes.append("releases/build-log.json")
    ignored = []
    for probe in probes:
        r = git(["check-ignore", probe])
        if r is not None and r.returncode == 0:
            ignored.append(probe)
    if ignored:
        warn(
            f".gitignore 把版本化产物挡在库外了（{', '.join(ignored)}）。"
            "版本化 fpk 必须「盘上不覆盖、git 里也留档」：请在 .gitignore 加 "
            "!releases/ + !releases/**/*.fpk + !releases/build-log.json 放行 releases/。"
        )
        return
    if fpk_checksum_traced:
        info(
            "本项目采用 checksum 追溯口径（releases/CHECKSUMS.txt 已入库），"
            "fpk 本体不入库属既定口径，不做留档检查。"
        )

    # 2) 未提交留档提醒（ignored 文件不会出现在 status 里，能列出来就是漏提交）
    r = git(["status", "--porcelain", "--", "releases"])
    if r is not None and r.returncode == 0:
        pending = [ln for ln in r.stdout.splitlines() if ln.strip()]
        if pending:
            warn(
                f"releases/ 有 {len(pending)} 项未提交留档的版本化 fpk / build-log.json。"
                "版本化安装包必须随发版 commit 提交并推送双远端："
                "git add releases/ && git commit -m \"v<x.y.z>: ...\" "
                "&& git push origin main && git push mirror main"
            )


def check_cmd_scripts(app_dir: Path, manifest):
    main = app_dir / "cmd" / "main"
    if not main.exists():
        err("缺少 cmd/main（应用运行控制脚本）")
        return

    if not os.access(main, os.X_OK):
        warn("cmd/main 没有可执行权限（fnpack 通常会处理，手动部署时需 chmod +x）")

    text = main.read_text(encoding="utf-8", errors="ignore")

    if 'status)' not in text:
        err("cmd/main 未处理 status 命令")
    if "exit 3" not in text:
        warn("cmd/main 的 status 分支未返回 3（未运行），应用中心可能一直显示运行中")

    if (manifest or {}).get("ctl_stop") == "true" and "start)" not in text:
        err("manifest.ctl_stop=true 但 cmd/main 未处理 start 命令")

    # 硬编码路径检查
    hardcoded = re.findall(r"/var/apps/[A-Za-z0-9_-]+", text)
    hardcoded = [h for h in hardcoded if h != "/var/apps/nodejs_v22"]
    if hardcoded:
        warn(
            f"cmd/main 硬编码了应用路径 {sorted(set(hardcoded))}，"
            "应使用 TRIM_APPDEST / TRIM_PKGVAR / TRIM_PKGETC 等环境变量"
        )

    for script in ("install_init", "install_callback", "upgrade_init", "upgrade_callback",
                   "uninstall_init", "uninstall_callback", "config_init", "config_callback"):
        if (app_dir / "cmd" / script).exists() and not os.access(app_dir / "cmd" / script, os.X_OK):
            warn(f"cmd/{script} 没有可执行权限")


def check_hardcoded_paths(app_dir: Path):
    """扫描 cmd/ 与 app/ui/ 下脚本里的硬编码路径。"""
    targets = []
    cmd_dir = app_dir / "cmd"
    if cmd_dir.is_dir():
        targets += list(cmd_dir.glob("*"))
    for uidir in ("ui",):
        cgi = app_dir / "app" / uidir / "index.cgi"
        if cgi.exists():
            targets.append(cgi)

    for f in targets:
        if not f.is_file():
            continue
        try:
            text = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for m in re.findall(r"/var/apps/([A-Za-z0-9_-]+)", text):
            if m.startswith("nodejs") or m.startswith("python") or m.startswith("java"):
                continue
            warn(f"{f.name} 硬编码 /var/apps/{m}，建议改用 TRIM_* 环境变量")


def check_cgi_security(app_dir: Path, manifest):
    desktop_uidir = (manifest or {}).get("desktop_uidir", "ui")
    cgi = app_dir / "app" / desktop_uidir / "index.cgi"
    if not cgi.exists():
        return
    text = cgi.read_text(encoding="utf-8", errors="ignore")

    if "\\.\\." not in text and ".." not in text:
        err("index.cgi 未做目录穿越（..）防护，静态文件服务必须拒绝含 .. 的路径")
    if "Content-Type" not in text:
        warn("index.cgi 未输出 Content-Type 响应头")
    if "404" not in text:
        warn("index.cgi 未处理文件不存在的 404 分支")
    if re.search(r"\$\{?REQUEST_URI\}?.*`", text) or "eval " in text:
        err("index.cgi 疑似把请求路径拼进 shell 执行，这是高危写法，必须禁止")


def main():
    if len(sys.argv) < 2:
        print("用法: python3 check_fpk_package.py <app-dir> [--json]")
        sys.exit(2)

    app_dir = Path(sys.argv[1]).resolve()
    as_json = "--json" in sys.argv

    if not app_dir.is_dir():
        print(f"目录不存在: {app_dir}")
        sys.exit(2)

    check_required_structure(app_dir)
    manifest = check_manifest(app_dir)
    check_artifact_placement(app_dir)
    check_browser_extension_identity(resolve_project_root(app_dir))
    check_about_links(app_dir)
    check_release_no_reuse(app_dir, manifest)
    check_release_git_archival(app_dir)
    check_git_repo(app_dir)
    check_privilege(app_dir)
    check_resource(app_dir, manifest)
    check_docker_form(app_dir, manifest)
    check_ui_config(app_dir, manifest)
    check_cmd_scripts(app_dir, manifest)
    check_cmd_scripts_complete(app_dir)
    check_hardcoded_paths(app_dir)
    check_cgi_security(app_dir, manifest)
    check_package_residue(app_dir)
    check_text_encoding(app_dir)

    if as_json:
        print(json.dumps({"errors": errors, "warnings": warnings, "infos": infos},
                         ensure_ascii=False, indent=2))
        sys.exit(1 if errors else 0)

    print(f"🔍 检查应用包: {app_dir}\n")
    for line in infos:
        print(line)
    for line in warnings:
        print(line)
    for line in errors:
        print(line)

    print()
    if errors:
        print(f"❌ {len(errors)} 个错误，{len(warnings)} 个警告 —— 修复错误后再 fnpack build")
        sys.exit(1)
    if warnings:
        print(f"✅ 无阻塞错误，{len(warnings)} 个警告需要确认")
        sys.exit(0)
    print("✅ 应用包结构检查通过")
    sys.exit(0)


if __name__ == "__main__":
    main()
