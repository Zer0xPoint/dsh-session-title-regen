# 修复：重生成标题被锚点锁死（v0.0.4）

## 问题

`/session-title-regen` 重生成的标题只有 1–2 个字（如「插件」），基本不可用；且一旦出现过短标题，之后每次重生成都返回同一个短标题，越重命名越短。

## 根因（受控实验确认）

标题 provider（`dsh-session-title-all-prompts-llm`）在 `runProvider` 时把当前标题作为 `currentTitle` 传入；当其 `source.kind === "provider"` 时，provider 取 `anchor`，改用 **Update 框架**（`{currentTitle, messages}`），并在系统提示词追加稳定性规则——「不得改写/缩短现有标题，保留原措辞优先于目标长度」。

`SessionTitleService.refresh` 只解除 **user** 来源的标题固定；provider 来源的标题仍会成为锚点。于是短标题一旦成为锚点就被永久锁死：后续每次重生成，模型都被稳定性规则要求「原样保留」这个短标题。

受控实验（同一会话 27 条真实消息、本地 `system` 模型、fm 端点）：

| 场景 | 用户消息 | 结果 |
| --- | --- | --- |
| Update 框架 + 锚点「插件」 | `{currentTitle, messages}` | 返回「插件」（锁死） |
| 降级成 Generate 框架（丢 `currentTitle`），系统提示词仍保留稳定性规则 | 纯消息数组 | 「插件项目设计讨论」（8 字，正常） |
| 降级成 Generate 框架 + 干净系统提示词 | 纯消息数组 | 「插件项目设计讨论」（同上） |

结论：**只需把用户消息里的 Update 框架降级成 Generate 框架（丢锚点）即可解锁；系统提示词里残留的稳定性规则不影响生成。**

## 修复

拦截器（`llm/stream`）新增「手动重生成」门控：

- `/session-title-regen` 命令触发时置位模块级 `manualRegen` 标志，`refresh` 完成（成功或失败）后清除。
- 拦截器检测到标题请求是 Update 框架且 `manualRegen` 为真时，把它降级成 Generate 框架：前缀换成 Generate、丢弃 `currentTitle`，强制模型全新生成。
- 自动标题更新（非手动重生成）不受影响，保留锚点与稳定性规则，行为不变。

该改动与既有的「预算截断」逻辑合并：框架需要重写（丢锚点或截断）时统一重建消息，只在 `frameChanged` 时才替换 `options.messages`。

## 测试

`test/interceptor.test.mjs` 新增两例（共 7 例，全部通过）：

- **Test 6**：手动重生成时 Update 框架降级为 Generate（锚点被丢弃、正文变为纯消息数组）；`refresh` 完成后标志清除，后续 Update 框架原样通过。
- **Test 7**：无手动重生成时 Update 框架保留锚点、原样通过。

## 待办

- E2E：重启 DSH 后对「锁死」会话执行 `/session-title-regen`，确认产出正常长度标题。
- 发版 / 推送 / awesome-dsh-plugin 市场 PR：均需用户确认后执行。