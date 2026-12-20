#!/usr/bin/env bash
# 构建并发布 KwinkVault 官方镜像到 Docker Hub —— 默认双架构。
#
# USAGE（默认 = 双架构构建 + 推送 <版本> 与 latest）
#   bash tools/publish-image.sh                  # amd64 + arm64：构建并推送
#   bash tools/publish-image.sh --dry-run        # 只打印将要执行的命令，不构建不推送
#   bash tools/publish-image.sh --no-push        # 只构建（本地校验，不碰远端）
#   bash tools/publish-image.sh --single-arch    # 单架构快速出口（默认 amd64）
#   bash tools/publish-image.sh --single-arch arm64
#   bash tools/publish-image.sh --tag 1.2.14     # 覆盖版本（默认读 kwinkvault/manifest）
#   bash tools/publish-image.sh --allow-overwrite # 允许覆盖已存在的远端 tag（默认禁止）
#   bash tools/publish-image.sh --keep-intermediate # 保留本机 :<版本>-<arch> 中间镜像（默认验证通过后删）
#
# 版本号唯一来源是 kwinkvault/manifest 的 version=，与 fpk 版本强绑定，
# 避免「镜像 tag 与 fpk 版本漂移」（项目群已踩过这个坑）。
# 前置：本机已 docker login（凭据由 Docker 凭据助手保管，脚本不接触口令）；
# 能访问 registry-1.docker.io 的代理（PUSH_PROXY / HTTP_PROXY / HTTPS_PROXY）。
# 可选环境变量：KV_IMAGE / BUILD_NETWORK / BUILDX_BUILDER / BASE_IMAGE。
#
# ARCH NOTE（铁律 0-K）
#   默认 linux/amd64 + linux/arm64。arm64 靠 QEMU 模拟（Docker Desktop 自带；
#   Linux 主机可 docker run --privileged --rm tonistiigi/binfmt --install arm64）。
#   为什么不用 buildx --push：实测 builder 内 buildkit 连 auth.docker.io 走 IPv6
#   被拒（dial tcp 4.78.139.54:443 actively refused），CLI 侧走代理可通。
#   故流程为「分架构 --load 构建 → CLI 分别 push → imagetools create 合成」，
#   任一架构失败立即非零退出，绝不把 latest 指向残缺镜像。
#
# BUILDER NOTE（2026-12-21 定稿，项目群统一）
#   · builder 固定 = fn-push（即 BUILDX_BUILDER 的默认值）。本机只保留这一个
#     docker-container builder，它同时构建 linux/amd64 + linux/arm64（QEMU）；
#     **不要再按项目或架构新建 builder**。
#   · fn-push 的 buildkitd.toml 内含 [dns] nameservers 与 [registry.'docker.io'] mirrors；
#     该配置在 `buildx create` 时**固化**，改配置只能 `buildx rm fn-push` 后按新配置重建。
#   · 构建必须带 --network host（不加会因 buildkit 容器网络质量差导致 apt 失败 exit 100）。
#   · 合成 index 且回读验证通过后，删除本机 :<版本>-amd64 / :<版本>-arm64 中间镜像
#     （这两个曾把 Docker 数据盘顶到 89.83GB，压缩后降到 17.30GB）；远端分架构 tag 保留。
#     --keep-intermediate 可跳过清理。

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

IMAGE="${KV_IMAGE:-kwink/kwinkvault}"
CONTEXT="${KV_CONTEXT:-.}"
DOCKERFILE="${KV_DOCKERFILE:-Dockerfile}"
BASE="${BASE_IMAGE:-node:22-alpine}"
BUILD_NETWORK="${BUILD_NETWORK:-host}"
BUILDX_BUILDER="${BUILDX_BUILDER:-fn-push}"
PUSH_PROXY="${PUSH_PROXY:-${HTTPS_PROXY:-${HTTP_PROXY:-}}}"

ARCHES="amd64 arm64"
SINGLE=""
TAG="${KV_TAG:-}"
DO_PUSH=1
DRY_RUN=0
ALLOW_OVERWRITE=0
KEEP_INTERMEDIATE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --push) DO_PUSH=1 ;;
    --no-push) DO_PUSH=0 ;;
    --single-arch)
      SINGLE="amd64"
      case "${2:-}" in amd64|arm64) SINGLE="$2"; shift ;; esac ;;
    --arch) ARCHES="${2:-}"; shift ;;
    --tag) TAG="${2:-}"; shift ;;
    --image) IMAGE="${2:-}"; shift ;;
    --allow-overwrite) ALLOW_OVERWRITE=1 ;;
    --keep-intermediate) KEEP_INTERMEDIATE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) awk 'NR>1 && /^set -euo pipefail/ {exit} NR>1' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
  shift
