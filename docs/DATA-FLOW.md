# 会话标题重生成 数据流全链路记录

> 目的：把 `/session-title-regen` 从触发到提交标题的完整数据流拆成节点，
> 每个节点都实测插点取证，定位"标题只有一个单词"的真实断点。
> 原则：每一步都要有运行证据，禁止无运行的推测。推测一律标注 `[推测]`。

最后更新：2026-12-14（DSH 0.3.0-rc.1 升级后 client locale 重复注册错误修复，见第九节）

---

## 一、数据流节点总览

标题请求从命令触发到落库，跨越多包。每个节点标注：位置 / 职责 / 关键事实。

| # | 节点 | 包 / 文件 | 职责 | 关键事实 |
|---|------|-----------|------|----------|
| N1 | 命令触发 | `dsh-session-title-regen/index.js` `registerRegen` | 置 `manualRegen=true`，调 `titles.refresh(session, signal)`，`.finally(manualRegen=false)` | 命令注册在 `commands` 服务 |
| N2 | refresh 分派 | `dsh-session-title/lib/index.js` `refresh` L325-356 | 取 titleInput、supersede 旧 work、activate、startProvider | provider 存在时走 provider 路径 |
| N3 | startProvider | 同上 L458-461 | `Promise.resolve().then(runProvider)` + track | 微任务异步，非阻塞 |
| N4 | runProvider | 同上 L463-494 | 读快照事件 → collectSessionTitleMessages → foldSessionTitle(currentTitle) → provider.generate({messages, currentTitle?, route, signal}) | **currentTitle 来自 session/title 事件折叠** |
| N5 | provider.generate | `dsh-session-title-all-prompts-llm/lib/index.js` L109-123 | anchor = currentTitle.source.kind==='provider' ? title : undefined；systemPrompt(config, hasAnchor)；frameMessages(messages, anchor) | **有 provider 标题就 anchor** |
| N6 | systemPrompt | 同上 L44-58 | 含"Aim for about N words / M CJK"；有锚点时追加"return it exactly unchanged…priority over target length" | 锚点规则优先于长度目标 |
| N7 | frameMessages | 同上 L60-66 | 有 anchor → "Update … JSON object:{currentTitle,messages}"；无 anchor → "Generate … JSON array:[messages]" | 决定帧类型 |
| N8 | executeSessionTitleLlm | `dsh-session-title-llm/lib/index.js` L160-227 | prepareCall → deepFreeze(options) → **L199 先 append `session/title-llm-request`（记录原始带锚点 options）** → L210 `call.stream(options)` 触发 waterfall | **日志在拦截器之前写入** |
| N9 | llm/stream waterfall | `dsh-llm/lib/index.js` `stream` L2504-2508 | `ctx.waterfall(this, "llm/stream", options, adapterStream)` | **插件拦截器在此生效** |
| N10 | 插件拦截器 | `dsh-session-title-regen/index.js` `registerInterceptor` L102-126 | manualRegen 且有 currentTitle → 降级 Generate 帧（丢锚点）；重建请求；`ctx.llm.stream(rebuilt)` 短路 | **核心修复点** |
| N11 | rebuildTitleRequest | 同上 L370-375 | 用冻结 options 复制 messages，替换目标帧为无锚点 Generate | 依赖 `inject=['commands','llm']` 才能 `ctx.llm` |
| N12 | adapter dispatch | `dsh-llm` adapterStream L2420+ | 真正向 fm serve 发 OpenAI 请求 | 模型实际生成 |
| N13 | configEditor.configuration | `dsh-config-editor/lib/index.js` | resolveRoute 用它取 baseURL/contextWindow | diag 显示返回 230 条 |
| N14 | 结果提交 | `dsh-session-title` runProvider L480-488 | validateResult → append `session/title` {title, source:{kind:provider}} | 落库，成为下次 anchor |
| N15 | 命令返回 | plugin `registerRegen` handler | `.finally(manualRegen=false).then(snapshot=>…)` | 返回 title 文本 |

---

## 二、节点实测记录（每步附运行输出）

### N6/N7/N10/N11 离线插点测试（test/node-probe.mjs，复用官方+插件真实实现）

运行输出（2026-12-12 22:33）：

