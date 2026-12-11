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
- **行为**：空白会话保持不变；不支持 subagent 拥有的会话；手动重命名会重新钉住标题，直到下次重生成。
- 详细文档：[docs/DETAIL.zh.md](docs/DETAIL.zh.md)