done

if [ -n "$SINGLE" ]; then ARCHES="$SINGLE"; fi

STEP=0
step() { STEP=$((STEP + 1)); printf '\n[%d] %s\n' "$STEP" "$*"; }
say() { printf '    %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

run() {
  local desc="$1"; shift
  printf '    $ %s\n' "$*"
  if [ "$DRY_RUN" = "1" ]; then say "(dry-run：跳过执行)"; return 0; fi
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf '    ✗ %s —— 退出码 %d\n' "$desc" "$rc" >&2
    exit "$rc"
  fi
  printf '    ✓ %s\n' "$desc"
}

index_digest() {
  docker buildx imagetools inspect "$1" 2>/dev/null | sed -n 's/^Digest:[[:space:]]*//p' | head -n1
}

arch_digest() {
  docker buildx imagetools inspect "$1" 2>/dev/null | awk -v want="linux/$2" '
    /^  Name:/ { name=$2 }
    /^  Platform:/ { if ($2 == want) { sub(/.*@/, "", name); print name; exit } }'
}

if [ -z "$TAG" ]; then
  TAG="$(grep -m1 '^version=' kwinkvault/manifest | cut -d= -f2 | tr -d '\r')"
fi
if [ -z "$TAG" ]; then
  die "无法从 kwinkvault/manifest 读取版本"
fi

echo "==> image : $IMAGE:$TAG  (+ latest)"
echo "==> arches: $ARCHES"

# ---- 1. 预检 ----
step "预检（docker / 架构支持）"
if [ "$DRY_RUN" = "1" ]; then say "dry-run：跳过 docker 与 arm64 模拟能力检查"; fi
command -v docker >/dev/null 2>&1 || die "找不到 docker 命令"
if [ "$DRY_RUN" != "1" ]; then
  docker info >/dev/null 2>&1 || die "Docker 守护进程不可用，请先启动 Docker Desktop"
  PLATFORMS="$(docker buildx inspect ${BUILDX_BUILDER:+$BUILDX_BUILDER} 2>/dev/null | sed -n 's/^Platforms:[[:space:]]*//p' | head -n1)"
  say "builder 支持：$PLATFORMS"
  for a in $ARCHES; do
    case "$PLATFORMS" in
      *"linux/$a"*) ;;
      *) die "当前 builder 不支持 linux/$a。装 QEMU（docker run --privileged --rm tonistiigi/binfmt --install $a）或改用 --single-arch" ;;
    esac
  done
fi

if [ -n "$PUSH_PROXY" ]; then export HTTP_PROXY="$PUSH_PROXY" HTTPS_PROXY="$PUSH_PROXY"; fi

# ---- 2. 已发布版本禁止覆盖 ----
if [ "$DO_PUSH" = "1" ]; then
  step "检查远端 tag 是否已被占用（已发布版本禁止覆盖）"
  if [ "$DRY_RUN" = "1" ]; then
    say "将执行：docker manifest inspect $IMAGE:$TAG"
  elif docker manifest inspect "$IMAGE:$TAG" >/dev/null 2>&1; then
    if [ "$ALLOW_OVERWRITE" = "1" ]; then
      say "⚠️ $IMAGE:$TAG 已存在，--allow-overwrite 生效 —— 将覆盖"
    else
      die "$IMAGE:$TAG 已存在于远端。已发布版本禁止覆盖：请递增 manifest 版本，或显式加 --allow-overwrite"
    fi
  else
    say "$IMAGE:$TAG 尚未占用"
  fi
fi

# ---- 3. 分架构构建（--load） ----
for a in $ARCHES; do
  step "[$a] 构建 $IMAGE:$TAG-$a"
  B=(buildx build)
  [ -n "$BUILDX_BUILDER" ] && B+=(--builder "$BUILDX_BUILDER")
  B+=(--platform "linux/$a" --network "$BUILD_NETWORK" -f "$DOCKERFILE"
      --build-arg "BASE_IMAGE=$BASE" --build-arg "VERSION=$TAG"
      -t "$IMAGE:$TAG-$a" --load "$CONTEXT")
  run "[$a] 构建" docker "${B[@]}"
