#!/usr/bin/env bash
# 构建并发布 KwinkVault 官方镜像到 Docker Hub。
#
#   bash tools/publish-image.sh
#
# 版本号唯一来源是 kwinkvault/manifest 的 version=，与 fpk 版本强绑定，
# 避免「镜像 tag 与 fpk 版本漂移」（项目群已踩过这个坑）。
# 前置：本机已 docker login（凭据由 Docker 凭据助手保管，脚本不接触任何口令）。
# 可选环境变量：KV_IMAGE（默认 kwink/kwinkvault）、BASE_IMAGE（默认 node:22-alpine）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

IMAGE="${KV_IMAGE:-kwink/kwinkvault}"
BASE="${BASE_IMAGE:-node:22-alpine}"
VER="$(grep -m1 '^version=' kwinkvault/manifest | cut -d= -f2 | tr -d '\r')"

if [ -z "$VER" ]; then
  echo "无法从 kwinkvault/manifest 读取版本" >&2
  exit 1
fi

echo "==> 构建 $IMAGE:$VER (base=$BASE)"
docker build --build-arg BASE_IMAGE="$BASE" --build-arg VERSION="$VER" \
  -t "$IMAGE:$VER" -t "$IMAGE:latest" .

echo "==> 推送 $IMAGE:$VER"
docker push "$IMAGE:$VER"
echo "==> 推送 $IMAGE:latest"
docker push "$IMAGE:latest"

echo "==> 远端 digest（应与 docker push 输出的 digest 一致）"
docker inspect "$IMAGE:$VER" --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}'
echo "完成：$IMAGE:$VER 与 :latest"