- **N6 systemPrompt(有锚点)**：含 `Aim for about 15 words … 40 CJK characters` + 4 条锚点规则（`return it exactly unchanged`、`Keeping its exact wording takes priority over the target length`）。
- **N6 systemPrompt(无锚点)**：只有长度目标，无锚点规则。
- **N7 frameMessages(有锚点)**：`Update the session title from this JSON object:\n{"currentTitle":"项目","messages":[…]}`
- **N7 frameMessages(无锚点)**：`Generate the session title from this JSON array of human messages:\n[…]`
- **N10 parseFrame(anchoredFrame)**：`{prefix:"Update…", currentTitle:"项目", convLen:2}` — 解析正确。
- **N11 rebuild 后 user 帧**：`Generate the session title from this JSON array…` — 帧降级正确，`currentTitle` 字段已移除（`includes('currentTitle')` = false）。
- **N11 rebuild 后 system 是否仍是有锚点版本**：**`true`**（关键缺陷，见下）。
- **TITLE_FRAME.test**：Update 帧 / Generate 帧都识别为 true。

**结论 N11 缺陷**：插件丢锚点只降级了 user 帧（去掉 currentTitle 字段），但 **system prompt 原样保留**，仍含"return it exactly unchanged / priority over target length"。这是"半吊子丢锚点"。

### N12 fm 直连三组对照（curl 真实请求 fm serve :1976，2026-12-12 22:33）

同一会话内容，三种 system+frame 组合：

| 组 | system | frame | 模型输出 | 字符数 |
|----|--------|-------|----------|--------|
| fm-gen | 无锚点规则 | Generate（无锚点） | `Generate a title for a DSH plugin title modification session` | 60 |
| fm-upd | 有锚点规则 | Update（锚点=项目） | `项目` | 2 |
| fm-mixed | **有锚点规则** | **Generate（无锚点）** | 把帧前缀整段回显 | 262 |

**结论**：
1. 模型本身**能**生成长标题（fm-gen 60 字符）—— 模型不是瓶颈。
2. 锚点规则**压倒**长度目标（fm-upd 只回 2 字符）—— 复现"单词标题"根因。
3. **插件当前的"半吊子丢锚点"（fm-mixed）会让模型混乱**：system 说要保留旧标题，user 帧却是无锚点 Generate，模型直接回显帧前缀。这比不丢锚点更糟。

### 运行态版本确认（diag 日志特征字段）

- 工作树 index.js（含 `frame preview` 诊断行）mtime 21:51:52；HEAD 不含该行。
- node_modules 中插件是 symlink → 工作树；index.js 即工作树版本。
- **当前进程（pid 83244，22:29 启动）加载的就是工作树版本**：diag 出现 `reframed=` 字段（工作树独有），旧字段 `trimmed=` 为 0。
- `frame preview` 出现 0 次的原因：**新进程启动后用户还没触发过手动 regen**（最后一次 dispatching 是 13:53:12，属旧进程）。不是版本问题。

### 13:49 / 13:53 两次手动 regen 的完整时序对齐（diag + session 日志交叉验证）

**13:49:47 手动 regen（SEQ 7039，command/run session-title-regen）**：
- diag 13:49:47.956 `anchor DROPPED (manualRegen=true)` → 13:49:48.407 `dispatching unanchored Generate` → 13:49:48.407 重建请求递归进拦截器 `anchor KEPT (currentTitle=undefined)` → 透传。
- session 日志 SEQ 7040（13:49:47.955）记录 **Update+锚点='项目'**（N8 的 L199 在拦截器之前 append 原始请求）。
- 结果 SEQ 7041 TITLE=**'Generate'**（13:49:51.919），SEQ 7042 command/done success text='Generate'。
- **判读**：手动 regen 确实执行了丢锚点+重建，但模型输出是被污染的 'Generate'（fm-mixed 式混乱，或模型把帧前缀词当标题）。**丢锚点生效了，但 system prompt 未同步去锚点导致输出污染**。