done

if [ "$DO_PUSH" != "1" ]; then
  step "完成（--no-push：只构建，未推送）"
  for a in $ARCHES; do say "本地镜像：$IMAGE:$TAG-$a"; done
  exit 0
fi

if [ -z "$PUSH_PROXY" ] && [ "$DRY_RUN" != "1" ]; then
  die "没有可用代理：registry-1.docker.io 直连被 SNI 阻断。设置 PUSH_PROXY（如 http://127.0.0.1:7897）或 HTTP_PROXY/HTTPS_PROXY"
fi

# ---- 4. 逐个推分架构 tag ----
for a in $ARCHES; do
  step "[$a] 推送 $IMAGE:$TAG-$a"
  printf '    $ docker push %s\n' "$IMAGE:$TAG-$a"
  if [ "$DRY_RUN" = "1" ]; then say "(dry-run：跳过执行)"; continue; fi
  rc=0
  out="$(docker push "$IMAGE:$TAG-$a" 2>&1)" || rc=$?
  printf '%s\n' "$out"
  [ "$rc" -eq 0 ] || die "架构 $a 推送失败（退出码 $rc）—— 不进合并步骤，latest 不会被指向残缺镜像"
  say "[$a] 已推送"
done

# ---- 5. 合成版本 tag 与 latest ----
step "合成多架构 manifest：$IMAGE:$TAG 与 $IMAGE:latest"
REFS=()
for a in $ARCHES; do REFS+=("$IMAGE:$TAG-$a"); done
B=(buildx imagetools create -t "$IMAGE:$TAG" -t "$IMAGE:latest" "${REFS[@]}")
run "合成 manifest（$ARCHES）" docker "${B[@]}"

# ---- 6. 回读验证 ----
step "回读验证（docker manifest inspect / imagetools inspect）"
if [ "$DRY_RUN" = "1" ]; then
  say "将执行：docker manifest inspect $IMAGE:$TAG"
else
  PLATS="$(docker manifest inspect "$IMAGE:$TAG" 2>/dev/null \
    | grep -o '"architecture": *"[a-z0-9]*"' | sed 's/.*"\([a-z0-9]*\)"$/\1/' | sort -u | tr '\n' ' ')"
  say "远端架构：$PLATS"
  for a in $ARCHES; do
    case " $PLATS " in *" $a "*) ;; *) die "回读缺少 linux/$a（远端实际：$PLATS）" ;; esac
  done
  DV="$(index_digest "$IMAGE:$TAG")"
  DL="$(index_digest "$IMAGE:latest")"
  say "index digest  $TAG : $DV"
  say "index digest latest: $DL"
  [ -n "$DV" ] && [ "$DV" = "$DL" ] || die "版本 tag 与 latest 的 digest 不一致（$DV / $DL）"
  for a in $ARCHES; do say "  linux/$a digest: $(arch_digest "$IMAGE:$TAG" "$a")"; done
fi

# ---- 7. 清理本地中间镜像（必须在合成 index 与回读验证之后；远端分架构 tag 不动） ----
if [ "$KEEP_INTERMEDIATE" = "1" ]; then
  step "保留本地中间镜像（--keep-intermediate）"
  for a in $ARCHES; do say "保留：$IMAGE:$TAG-$a"; done
else
  step "清理本地中间镜像（只删本机 $IMAGE:$TAG-<arch>）"
  for a in $ARCHES; do
    REF="$IMAGE:$TAG-$a"
    if [ "$DRY_RUN" = "1" ]; then
      say "存在才删：docker rmi $REF"
    elif docker image inspect "$REF" >/dev/null 2>&1; then
      if docker rmi "$REF" >/dev/null 2>&1; then say "已删除本地：$REF"; else say "⚠️ 删除失败（不中断，稍后手工 docker rmi）：$REF"; fi
    else
      say "跳过（本机无此镜像）：$REF"
    fi
  done
fi

step "完成"
say "已发布：$IMAGE:$TAG 与 $IMAGE:latest（$ARCHES）"
say "复核：docker manifest inspect $IMAGE:$TAG"
