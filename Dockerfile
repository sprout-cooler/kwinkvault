# KwinkVault 独立部署镜像（不依赖 fnOS）
#
# 服务端是零第三方依赖的 Node.js 应用：没有 npm install，也没有构建步骤，
# 镜像里只有 Node 运行时 + 服务端源码，攻击面与体积都压到最小。
#
#   docker build -t kwinkvault:local .
#   docker run -d --name kwinkvault \
#     -p 8080:8080 -p 39231:39231 \
#     -e VAULT_ADMIN_PASSWORD='你的管理口令' \
#     -v kwinkvault-data:/data \
#     kwinkvault:local
#
# 拉不到 Docker Hub 时可换国内镜像站，无需改 Dockerfile：
#   docker build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-alpine -t kwinkvault:local .
ARG BASE_IMAGE=node:22-alpine
FROM ${BASE_IMAGE}

# FROM 之前声明的 ARG 只作用于 FROM 行，后续指令要用必须重新声明
ARG BASE_IMAGE
# 镜像版本号与 NAS fpk 的 manifest.version 保持一致（构建时由 --build-arg VERSION 传入）
ARG VERSION=1.2.4
LABEL org.opencontainers.image.title="KwinkVault" \
      org.opencontainers.image.description="Self-hosted, end-to-end encrypted password vault with a browser extension. Standalone Docker deployment, no fnOS required." \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://gitee.com/cool_fashion_palace_2514978304/kwinkvault" \
      org.opencontainers.image.base.name="${BASE_IMAGE}"

ENV NODE_ENV=production \
    VAULT_STANDALONE=1 \
    HOST=0.0.0.0 \
    PORT=8080 \
    DEVICE_PORT=39231 \
    DEVICE_HOST=0.0.0.0 \
    GATEWAY_PREFIX=none \
    VAULT_DATA_DIR=/data/vaults \
    BACKUP_DIR=/data/backups

WORKDIR /app
COPY kwinkvault/app/server ./server

# node 官方镜像自带 uid 1000 的 node 用户；数据卷必须对它可写
RUN mkdir -p /data/vaults /data/backups && chown -R node:node /app /data
USER node

EXPOSE 8080 39231
VOLUME ["/data"]

# /api/health 是公开接口，未登录也返回 200，适合做容器健康检查
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('node:http').get('http://127.0.0.1:8080/api/health',r=>{r.resume();process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))"

CMD ["node", "server/server.js"]