**13:53:12 diag `anchor DROPPED`+`dispatching`，但无对应 command/run**：
- session 日志在 13:53:12-13:53:21 之间**无** command/run、无 title-llm-request、无 session/title。
- SEQ 7196（13:53:21.010）是**自动请求**（manualRegen=false，Update+锚点='update'），SEQ 7197 TITLE='update'。
- **判读**：13:53:12 的 diag 属于 `manualRegen` 标志未正确重置的窗口期撞上一个迟到/自动请求，**没有产生标题提交**。这暴露 N1 的 `manualRegen` 全局布尔标志存在竞态：`.finally` 重置时机与请求生命周期不绑定。

---

## 三、断点定位（基于以上运行证据）

**根因链（全部有运行证据支撑）**：

1. **锚点压倒长度**（N5/N6/N7）：provider 检测到已有 provider 标题就 anchor，system prompt 的"保持原词优先于长度"使模型回旧单词。fm-upd 实证：锚点 → 2 字符。
2. **插件丢锚点不彻底**（N10/N11）：只降级 user 帧去掉 currentTitle，**system prompt 原样保留锚点规则**。fm-mixed 实证：半吊子丢锚点 → 模型回显帧前缀（262 字符污染）。13:49 实证：手动 regen 输出 'Generate'（污染词）。
3. **manualRegen 全局标志竞态**（N1）：`.finally` 重置与请求生命周期不绑定，13:53 出现标志窗口期误判，且该次未提交标题。
4. **session 日志记录的是原始带锚点请求**（N8 L199 在拦截器前 append）：所以日志永远显示 Update+锚点，掩盖了拦截器实际派发的无锚点请求——**日志不能用来判断丢锚点是否生效**，必须看 diag + fm 直连。

**真正要修的点**（按优先级）：
- **P0**：丢锚点时必须同步把 system prompt 的锚点规则去掉（否则 fm-mixed 污染）。即 N11 rebuild 时重建 system，去除 4 条锚点规则。
- **P1**：`manualRegen` 标志改为与会话/请求生命周期绑定，消除竞态。
- **P2**：验证 13:53 那次未提交标题的原因（可能是 supersede/abort 时序）。

---

## 四、2026-12-12 23:09 重大修正：真正根因是 fm 长输入输出坍塌/超窗口

> 上述 P0/P1 修复已实施并验证生效（diag 显示 `systemHasAnchorRule=false`、`systemChanged=true`、会话绑定 `sessionId=` 匹配）。
> 但用户实测标题仍是单词"插件"。深入取证后发现**真正的根因不是锚点，而是 fm 模型对长输入的输出坍塌/超窗口**。

### 实测证据（curl 直连 fm :1976，2026-12-12 23:05-23:09）

**证据 1 — fm 日志 token 产出规律**（`/tmp/fm-serve.log`，旧进程）：
```
84   → 9 tokens   （正常）
995  → 2 tokens   （坍塌）
1184 → 2 tokens
3271 → 2 tokens
3316 → 2 tokens
3330 → 2 tokens   （伴随 ERROR 500 Connection closed unexpectedly）
```

**证据 2 — 递增输入长度测试**（无锚点 system + Generate 帧）：
| prompt_tokens | 结果 |
|---|---|
| 197 | 23 token 输出 |
| 1265 | 13 token 输出（正常）|
| 3692 | 9 token 输出（正常，接近窗口）|
| >4096 | **500 "transcript exceeded the model's context size"** |

**证据 3 — 会话 d5433b76 真实对话裁剪测试**（53 条消息，剥离锚点 system）：
| 保留消息数 | 帧字符 | prompt_tokens | fm 输出 |
|---|---|---|---|
| 10 | 983 | 681 | `插件编写与测试策略讨论`（好标题）|
| 15 | 1205 | 805 | `插件编写与文档理解交流`（好标题）|
| 20 | 1584 | 1003 | `插件编写与项目总结`（好标题）|
| 30 | 2365 | 1406 | 正常（英文标题）|
| **53** | **7645** | **>4096** | **500 超窗口** |

### 根因链（全部有运行证据）

