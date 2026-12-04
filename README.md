# deploy-tools

We 系列项目的部署辅助工具，两个部件：

| 部件 | 作用 |
|---|---|
| `r2-upload/` | 复合 Action：用 GitHub OIDC 把发布产物上传到 R2，**仓库里不需要任何 Secret** |
| `worker/` | Cloudflare Worker「上传门卫」：验签 GitHub OIDC 通行证后把产物写进 R2 桶 |

## 产品仓库怎么用

在构建出产物之后、通知 N150 之前加一步，并给 job 加 `id-token: write`：

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      id-token: write
    steps:
      # ... 构建、打包、上传 GitHub Release ...
      - name: Upload artifact to R2
        uses: sherlockguo-yc/deploy-tools/r2-upload@v1
        with:
          artifact: wefood.tar.gz
          sha: ${{ steps.version.outputs.sha }}
      # ... 通知 N150 ...
```

产物路径是 `https://dl.sherlockguo.com/<项目>/<sha>/<项目>.tar.gz`，N150 的 deploy-agent 已经在优先从 R2 下载，找不到才回退 GitHub Release。

上传步骤**永远不失败**：没授予 `id-token`、Worker 不可用、产物缺失都只打印 `::warning::` 并继续，部署链路不受影响。

## 安全模型

- 仓库里没有长期密钥；GitHub 每次 job 发一张几分钟有效、绑定仓库与分支的 OIDC JWT。
- Worker 用 GitHub 的 JWKS 验签，并校验：`iss`、`aud`、有效期、`repository_owner == sherlockguo-yc`、分支只能是 `main`/`master`、事件只能是 `push`/`workflow_dispatch`。
- 路径必须是 `/<项目>/<sha>/<项目>.tar.gz`，且 `<项目>` 必须等于仓库名的小写形式 —— 每个仓库只能写自己那一层目录，不能覆盖别的项目。
- 只接受 `PUT`，不提供删除或列举；单包上限 50 MB。

共享配置（账号、路径规则、上限）只在 `worker/src/index.js` 维护一份；新增仓库只要照抄 workflow 片段，不用配任何凭据。

## 部署 Worker

push 到 `main`（改动 `worker/**`）时自动部署，CI 会先跑一遍本地验签测试。

1. 在**本仓库**配置一个 GitHub Secret：`CLOUDFLARE_API_TOKEN`（Cloudflare API Token），权限只需要两项：
   - Account → Workers Scripts → Edit
   - Account → Workers R2 Storage → Edit
2. 首次部署后，在 Cloudflare 控制台给 Worker `deploy-artifacts-upload` 挂一次自定义域名 `upload.sherlockguo.com`：
   Workers & Pages → 选中该 Worker → Settings → Domains & Routes → Add → Custom Domain → 填 `upload.sherlockguo.com` → Add Custom Domain。
   wrangler 不托管路由（`routes = []`），域名只在控制台维护，重复部署不会改动线上路由。

域名、桶、账号 ID 都写在 `worker/wrangler.toml`；`workers.dev` 入口已关闭，只暴露自定义域名。

本地验证 Worker 逻辑（不需要 Cloudflare）：

```bash
node worker/test/verify.test.mjs
```
