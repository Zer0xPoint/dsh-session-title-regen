# dsh-session-title-regen

Regenerate session titles on demand — a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin.

中文说明见下文 [中文说明](#中文说明)。

## Why

DSH auto-generates session titles from the conversation. But manually renamed (or forked) sessions keep their title **pinned** (`source: user`), and the GUI has no refresh entry point — a pinned title never follows the conversation again. This plugin re-runs the title provider for the target session: a pinned title is unpinned and automatic titling resumes.

## Features

- Right-click any session row in the sidebar → **重新生成会话标题** / **Regenerate session title**
- Or type `/session-title-regen` in the command palette
- Unpins manually-set titles; the title then keeps auto-updating with the conversation
- Silent feedback: failures are logged to the browser console only; the title is never changed on failure
- Bilingual UI (zh/en), following the DSH locale preference
- Budget-aware titling: title requests are automatically trimmed to fit small context windows (e.g. the Apple on-device model), so long sessions no longer fail with "context size exceeded" — see [Budget-aware titling](#budget-aware-titling)
- `/session-title-ondevice` in the command palette: detect the Apple on-device model service (`fm serve`) and report its health, port, and context window
- Zero-manual-setup on-device titling: when the title route targets the Apple on-device model, the plugin probes and starts `fm serve` on demand and keeps it available — no `launchd`, no system changes (see [Using the Apple on-device model](#using-the-apple-on-device-model-for-titles))

## Requirements

- Tested on DeepSeek Harness 0.2.2-rc.5 (desktop app)
- Works out of the box: DSH's base bundle ships the session-title service and a first-prompt provider. For whole-conversation titles, install an LLM title-provider bundle (e.g. `@deepseek-ai/dsh-experimental-session-titles-bundle`)

## How titling works (no model config here)

This plugin configures **no model or context limits of its own** — it re-runs whatever session-title provider your DSH has registered, using **your own model route**:

- **Default DSH**: the built-in first-prompt provider derives the title from your first message via your default model.
- **With an LLM title-provider bundle**: that provider derives the title (e.g. from the whole conversation).
- **No reachable model**: generation fails and the command reports an error — but if the session had no title yet, a deterministic fallback title (first 5 words / 40 bytes of the first message) is set before generation; a pinned title stays pinned.
- **Input-size limits** (`maxInputBytes`) belong to the title provider's config, not this plugin — see [Configuration](#configuration-optional) for raising it.

## Install

The plugin manager accepts pnpm-style install specs.

**A. Plugin manager UI** — install from the git spec:

```
github:Zer0xPoint/dsh-session-title-regen
```

(or the full form `git+https://github.com/Zer0xPoint/dsh-session-title-regen.git`)

**B. Ask your DSH agent** — tell it:

> Install the dsh-session-title-regen bundle from github:Zer0xPoint/dsh-session-title-regen

**C. Local path** — clone this repo and install from the directory (development/offline use).

Restart the DSH app after installing.

## Usage

1. Right-click any session row in the sidebar.
2. Click **重新生成会话标题**.
3. The title is regenerated from the session's messages; a pinned title is unpinned.

Alternatively, type `/session-title-regen` in the composer's command palette.

## Configuration (optional)

LLM title providers cap the prompt input size (`maxInputBytes`, 4096 bytes by bundle default). For long sessions, raise it via an id-targeted override in your profile's `cordis.patch.yml`:

```yaml
- id: optional-session-title-all-prompts
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 32768
    maxOutputTokens: 64
    timeoutMs: 60000
```

> Note: an id-targeted override **replaces** the whole config row (no deep merge) — restate every field. The example assumes the experimental session-titles bundle; adjust the row id for other providers.

## Budget-aware titling

Title generation sends the framed conversation to your model route. Routes with a **small context window** — notably the Apple on-device model (`fm serve`, 4096 tokens) — reject long conversations with a hard error (`HTTP 500: transcript exceeded the model's context size`), leaving the title unchanged.

This plugin intercepts title requests and, when the framed conversation exceeds the route's window, trims it to fit — keeping the first message plus the most recent ones that fit. The window is read from your provider configuration (`models[].contextWindow`); routes with a large window, or an unknown window, pass through untouched. The interceptor is always on and degrades safely: any unexpected request shape or missing configuration leaves the request unchanged.

### Using the Apple on-device model for titles

The on-device model runs locally through Apple's `fm` tool and exposes an OpenAI-compatible endpoint. To route title generation to it:

1. Register it as a provider in your profile's `cordis.patch.yml` (alongside your other LLM providers), declaring its context window:
   ```yaml
   providers:
     appleOnDevice:
       api: openai-completions
       baseURL: http://127.0.0.1:1976/v1
       models:
         - id: system
           contextWindow: 4096
           input: [text]
   ```
2. Pin the title route to it in the active title provider's config: `provider: appleOnDevice`, `model: system`.

The service itself is managed by this plugin — you never start `fm serve` by hand. When a title request targets the on-device route (a local `baseURL` on port `1976`), the plugin probes `fm serve` and, if it is not running, starts it on demand (`fm serve --port 1976`) and waits for it to become healthy before the request streams. The server lives only as long as DSH does; if it stops, the next title request restarts it automatically. Only the default on-device port is managed, so an unrelated local route is never handed an `fm` server. Check its status anytime with `/session-title-ondevice` (optionally `/session-title-ondevice <port>`).

> The `contextWindow` you declare is what the interceptor uses to trim long conversations to fit. On Apple M3-or-newer with 12 GB+ on macOS 27 the on-device window is 8192; on M1/M2 or macOS 26 it is 4096. A model-selection page for switching routes interactively is planned for a future version.

## Notes

- Blank sessions are left unchanged.
- Subagent-owned sessions are not supported.
- To keep a title pinned, rename it manually — it stays pinned until the next regeneration.

## Docs

- [详细文档（中文）](docs/DETAIL.zh.md)
- [Detail (English)](docs/DETAIL.md)

## License

[MIT](LICENSE) © Zer0xPoint

---

## 中文说明

在侧栏会话右键菜单中添加**重新生成会话标题**：对目标会话重跑标题提供者，解除手动钉住的标题（`source: user`），之后标题恢复随对话自动更新。也可在命令面板输入 `/session-title-regen`。

- **安装**：插件管理器中用 git spec `github:Zer0xPoint/dsh-session-title-regen` 安装，或让 DSH 代理代为安装；安装后重启 DSH 应用。
- **依赖**：开箱即用——DSH 基础包自带标题服务与首条提示词提供者（标题来自首条消息 + 你的默认模型）；想按全对话生成，建议安装 LLM 标题提供者 bundle（如 `@deepseek-ai/dsh-experimental-session-titles-bundle`）。
- **模型与上下文**：本插件不自带任何模型或上下文配置，只用你自己的模型路由。没有可用模型时 LLM 生成失败、命令报错，但若会话此前无标题会先写入确定性回退标题（首条消息前 5 词 / 40 字节），已钉住的标题保持不变；`maxInputBytes` 属于标题提供者配置而非本插件，调大方法见上文 Configuration。
- **长会话配置**：LLM 提供者默认限制 prompt 输入 4096 字节（`maxInputBytes`），长会话重生成会失败。可在 profile 的 `cordis.patch.yml` 中用 `- id: optional-session-title-all-prompts` 覆盖调大（注意：id 覆盖为整行替换，须重述全部字段），示例见上文 Configuration。
- **预算感知标题（v0.2）**：标题请求会被自动裁剪以适配小上下文窗口（如 Apple 本地模型 4096 token），长会话不再因「context size exceeded」硬报错而失败。窗口取自 provider 配置的 `models[].contextWindow`；大窗口或窗口未知的路由原样放行。拦截器常开、安全降级（任何意外形状或缺失配置都原样放行）。详见上文 Budget-aware titling。
- **Apple 本地模型（v0.3 插件自管）**：`/session-title-ondevice` 检测本地模型服务（`fm serve`）并报告健康状态、端口与窗口（可附端口号，默认 1976）。用本地模型作标题路由只需注册 provider 并钉住路由（步骤见上文 Using the Apple on-device model for titles）；`fm serve` 由插件按需托管——标题请求命中本地 1976 路由时自动探测、按需拉起并等待就绪，无需手动启动、无 launchd、零系统改动；服务随 DSH 存活，停止后下次标题请求自动重启。交互式模型选择页留待后续版本。
- **行为**：空白会话保持不变；不支持 subagent 拥有的会话；手动重命名会重新钉住标题，直到下次重生成。
- 详细文档：[docs/DETAIL.zh.md](docs/DETAIL.zh.md)