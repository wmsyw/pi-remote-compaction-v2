# pi-remote-compaction-v2

为 Pi 1.6.1 与 omp 19.2.1 的 GPT / OpenAI Responses 会话接入 OpenAI Remote Compaction v2；不满足远程条件时保留宿主的本地压缩。

```bash
# Pi
pi install git:github.com/wmsyw/pi-remote-compaction-v2
# omp（全局插件）
omp plugin install github:wmsyw/pi-remote-compaction-v2
```

安装后重启对应宿主，或在当前会话执行 `/reload`；无需新增配置。

## Requirements（要求）

- Pi `@earendil-works/pi-coding-agent` 1.6.1，或 omp `@oh-my-pi/pi-coding-agent` 19.2.1。
- 宿主中已有可用的 OpenAI 模型配置。扩展复用 provider 的认证信息、完整请求 headers 和 `baseUrl`，不读取单独的环境变量或配置文件。Pi 使用已解析认证配置（包括 header 删除标记）；omp 使用宿主模型级动态 header 解析器，不重复执行 provider header 命令。
- 远程压缩只对模型 ID 以 `gpt-` 开头的当前模型生效；模型注册表中必须存在同 ID、provider 为 `openai`、API 为 `openai-responses` 的模型，且认证与 `baseUrl` 均可用。omp 的 keyless `N/A` 标记不是凭据，不发送 `Bearer N/A`。

## Install（安装）

```bash
pi install git:github.com/wmsyw/pi-remote-compaction-v2
# 或
omp plugin install github:wmsyw/pi-remote-compaction-v2
```

然后重启对应宿主，或执行：

```text
/reload
```

只更新本扩展：

```bash
pi update git:github.com/wmsyw/pi-remote-compaction-v2
omp plugin upgrade pi-remote-compaction-v2
```

若扩展没有加载：

1. 再执行一次 `/reload`，查看宿主显示的扩展加载错误；
2. 确认宿主版本满足上述要求；
3. 确认 GitHub 仓库可访问，且安装 source 与上面的对应宿主命令一致；
4. 若扩展已加载但仍使用本地压缩，检查当前模型 ID、对应 OpenAI `openai-responses` 模型、认证信息和 `baseUrl` 是否满足要求。

## How it works（工作方式）

扩展监听两个宿主的 `session_before_compact` 与 `before_provider_request` hooks，因此以下三种入口共用资格判断：

- 达到上下文阈值后的自动压缩；
- 上下文溢出恢复触发的压缩；
- 用户执行 `/compact` 触发的手动压缩。

满足远程条件时，扩展转换宿主准备的 `messagesToSummarize` **及** `turnPrefixMessages`，保留 `firstKeptEntryId` 与 `tokensBefore`，向现有 `baseUrl` 的 `/responses` 端点发起 Remote Compaction v2 请求。Pi 使用宿主 `convertToLlm` 转换器；omp 使用注入的 `api.pi.convertToLlm` 和宿主 Responses serializer，保留其 developer/custom 消息、图像与原生 provider payload 语义。omp 不在运行时导入上游 Pi。

服务端返回的 opaque compaction item 作为会话压缩详情持久化，摘要保存为 `[openai.remote-compaction.v2]`。后续请求仅替换宿主生成的**完整压缩摘要占位消息**，不替换用户引用的 marker 文本。再次压缩时，使用该事件的 `branchEntries` 快照；普通请求使用 `sessionManager.getBranch()`，不读取其他分支。只检查当前分支最新的 compaction；若最新记录是本地摘要、无效详情或随后存在 omp reset boundary，不越过它重用旧 opaque item。普通 `previousSummary` 会与新消息一起提交，避免本地转远程时丢失历史。

`/compact` 的常规命令触发方式受支持。若附带自定义说明，扩展不会单独读取或特殊消费这些说明；不要依赖它们具有额外的 Remote Compaction 专用语义。

## Behavior（行为表）

| 场景 | 结果 |
| --- | --- |
| 当前模型 ID 以 `gpt-` 开头，且存在匹配的 OpenAI `openai-responses` 模型、认证和 `baseUrl` | 使用 Remote Compaction v2 |
| 当前模型不是 `gpt-*` | 不接管，回到宿主压缩 |
| 找不到匹配模型，API 不是 `openai-responses`，或缺少认证 / `baseUrl`（包括仅有 omp `N/A` keyless 标记） | 不接管，回到宿主压缩 |
| 自动阈值、溢出恢复或 `/compact` 触发，且满足远程条件 | 均由扩展接管并执行远程压缩 |
| 远程 HTTP、传输或响应协议出错 | 错误直接显示，不静默回退到本地压缩；传输错误、HTTP 408/409/429 和 5xx 最多尝试 3 次 |
| 当前分支最新 compaction 保存了有效 opaque item | 后续 Responses 请求及再次远程压缩重放该 item；不跨本地 compaction 或 reset boundary |

配置不满足时回到本地压缩，与已经开始远程请求后发生错误是两种不同情况：前者是正常的资格判断，后者会明确报错，避免在用户不知情的情况下改变压缩语义。

## Development commands（开发命令）

```bash
bun install --ignore-scripts
bun run check
bun test
```

- `bun run check`：运行 TypeScript 类型检查（不输出构建产物）。
- `bun test`：运行测试与固定版本 Pi 加载检查；使用进程内响应 fixtures，不调用真实 provider。宿主包只声明 wildcard peer，开发依赖固定 Pi 1.6.1 / omp 19.2.1。

## Uninstall（卸载）

```bash
pi remove git:github.com/wmsyw/pi-remote-compaction-v2
# 或
omp plugin uninstall pi-remote-compaction-v2
```

卸载后重启对应宿主，或执行 `/reload`。
