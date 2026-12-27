# 标题模型选择 500 修复记录（DSH 0.3.0）+ 标题内容来源说明

- 日期：2026-12-27
- 运行环境：DSH `0.3.0-rc.5`（Desktop，profile `desktop`）
- 插件版本：v0.0.5（本修复为 v0.0.6 候选改动，尚未发版）

## 一、症状

插件设置页（Plugins → dsh-session-title-regen → 配置）的「标题模型」下拉框选择模型时报错：

```
bridge select: HTTP 500
```

响应体为 `{ "error": "title config entry unavailable" }`，即宿主侧 `writeTitleSelection` 返回了 `false`。

**与本地 `fm` 无关**：`select` 路由全程只通过 `configEditor` 写配置，从不探测 `fm`。当时 `127.0.0.1:1976` 确实拒连（`fm serve` 未运行），但那只影响真正发往 `appleOnDevice` 的标题*生成*请求，不影响*保存选择*。

## 二、根因

1. 插件硬编码 `TITLE_CONFIG_ID = 'optional-session-title-all-prompts'`（[index.js](../index.js)），指向实验性 all-prompts bundle（`@deepseek-ai/dsh-experimental-session-titles-bundle`）插入的标题配置行。
2. DSH 升级到 `0.3.0-rc.5` 后，旧的实验 bundle 不再被应用：
   - 该 bundle 的 `cordis.patch.yml` 会 `disable: session-title-llm` 并插入 all-prompts 行；但活体里 `session-title-llm` 仍激活、all-prompts 行不存在（`Config.listConfigs` 查 `@deepseek-ai/dsh-session-title-all-prompts-llm` 返回 **0 条**）。
   - profile 的 `package.json`（2026-12-27 09:01 更新）已把该 bundle 移出 `bundles` 数组（`dependencies` 里仍钉着旧版 `0.2.2-rc.5`）。
3. 当前唯一活的标题配置行是 `session-title-llm`（`dsh-base` 内置的 **first-prompt** 提供者 `@deepseek-ai/dsh-session-title-first-prompt-llm`），其 config 只有 `targetWords/targetCjkCharacters/maxInputBytes/maxOutputTokens/timeoutMs`，**没有 `provider`/`model`**（继承主请求路由）。插件旧的形状兜底 `isTitleConfig` 要求 `provider`/`model` 均为字符串，因此也不匹配。
4. 于是 `writeTitleSelection` 遍历全部配置行（约 265 行）无任何匹配 → 返回 `false` → HTTP 500；且该「无匹配」路径当时不写日志，表现为**静默 500**（诊断日志中 0 条 `writeTitleSelection`）。

## 三、证据

| 证据 | 来源 |
|---|---|
| all-prompts 包活体配置 0 条；`session-title-llm` 活体存在（status=schema） | `Config.listConfigs`（cordis_inspect） |
| bundle 的 disable+insert 未生效（`session-title-llm` 仍激活） | dsh-base 与 bundle 的 `cordis.patch.yml` 对比 |
| 诊断日志：12-22 为 all-prompts 帧（"Update … JSON object"），12-26 起为 first-prompt 帧（"Generate … array"）；标题请求走 omlx（主路由）、无 `route rewrite` | `/tmp/dsh-session-title-regen.diag.log` |
| 修复前诊断日志 0 条 `writeTitleSelection`（静默失败） | 同上 |
| `targetWords`/`targetCjkCharacters` 仅出现在两个标题 LLM 提供者段落（形状兜底安全） | 0.3.0-rc.5 `config-catalog.zh.md` |

## 四、修复（index.js）

- 新增 `TITLE_PROVIDER_MODULES`（`@deepseek-ai/dsh-session-title-first-prompt-llm` + `@deepseek-ai/dsh-session-title-all-prompts-llm`），按 `entry.options.name` **动态匹配**活的标题提供者行；保留 legacy id（`optional-session-title-all-prompts`）兜底；形状兜底放宽为仅要求 `targetWords`（`provider`/`model` 可缺省，表示继承主路由）。
- `readTitleSelection`：匹配到行但 `provider`/`model` 未设 → 返回 `undefined`（不改路由，标题沿用主路由）。
- `writeTitleSelection`：写入活行；**无匹配时写诊断日志**（`no session-title provider config row found`），不再静默 500。
- 测试：`test/bridge.test.mjs` 8/8（新增「按模块名匹配活行且无 provider/model 时可写入」「legacy id 兜底」「非标题行不误匹配」）；`interceptor.test.mjs`、`client-lifecycle.test.mjs` 全过。

## 五、活体验证（2026-12-27 10:38）

- 选择器写入成功：profile `cordis.patch.yml` 新增 `- id: session-title-llm` 覆盖（`provider: appleOnDevice`、`model: system`，并按规范重述全部字段）。
- 诊断日志：`writeTitleSelection: title model set to appleOnDevice/system`；随后标题请求 `provider=appleOnDevice … isOnDevice=true`，`ensureFm: probe up=true`（fm 按需拉起），模型返回标题成功。

## 六、标题内容来源：为什么标题不反映最近对话

活体标题提供者是 **first-prompt**（`session-title-llm`）：它**只用首条**合格人类消息生成标题（源码 `frameMessages([first])`、`messageSeqs: [first.seq]`）。

以 `session-3bc0efa4-168b-42ad-85c0-73b3aa2562c0` 为例：

- 当前标题「深夜弥撒第三集评论」，`titleSnapshot.messageSeqs = [8]`——**只用了 seq 8 这一条**；seq 8 正是首条消息「Midnight mass讲的什么？…」（标题即其主题）。
- 该会话共 21 条候选消息（`count: 21`，`lastSeq: 615`），但首条之外的 20 条（含最近的穆斯林相关对话）**从未进入标题请求**。诊断亦显示 `estimated=42 (1 messages), no trim`。
- 因此「最近信息优先度较低」并不成立——不是权重问题，而是 first-prompt 根本**不看**首条之后的任何消息。
- **手动重生成**（`/session-title-regen` → `refresh()`）同样走 first-prompt、仍只取首条，所以无法让标题反映最近内容。

### 想让标题跟随全对话（近期消息参与）

需要 **all-prompts** 提供者（`@deepseek-ai/dsh-session-title-all-prompts-llm`，automatic 模式为 `all-prompts`：随新消息更新标题，近期消息参与）。

- DSH `0.3.0-rc.5` 的 app.asar **自带兼容版**（`0.3.0-rc.5`）的该包与实验 bundle；但 profile 仍钉旧版 `0.2.2-rc.5` 且已移出 `bundles`。
- 切换方法：把 `@deepseek-ai/dsh-experimental-session-titles-bundle` 升到 `0.3.0-rc.5` 并加回 `package.json` 的 `bundles`（该 bundle 会 disable first-prompt、启用 all-prompts），然后重启 DSH。
- 切换后本插件的选择器也能匹配 all-prompts 行（其包名已在 `TITLE_PROVIDER_MODULES` 中），无需再改代码。
- 注意行为差异：all-prompts 会在每条新人类消息后重算标题，标题会随对话频繁变化；first-prompt 只在会话首次建标题时生成一次。