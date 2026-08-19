# pi-remote-compaction-v2

为 Pi 的 GPT / OpenAI Responses 会话接入 OpenAI Remote Compaction v2，并在不适用时保留 Pi 的本地压缩。

直接从 GitHub 安装：

```bash
pi install git:github.com/wmsyw/pi-remote-compaction-v2
```

安装后重启 Pi，或在当前会话执行 `/reload` 重新加载扩展；无需新增配置。

## Requirements（要求）

- `@earendil-works/pi-coding-agent` 0.84.2
- Pi 中已有可用的 OpenAI 模型配置。扩展会复用该 provider 的认证信息、请求 headers 和 `baseUrl`，不读取单独的环境变量或配置文件。
- 远程压缩只对模型 ID 以 `gpt-` 开头的当前模型生效，并且 Pi 的模型注册表中必须存在同 ID、provider 为 `openai`、API 为 `openai-responses` 的模型，且认证与 `baseUrl` 均可用。

## Install（安装）

```bash
pi install git:github.com/wmsyw/pi-remote-compaction-v2
```

然后重启 Pi，或执行：

```text
/reload
```

若扩展没有加载：

1. 再执行一次 `/reload`，查看 Pi 显示的扩展加载错误；
2. 确认当前 Pi 版本满足上述要求；
3. 确认 GitHub 仓库可访问，且安装命令中的 source 完整为 `git:github.com/wmsyw/pi-remote-compaction-v2`；
4. 若扩展已加载但仍使用本地压缩，检查当前模型 ID、对应 OpenAI `openai-responses` 模型、认证信息和 `baseUrl` 是否满足要求。

## How it works（工作方式）

扩展监听 Pi 的压缩流程，因此以下三种入口都会进入同一判断逻辑：

- 达到上下文阈值后的自动压缩；
- 上下文溢出恢复触发的压缩；
- 用户执行 `/compact` 触发的手动压缩。

满足远程条件时，扩展把 Pi 准备压缩的上下文转换为 OpenAI Responses 输入，向现有 `baseUrl` 的 `/responses` 端点发起 Remote Compaction v2 请求。请求沿用现有 OpenAI provider 的凭据、headers 与 `baseUrl`。

服务端返回的 opaque compaction item 会作为会话压缩详情持久化。后续请求不把它改写成人类摘要，而是将该原始 item 放回 Responses 输入；再次压缩时也会继续携带之前的 item，从而保持远程压缩链路。

`/compact` 的常规命令触发方式受支持。若附带自定义说明，扩展不会单独读取或特殊消费这些说明；不要依赖它们具有额外的 Remote Compaction 专用语义。

## Behavior（行为表）

| 场景 | 结果 |
| --- | --- |
| 当前模型 ID 以 `gpt-` 开头，且存在匹配的 OpenAI `openai-responses` 模型、认证和 `baseUrl` | 使用 Remote Compaction v2 |
| 当前模型不是 `gpt-*` | 不接管，回到 Pi 本地压缩 |
| 找不到匹配模型，API 不是 `openai-responses`，或缺少认证 / `baseUrl` | 不接管，回到 Pi 本地压缩 |
| 自动阈值、溢出恢复或 `/compact` 触发，且满足远程条件 | 均由扩展接管并执行远程压缩 |
| 远程 HTTP、传输或响应协议出错 | 错误直接显示，不静默回退到本地压缩；传输错误、HTTP 408/409/429 和 5xx 最多尝试 3 次 |
| 会话中已有该扩展保存的 opaque compaction item | 后续 Responses 请求及再次远程压缩会重放该 item |

配置不满足时回到本地压缩，与已经开始远程请求后发生错误是两种不同情况：前者是正常的资格判断，后者会明确报错，避免在用户不知情的情况下改变压缩语义。

## Development commands（开发命令）

```bash
bun install
bun run check
bun test
```

- `bun run check`：运行 TypeScript 类型检查（不输出构建产物）。
- `bun test`：运行测试。

## Uninstall（卸载）

```bash
pi remove git:github.com/wmsyw/pi-remote-compaction-v2
```

卸载后重启 Pi，或执行 `/reload`。