1. 会话 d5433b76 累积了 **53 条消息、7645 字符帧**，真实 prompt_tokens **> 4096**，超出 fm 窗口。
2. fm 收到超长输入 → 报 **500 "exceeded context size"**，或输出坍塌成 2 token（一个中文词）。
3. 插件拦截器本有"裁剪对话适配窗口"功能（trimConversation），预算 = `contextWindow(4096) - OUTPUT_RESERVE_TOKENS(512) = 3584` token。
4. **但 `estimateTokens` 用 tokenMeter（通用启发式）或 `字符*0.6` 估算，严重低估 fm 实际消耗** → 估算值 < 3584 → **裁剪未触发** → 完整超长帧发给 fm。
5. fm 报 500 / 输出坍塌 → DSH 拿到错误/短输出 → 标题变成单词"插件"或不变。

### 关键结论

- **锚点规则是"另一个问题"**（确实存在，fm-upd 实验证明），但**当前卡住标题的不是它**——丢锚点+剥离 system 已生效，标题仍单词。
- **当前真正的断点是 N10 的裁剪预算太宽松 + token 估算低估 fm 消耗**。
- fm 安全输入上限实测约 **1400-2400 token**（30 条消息=1406 token 仍正常），远低于配置的 3584 预算。

### 修复方向（P0 改为）

- **收紧裁剪预算**：针对 on-device（fm）路由，预算应基于 fm 真实 token 消耗，大幅降低（如 ≤ 2000 token），而非通用的 3584。
- **或改用更保守的估算**：on-device 路由用 `字符 * 更高系数`（实测 fm 对中文约 0.54+ token/char，且 53 条=7645 char 超窗口），确保超长对话被裁短到 fm 能处理的范围。
- 裁剪后保留"首条 + 最近 N 条"，N 由预算决定（实测 10-30 条能产出好标题）。

---

## 五、待用户决策的下一步

锚点修复（P0 原）+ 会话绑定（P1）已实施且验证生效，但不是标题单词的根因。真正根因是 **fm 长输入超窗口/输出坍塌 + 裁剪预算过宽**。

建议下一步：
1. 改 index.js：on-device 路由收紧裁剪预算（基于 fm 真实 token 消耗），确保超长对话被裁到 fm 能处理（≤ ~2000 token）。
2. 热重载后用户触发 `/session-title-regen`，验证标题变长。

---

## 六、2026-12-13 最终根因确认：pi-ai 把 maxTokens 钳制到 1（wire 抓包实证）

> 上述裁剪修复（ONDEVICE_MAX_INPUT_TOKENS=2000）已实施且生效（diag 显示 trim 正常、
> `on-device conversation fits budget=2000`），但标题仍是单词。用抓包代理截获了
> DSH 发给 fm 的真实 HTTP 请求体，找到最终根因。

### 抓包证据（test/capture-proxy.mjs，:1976 代理 → :1977 真 fm）

2026-12-12 15:45:40（UTC）手动 regen 的真实请求体（`/tmp/fm-capture.log`）：

```json
{
  "model": "system",
  "messages": [ … 完整无锚点 Generate 帧 … ],
  "stream": true,
  "store": false,
  "max_completion_tokens": 1
}
```

**关键事实**：插件 diag 同一时刻记录 `maxTokens=128`（拦截器重建后设置），
但线上发出的是 `max_completion_tokens: 1`。模型被硬上限 1 token → 每次标题只有一个词。
这与锚点规则、对话长短都无关——是**输出 token 上限被钳制**。

### 钳制代码路径（pi-ai 库，只读源码取证）

1. 插件 `rebuilt.maxTokens = 128` → `ctx.llm.stream(rebuilt)` → waterfall →
   `dsh-llm` `adapterStream`（prepared=undefined 分支）→ pi-ai `streamWithSnapshot`。
2. pi-ai `streamWithSnapshot`（dsh-llm-pi-ai L2142-2145）把 `options.maxTokens`（128）
   传给 `models.streamSimple(model, context, { maxTokens: 128, … })`。
3. `openai-completions.js` `streamSimple`（L524-536）→ `buildBaseOptions(model, context, options, apiKey)`。
4. `simple-options.js` `buildBaseOptions`（L18-23）：
   ```js
   maxTokens: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens)
   ```
5. `clampMaxTokensToContext`（L5-9）：
   ```js
   const CONTEXT_SAFETY_TOKENS = 4096;   // 库内硬编码常量
   const MIN_MAX_TOKENS = 1;
   const available = model.contextWindow - estimateContextTokens(context).tokens - CONTEXT_SAFETY_TOKENS;
   return Math.min(maxTokens, Math.max(MIN_MAX_TOKENS, available));
   ```

