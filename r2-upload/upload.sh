#!/usr/bin/env bash
# 由 r2-upload action 调用：换一张 GitHub OIDC 通行证，把产物 PUT 给上传 Worker。
# 任何失败都只告警并返回 0，保证部署链路不会被上传步骤卡住。
set -uo pipefail

warn() { echo "::warning::$1"; }

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
  warn "未授予 id-token: write，跳过 R2 上传（部署将回退 GitHub Release）"
  exit 0
fi

if [ -z "${ARTIFACT:-}" ] || [ ! -f "$ARTIFACT" ]; then
  warn "找不到产物 ${ARTIFACT:-<空>}，跳过 R2 上传"
  exit 0
fi

project="${GITHUB_REPOSITORY##*/}"
project="$(printf '%s' "$project" | tr '[:upper:]' '[:lower:]')"
name="$(basename "$ARTIFACT")"

token="$(curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${AUDIENCE}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["value"])')" || {
  warn "获取 OIDC 通行证失败，跳过 R2 上传"
  exit 0
}

url="${WORKER_URL%/}/${project}/${SHA}/${name}"
code="$(curl -sS -o /tmp/r2-upload.json -w '%{http_code}' -X PUT --data-binary "@$ARTIFACT" \
  -H "Authorization: Bearer $token" \
  -H "Content-Type: application/gzip" \
  "$url")" || {
  warn "R2 上传请求失败（网络错误），部署将回退 GitHub Release"
  exit 0
}

if [ "$code" = "200" ]; then
  echo "R2 上传成功：$(cat /tmp/r2-upload.json)"
else
  warn "R2 上传失败（HTTP ${code}：$(head -c 200 /tmp/r2-upload.json)），部署将回退 GitHub Release"
fi
exit 0
