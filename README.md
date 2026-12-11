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
- An LLM title-provider bundle (e.g. `@deepseek-ai/dsh-experimental-session-titles-bundle`) is recommended; without a provider, regeneration falls back or no-ops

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
- **依赖**：建议安装 LLM 标题提供者 bundle（如 `@deepseek-ai/dsh-experimental-session-titles-bundle`）；无提供者时走回退或空操作。
- **长会话配置**：LLM 提供者默认限制 prompt 输入 4096 字节（`maxInputBytes`），长会话重生成会失败。可在 profile 的 `cordis.patch.yml` 中用 `- id: optional-session-title-all-prompts` 覆盖调大（注意：id 覆盖为整行替换，须重述全部字段），示例见上文 Configuration。
- **行为**：空白会话保持不变；不支持 subagent 拥有的会话；手动重命名会重新钉住标题，直到下次重生成。
- 详细文档：[docs/DETAIL.zh.md](docs/DETAIL.zh.md)