### 数值验证（用 diag 实测输入估算 1904 token）

| 参数 | 值 |
|---|---|
| contextWindow（配置） | 4096 |
| 输入估算（diag `estimated=1904`） | 1904 |
| CONTEXT_SAFETY_TOKENS（pi-ai 常量） | 4096 |
| available = 4096 − 1904 − 4096 | **−1904** |
| Math.max(1, −1904) | 1 |
| Math.min(128, 1) | **1** ← 线上值 |

`CONTEXT_SAFETY_TOKENS` 恰好等于配置的 contextWindow，available 恒为负，
maxTokens 恒被钳到 1。**这就是 `max_completion_tokens: 1` 的来源，与插件设多大无关。**

### 修复

把 `~/.dsh/profiles/desktop/cordis.patch.yml` 中 `appleOnDevice` 模型的
`contextWindow` 从 4096 改为 **8192**：

```
available = 8192 − 1904 − 4096 = 2192
maxTokens = Math.min(128, 2192) = 128  ✓
```

fm 实际窗口仍由 fm 自己把关；配置里的 contextWindow 只是 pi-ai 用来做钳制计算的
声明值。8192 让安全余量不再吃掉全部窗口。插件侧 `REGEN_MAX_OUTPUT_TOKENS=128`
的覆盖保留（它解决的是"冻结请求带 maxTokens:1"这一层）。

### 验证清单（用户触发 regen 后）

1. diag dispatch 行 `maxTokens=128`
2. `/tmp/fm-capture.log` 最新 BODY `max_completion_tokens` > 1（应为 128）
3. diag `model returned text=…` 为完整长标题（非单词）
4. GUI 标题显示为长标题

---

## 七、2026-12-13 自动标题请求修复 + 全请求中文化

> 研究自动标题请求逻辑后确认：自动更新失败的根因是**自动请求即使算出了裁剪（reframed），
> 拦截器也只把它交给 `onDeviceTitleStream` 透传，reframed 被整个丢弃** → 实际发出未裁剪的
> 原始冻结请求 → 超长输入超 fm 4096 窗口 → fm `500 transcript exceeded the model's context
> size` → `provider.generate` 抛错 → `runProvider` 不落库（它只在成功后无条件 append）。
> 手动 regen 因走重建+派发（裁剪 + maxTokens=128）而成功——这就是"手能动、自动不能"的差异。

### 改动（index.js）

1. **分流放宽**（`registerInterceptor`）：原条件 `isTitle && manual && reframed` 改为
   `isTitle && reframed`。任何带 reframed 的标题请求（手动丢锚点 / 自动裁剪）都走
   `rebuiltTitleStream` 重建+派发，自动超长请求因此被裁剪（修 fm 500）+ maxTokens=128（修单词）。
   无 reframed 的短请求仍透传（ensureFm + next）。
2. **函数更名**：`manualTitleStream` → `rebuiltTitleStream`（现服务手动+自动），diag 前缀
   `manual regen:` → `title rebuild:`。
3. **中文化**：新增 `applyLanguageDirective`，在 `rebuildTitleRequest` 里把官方 system prompt 的
   `Use the language of the messages.` 替换为 `Always write the title in Chinese (简体中文), …`。
   best-effort：措辞变化找不到该行则原样保留。手动/自动重建请求都应用。

### 锚点决策（B-保锚）

自动请求保留锚点（Update 帧 + 锚点规则），仅裁剪 + 中文化；手动 regen 丢锚点。防标题 churn。
`[推测]` 若既有标题为英文且主题未变，锚点"保持原词"可能与中文化指令冲突，但该场景少见，
且可手动 regen 修正。

### 递归安全

重建后经 `ctx.llm.stream(rebuilt)` 再入拦截器时，裁剪后的对话已 fits budget、锚点已处理，
reframed=undefined → 走透传分支，不会二次重建（与手动路径既有行为一致）。

### 验证清单

1. diag 自动请求出现 `title rebuild: … language directive applied (force Chinese)`。
2. 长会话自动更新能落库（session 日志出现新的 `session/title`）。
3. 标题为中文、非单词。
4. 短会话标题不回退；手动 regen 仍正常。

