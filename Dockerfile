# toro-log-reader: 全コンテナのログの警告とエラーを分類して toro-mcp へ返す
#
#   docker build -t toro-log-reader .
#
# journald のログを読むため journalctl を含む。Node.js は slim、systemd は journalctl 用に最小限入れる

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build

FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/dist/src ./dist
ENV PORT=8095
EXPOSE 8095
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8095/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/server.js"]
