# 会话标题重生成

在侧栏每个会话行的右键菜单中添加**重新生成会话标题**。

## 依赖与版本要求

- **DSH 版本**：`engines.dsh` 为 `^0.3.0-rc.5`；本插件面向 DSH 0.3.0+ 的标题拓扑，不会加载到 0.2.x 或 0.4.x。
- **模型提供者**：标题生成使用你已配置的路由；插件不自带模型。Apple 本地模型路由需要 Apple 的 `fm` 工具（插件按需托管本地 1976 端口的 `fm serve`）。
- **全对话标题（可选）**：默认使用内置首条提示词提供者（只取首条消息）。想让标题跟随整个对话，需启用 all-prompts 提供者（`@deepseek-ai/dsh-session-title-all-prompts-llm`，通过 `dsh-experimental-session-titles-bundle`）；请使用与 DSH 匹配的 bundle 版本（0.3.0-rc.5 自带兼容版）。

## 用法

- 在侧栏右键点击会话，选择**重新生成会话标题**；或在命令面板输入 `/session-title-regen`。
- 标题会按会话消息重新生成；被手动固定的标题会解除固定。标题是否随对话继续自动更新取决于当前提供者：内置首条提示词提供者只取首条消息；all-prompts 提供者随对话更新标题。
- 想保持标题不变：手动重命名即可——手动重命名会钉住标题，直到下次重新生成。

## 限制

- DSH 基础包自带首条提示词标题提供者（`session-title-llm`），开箱即可生成标题；想按全对话生成可另装实验性 all-prompts bundle。完全没有任何 LLM 提供者时，使用内置回退按首条消息派生标题。
- LLM 类标题提供者有输入上限（`maxInputBytes`，默认 4096 字节）：框架输入超限时生成会失败，错误只写入控制台日志、标题保持不变。可在 profile 的 `cordis.patch.yml` 用 `- id: session-title-llm` 覆盖调大（用实验性 all-prompts bundle 时则用其 `optional-session-title-all-prompts` 行）；注意 id 覆盖的 config 是整行替换（不深合并），必须重述全部字段。
- 不支持 subagent 拥有的会话。
- 没有任何消息的会话保持不变。

## 预算感知标题（上下文窗口溢出）

小**上下文窗口**的标题路由（如 Apple 本地模型，4096 token）会对过长的框架对话硬报错——`HTTP 500：transcript exceeded the model's context size`——标题保持不变。这与上文的 `maxInputBytes` 字节上限不同：`maxInputBytes` 在请求发出前拒绝，而上下文窗口由模型端点强制。

本插件运行一个常开的 `llm/stream` 拦截器。当标题请求的框架对话超出路由窗口时，把它裁剪到窗口内——保留首条消息加最近的若干条，总额控制在窗口减去系统指令与输出的 token 预留之内。窗口取自你的 provider 配置（`models[].contextWindow`）；大窗口或窗口未知的路由原样放行。拦截器从不改写非标题请求，遇到意外形状或错误即让行，因此不会破坏标题生成或 agent 循环。拦截器同时会剥掉某些模型（如 Qwen）在标题输出外包裹的 `<title>`/`</title>` 标记，保证入库标题干净。

## Apple 本地模型

`/session-title-ondevice` 检测 Apple 的 `fm` 工具并探测本地 `fm serve` 端点（`/health`），报告 `fmFound`、`healthy`、`port`（可附参数，默认 1976）与近似 `window`。要用本地模型作标题路由，需在 profile 注册 provider 并钉住标题路由——见 README「Using the Apple on-device model for titles」。`fm serve` 本身由插件按需托管（v0.0.3）：标题请求命中本地 1976 路由时自动探测、按需拉起并等待就绪，无需手动启动、无 launchd、零系统改动；服务随 DSH 存活，停止后下次标题请求自动重启，且只托管默认端口、不会误拉到其它本地路由。交互式标题模型选择页已上线（插件设置面板，见 README「Title model selection」）。