## 八、2026-12-13 透传指令缺口：短对话英文标题（实测后修复）

> 用户重启后在新会话（session-aafec401）实测，暴露第七节修复的覆盖缺口：
> **中文化指令只注入重建请求，而短对话的标题请求走透传，指令根本没生效。**

### 实测证据（session-aafec401 会话日志 + diag）

| 时间（本地） | 事件 | 结果 |
|---|---|---|
| 10:57:12 | 首条消息「从1数到10」（中文），fallback 标题「从1数到10」 | 中文（fallback 正常） |
| 10:57:15 | 首次 provider 生成（diag：`reframed=false` 透传） | **'Number Sequence'（英文）** —— fm 无视官方 "Use the language of the messages"，对中文消息输出英文 |
| 10:58:06 | 离题消息「我是谁？我适合做什么？」，更新触发（LLM-REQUEST 有记录） | 更新正常触发 |
| 10:58:09 | provider 提交（nMsgs=2，模型看到新消息） | **仍为 'Number Sequence'** —— 官方 Update 帧的 4 条反抖动规则 + fm 模型 → 锚点粘性 |

根因（代码层）：`analyzeTitleRequest` 只在 `frameChanged || systemChanged`（手动去锚 /
超预算裁剪）时置 `reframed`；短对话自动更新 `reframed=undefined` → 透传分支 →
`applyLanguageDirective` 与 `maxTokens=128` 覆盖都不生效。

### fm 验证（2026-12-13，全部 status=200，指令=替换语言行）

| # | 场景 | fm 输出 | 结论 |
|---|---|---|---|
| H | 中文首消息 + 指令（Generate） | 「从1到10的编程助手交流」 | 问题 1 可被指令修复（`**` 包裹由 provider `titleFromOutput` 剥掉） |
| G | 英文锚点 + 指令 + 离题中文消息（Update） | 「编号序列」（旧话题中译） | 语言被强制，但话题粘性仍在 |
| I | 中文锚点 + 指令 + 离题消息 | 锚点原样保留 | 反抖动规则 1/2/4 压过指令 |
| J | G + 话题变更条款 | 「从1到10的序列分析」（仍旧话题） | **条款无效，不采纳** |
| K | 条款 + 中文锚点 + 同话题追问 | 锚点保留 | 条款无抖动收益，仅存档 |

### 修复（index.js）

1. 新增 `LANGUAGE_LINE_MARKER` 常量（与 `applyLanguageDirective` 共用，消除重复字面量）。
2. `analyzeTitleRequest` 增加 `needsDirective`：on-device 路由 + system 为字符串 +
   尚不含 `LANGUAGE_DIRECTIVE` + 含语言行。它与 `frameChanged || systemChanged` 一起
   决定 `reframed`；仅指令成立时打 diag `analyze: … rebuild for directive only`。
   `rebuildTitleRequest` 无需改动：指令注入与 `maxTokens=128` 已无条件生效。
3. **递归收敛**：重建请求 system 已含指令 → 重入拦截器 `needsDirective=false` → 透传。
4. **降级**：provider 措辞变化、语言行找不到 → `needsDirective=false` → 透传，不会无限重建。
5. 非 on-device 路由与无 system 字符串的请求不受影响（仍透传）。

### 问题 2 的设计边界（不改代码）

离题消息在 B-保锚 下保留锚点话题：英文锚点会被强制中译（G 的「编号序列」），中文锚点
原样保留（I）。话题变更条款经 J 实测对 fm 无效。话题真正变化时的可靠手段是手动
`/session-title-regen`（丢锚点 + 去锚点规则，09:16 / 10:24 两次实测均产生全新标题）。

### 验证清单（用户重启后）

1. 中文首消息的短会话 → 中文标题（diag 出现 `language directive applied`，且短请求 `reframed=true`）。
2. 离题消息 → 更新触发、标题为中文（旧话题中译或扩展属预期；需新话题标题用手动 regen）。
3. 长会话自动更新、手动 regen 行为不回退（第七节清单仍成立）。

---

## 九、2026-12-14 DSH 0.3.0-rc.1 升级：client locale 重复注册错误（client.js）

