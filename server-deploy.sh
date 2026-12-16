#!/usr/bin/env bash
# qq-farm-bot 一键部署脚本（在服务器上运行）
# 用法： bash server-deploy.sh
set -e
cd "$(dirname "$0")"

echo "==> 当前目录: $(pwd)"

echo "==> 构建并启动 (docker compose up -d --build) ..."
docker compose up -d --build

echo "==> 等待服务就绪 (15s) ..."
sleep 15

echo "==> 容器状态:"
docker ps --filter name=qq-farm-bot --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

echo "==> 健康检查 /api/status:"
curl -s -m 10 http://localhost:3900/api/status || echo "(无法连接，请查看日志)"

echo
echo "==> 部署完成。面板地址: http://<服务器IP>:3900"
echo "==> 电脑管家服务需单独运行，并在 .env 中配置 PCMANAGER_API_URL 与 PCMANAGER_API_TOKEN。"
echo "==> 查看日志: docker logs -f qq-farm-bot"
