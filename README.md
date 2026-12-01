# EdgeOne OpenAI Load Balancer

基于 EdgeOne 的 OpenAI API 负载均衡代理，支持多 Key 分流、额度耗尽自动切换、全局额度隔离和自动部署。GitHub 保存源码并执行测试与构建，EdgeOne 承载代理流量，DNS 可由你选择的服务商管理。

客户端 Base URL：`<PROXY_ORIGIN>/v1`。项目名和域名全部通过 GitHub Environment Variables 配置。

## 首次配置

先创建 EdgeOne Makers 的「直接上传」项目，配置访问域名和 HTTPS。已有项目可直接沿用。该代理使用 EdgeOne Blob `openai-quota-state` 保存共享额度状态，部署账号必须能访问该项目和 Blob 服务。

创建 GitHub `production` Environment，并在 **Environment variables** 中配置：

| 名称 | 示例值 |
| --- | --- |
| `EDGEONE_PROJECT_NAME` | `my-openai-proxy`，EdgeOne 项目名称 |
| `PROXY_ORIGIN` | `https://proxy.example.com`，用于部署检查的 HTTPS 域名，不带 `/v1` |

这两个值不是密钥。修改项目名不会自动迁移原项目的域名、HTTPS 或 Blob 状态；使用新项目时需先配置这些资源。

进入仓库 **Settings → Environments → production → Environment secrets**，创建以下三个 Secret。密钥请放在 Secrets 中，不要放在 Variables、源码、Issue 或 PR 中。

| 名称 | 值 |
| --- | --- |
| `OPENAI_API_KEYS_JSON` | 上游 Key 配置 JSON 数组，格式见下方 |
| `PROXY_TOKEN` | 客户端使用的统一 Key；填写原来的值可避免修改客户端 |
| `EDGEONE_API_TOKEN` | 当前 EdgeOne 项目所属账号/工作空间的部署 API Token |

`OPENAI_API_KEYS_JSON` 示例（替换所有占位值）：

```json
[
  {"id":"key-1","key":"sk-REPLACE_ME_KEY_1","group":"org-1","enabled":true},
  {"id":"key-2","key":"sk-REPLACE_ME_KEY_2","group":"org-2","enabled":true},
  {"id":"key-3","key":"sk-REPLACE_ME_KEY_3","group":"org-3","enabled":true},
  {"id":"key-4","key":"sk-REPLACE_ME_KEY_4","group":"org-4","enabled":true}
]
```

同一额度账户的 Key 必须使用相同 `group`。已有 Key 的 `id` 和 `group` 应沿用原值，以继续使用已写入的当天额度停用状态。没有的 Key 应删除对应数组项，生产构建会拒绝占位值、重复 Key、重复 id 或全部停用的配置。

填写完毕后，在 **Actions → Test and deploy → Run workflow → main** 手动运行一次。更改 Secret 本身不会触发部署，以后加 Key、轮换 Key 或修改统一 Key，也需要重新运行工作流。

[EdgeOne API Token 获取说明](https://pages.edgeone.ai/document/api-token)

## 自动部署

1. 提交 PR：使用假 Key 执行测试和构建，不读取生产 Secrets。
2. 合并至 `main`：测试通过后，生产任务读取 `production` Secrets，构建并通过固定版本 EdgeOne CLI 上传到`EDGEONE_PROJECT_NAME` 指定的项目。
3. 部署后检查正式域名的提交版本、配置和鉴权；健康检查不调用 OpenAI，不消耗上游额度。

支持 `workflow_dispatch` 手动发布。缺少 Secrets 或 Variables 时，测试照常执行，发布步骤跳过并提示缺少的配置名称；不会用空配置覆盖线上服务。已填但格式错误时，发布失败并提示检查配置，不打印密钥。

生产环境只允许 `main` 部署。不要把生产 Secrets 授权给未审核的 PR 代码，也不要使用 `pull_request_target` 执行外部 PR 中的脚本。Action 固定到提交 SHA，CLI 固定为 `edgeone@1.7.7`。

Secrets 在 Actions 构建时注入 **服务端云函数文件**，EdgeOne 运行时使用这份服务端配置。它们仍会存在于 EdgeOne 的私有部署内容中。构建目录不提交、不上传 GitHub Artifacts、不作为静态文件发布；任务结束后清理。前端静态文件只有 `index.html`，不含密钥。

## 本地开发

需要 Node.js 22：

```sh
npm ci
npm test
npm run build:check
```

以上命令使用假 Key，不需要任何生产凭证。`npm run build` 则要求进程环境中配置 `OPENAI_API_KEYS_JSON` 和 `PROXY_TOKEN`，输出 `build-global-quota/`，供 EdgeOne 上传；该目录包含服务端凭证，不得公开。

测试覆盖负载分配、四 Key 切换、HTTP/SSE 额度错误、跨实例全局停用、北京时间跨天恢复、存储失败、流字节透传、配置校验与服务端构建注入。

## 代理行为

- 实例内轮询，随机初始位置；每账户组每实例每秒最多发出一次请求，不承诺全局严格均分。
- HTTP 额度错误或 HTTP 200 SSE 的开场额度错误：写入 EdgeOne Blob `openai-quota-state`，切换到下一个候选。每个请求每个 Key 最多尝试一次，上限随候选数量变化。
- 额度耗尽按北京时间当天全局停用对应组，次日 00:00 自动重新参与分配；如果仍无额度，会再次停用当天。已发出的并发请求不能撤回。
- 每次选择 Key 前强一致读取 Blob，不缓存未停用结果。存储不可用返回 503，不伪装为停用成功。
- SSE 只暂存最初的 `response.created/in_progress/queued`；出现内容或工具事件后不再重试。开场最多缓冲 20 秒或 64 KiB，之后透传；后续额度错误仍记录全局停用。
- 普通 429/503 返回冷却时间，不立即跨账户重放；网络错误不重放。普通限流与 401 停用仍是实例内状态。
- 日志记录 Key 编号、事件、状态码和上游请求 ID，不记录 Key、统一令牌或会话正文。

支持 `models`、`chat/completions`、`responses`、`embeddings`、`moderations`、`audio/speech`。Responses 强制 `store:false`；不支持依赖项目归属的有状态资源、`previous_response_id`、`conversation`、后台请求或 WebSocket。

云函数保持新加坡区域、最长 120 秒。DNS、HTTPS 和 Blob 使用目标 EdgeOne 项目的配置。构建保留字面的 `export default async function onRequest`，兼容平台函数入口识别。

## 官方文档

- [EdgeOne GitHub Actions](https://pages.edgeone.ai/document/using-github-actions)
- [EdgeOne CLI](https://pages.edgeone.ai/document/edgeone-cli)
- [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [OpenAI 错误码](https://developers.openai.com/api/docs/guides/error-codes)