### 现象

升级 DSH 至 0.3.0-rc.1 后插件报错：
`dsh-session-title-regen: locale namespace "sessionTitleRegen" already has locale "zh"`。
右键菜单项「重新生成会话标题」随之消失（apply 在 locale 步骤抛出，后续 slots.inject 未执行）。

### 定位证据（全部源码取证，运行态核对）

1. **抛出点**：`dsh-client-locale/src/client/index.ts` L419-423 —— `register` 对已占位的
   (ns, locale) 直接抛错（文档注释：single occupant，一个 namespace 的文本只有一个 owner）。
2. **触发路径**：`dsh-client-modules/src/client/entries.ts` —— `reconcile()` 发现模块 rev
   变化（L312）即走 `replace()`（L266-280）：`tearDownEntryFiber` .dispose fiber →
   `modules.import` 重新导入代码 → `entry.refresh()` 重跑 apply()。DSH 升级会重新生成
   boot manifest 的 revision，客户端模块随之进入 replace 周期；此后 FAILED fiber 每次
   reconcile 还会经 `fiber.update`（L318）重试并再次抛出。整页刷新只能临时消除（locale
   注册表是内存态、刷新即清空），下一次 replace 周期（升级、link 目录文件变化）再触发。
3. **本插件缺陷**：client.js 在 apply() 里直接调 `ctx.locale.register(NS, 'zh'|'en', …)`，
   返回的 disposer 被丢弃、未挂 ctx.effect —— fiber dispose 时 locale 注册存活，重导入后
   第二次 apply 的第一个 `register('zh')` 即抛错。
4. **运行态核对**：cordis_inspect 查 `sidebar.workspaces.session.menu.item` slot occupants
   为空 —— 证实 apply 在 locale 步骤中断。
5. **生态对照**：dsh-auto-review、dsh-our-free-model、dsh-skills-manager 在 0.3.0-rc.1 上
   均用 `ctx.effect(() => ctx.locale.register(NS, { zh, en }, label)` 模式，无此报错。

### 修复（client.js）

1. locale 注册包进 `ctx.effect(…, 'dsh-session-title-regen: dictionaries')`：dispose 时
   执行 register 返回的 disposer（注册移除），再激活时重注册，replace 周期收敛。
2. **陈旧占位容忍（自愈）**：逐语言注册 + 捕获 `already has locale` ——升级当刻页面上
   留着旧代码注册、无 disposer 的字典，若不容忍则新代码 apply 仍抛错、必须整页刷新。
   容忍后：内容相同则原地保留，无需刷新即自愈；部分陈旧（仅 zh）时 en 仍正常注册。
   非重复类错误照常上抛。
3. `ctx.slots.inject(…)` 同样包进 `ctx.effect(…, 'dsh-session-title-regen: menu item')`
   ——注入的 disposer 原先同样被丢弃，属同一生命周期漏洞，一并修复。
4. 组件逻辑、slot id、order 500、命令调用均不变；host 侧 index.js 不涉及 locale，无需改动。

### 验证

- `test/client-lifecycle.test.mjs`：模拟 dispose → 重导入 多轮激活周期。旧模式（直接
  register）第二轮激活抛错（负对照，证明测试能抓住回归）；新模式三轮周期全部通过，
  且每轮断言：zh/en 字典在册、菜单项注册、组件渲染出 menuitem 按钮、点击派发
  `/session-title-regen`、dispose 后字典与注入清空。Test 3 覆盖陈旧占位自愈：
  全陈旧（zh+en 无 disposer）与部分陈旧（仅 zh）两种迁移态下 apply 均不抛错、
  菜单正常注册、后续周期收敛。
- 执行结果（2026-12-14，Node v22.11.0）：
  - `node --check client.js` 通过；
  - `node test/client-lifecycle.test.mjs`：Test 1 OK（负对照复现抛错）、Test 2 OK（三轮周期）；
  - `node test/interceptor.test.mjs`：全部通过（host 侧无回归）。
- 用户重启验证清单：① 无插件错误提示；② 会话右键菜单出现「重新生成会话标题」；
  ③ 点击后标题按既有链路更新；④ 设置页语言切换 zh/en 菜单文案正确。
