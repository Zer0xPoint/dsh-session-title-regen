# 实施计划 v0.5：手动重新生成 + ANE + 插件页模型选择

状态：实测修复收敛，待用户实地验证与提交（2026-12-15）。承接 `docs/design-title-model-page.md`（v0.4）——本计划解除其 WP2 阻塞并落地模型选择页；实地验证发现的两 bug 修复见 §10。

## 0. 目标与成功标准

插件定位收敛为三件事：

1. **手动重新生成标题**——会话菜单现有命令，去锚点强制重生成。
2. **Apple ANE（M1+）**——`fm serve` 按需 spawn、预算裁剪、指令注入。
3. **标题模型插件页可选**——ANE 或其他已注册模型，对自动 + 手动统一生效。

成功标准：

- 插件页出现模型选择 UI，可选并保存模型（含 ANE）。
- 自动标题（官方 bundle 驱动）与手动重新生成都使用选中模型。
- 选中 ANE 时 fm/裁剪/指令照常；选中其他模型走该路由。
- 与官方 session-titles bundle 共存（不禁用、不注册 provider）。
- 测试通过；文档/元数据反映新定位；版本 0.0.5；提交前经用户确认。

## 1. 已确认决策（本轮讨论收敛）

| # | 决策点 | 结论 |
|---|--------|------|
| D1 | 官方 bundle | 保留，驱动自动生成；不禁用 |
| D2 | provider 注册 | 插件不注册 sessionTitle provider（无单槽冲突） |
| D3 | ANE 路由 | 保留 llm-pi-ai 配置（可见于模型列表）；无新增适配器 |
| D4 | 选择生效范围 | 自动 + 手动统一（拦截器改写路由） |
| D5 | 选择 UI | 插件页配置卡片（仿 dsh-free-search） |
| D6 | 选择存储 | 见 §3（bridge + configEditor 主选） |
| D7 | 代码性质 | 增量（设置页 + 改写），**不裁剪**（用户确认现有代码都有用） |

## 2. 关键机制与证据

1. **设置写入 Remote 已确认**——settings-controller 暴露 `update(ns, patch, expectedRevision)` / `replace` / `mutate`（`dsh-api-settings-controller/lib/index.js` L606–632），客户端可经远程命名空间写插件配置。解除 design-title-model-page.md WP2 标注的"unconfirmed"阻塞。
2. **插件 Config = profile-owned 设置命名空间**——rc.1 起插件配置移入 profile-owned Config；`.volatile()` 字段由 Loader 提供 live 引用，profile 编辑就地提交、读取见最新值（dsh-free-search `lib/index.js` L1795–1797；`resolveConfig` L2102 解包）。`export { Config }` 供 Loader 读取（L4799）；`apply(ctx, config)` 收 config。
3. **schemastery 解析风险**——profile node_modules 有 `@deepseek-ai/schemastery` 3.19.0（含 `.volatile()`），但从链接路径可解析、从 workspace 真实路径向上解析失败（我们插件是 `link:` 链接进 profile 的，node 默认按真实路径解析依赖）。见 §3 选型。
4. **配置卡片载体**——`plugins.bundle.config`（key=包名）渲染 bundle 页配置区；`plugins.row.config`（key=`<包名>#<行id>`）渲染行配置页。dsh-free-search 两者都挂（`lib/client.js` L7196–7227）。本插件是 bundle（package.json `dsh.bundle.patch`）。
5. **模型列表数据源**——`ctx.remote.models.catalog()` 返回分组模型（含 ANE `appleOnDevice/system` + omlx 等已注册路由）；选择器据此渲染。
6. **拦截器改写**——llm/stream waterfall 监听器重建冻结 options 后派发（现有逻辑已具备重建能力）；扩展为同时改写 provider/model 为选中模型。
7. **命令通道限制**——`ctx.remote.commands.execute` 需 sessionId；全局配置页无会话上下文 → 保存走设置命名空间/bridge 而非命令（design doc WP2 阻塞点）。
8. **configEditor 为宿主服务**——`entries()` / `configuration()` / `edit()`（无 @Remote）；`edit(entry, change)` 写 profile patch override（design doc item 5）。可作 bridge 的存储后端。

## 3. 设置机制选型

**定案：bridge HTTP 路由 + configEditor（无 schemastery 依赖）**

- 客户端设置卡片经插件自建 bridge 路由读/写选中模型（dsh-free-search 已验证模式）。
- 宿主 bridge：读 `configEditor.configuration(titleEntry)` 得当前选中；写 `configEditor.edit(titleEntry, …)` 落 profile patch。
- 拦截器经 `configEditor.configuration(titleEntry)` 实时读选中模型 → 改写 options.provider/model。
- 优点：无外部依赖（configEditor 为注入服务），规避我们插件 `link:` 链接导致的 schemastery 解析风险；无 @Remote（避开 typert 生成器重量）。

**备选：插件 Config（schemastery settings namespace）+ `ctx.remote.settings.update`**

- rc.1 标准方式，volatile 热更新最顺。但依赖 schemastery 可解析（§2.3 风险）。实施时先验证：若 loader 以链接路径解析插件模块则可用；否则回退主选。

**选中模型存储位置**：标题配置条目（bundle 的 provider/model，即"标题模型"语义本身）。拦截器读取并改写；bundle 自身钉住路由作为占位（拦截器改写覆盖它）。

## 4. 改动清单

### 4.1 index.js（宿主）

- inject 增加所需服务（configEditor / bridge 所需）。
- 新增 bridge 路由：GET 读当前选中模型；POST 写入选中模型（configEditor.edit）。
- 拦截器扩展：标题请求派发前读选中模型，改写 options.provider/model；ANE 选中 → ensureFm + 裁剪 + 指令（按路由分支沿用现有逻辑）；选中路由失效 → 降级回落钉住路由。
- 保留：ensureFm、`/session-title-ondevice`、`/session-title-regen`、菜单。

### 4.2 client.js（客户端）

- 新增配置卡片：`ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-session-title-regen' }, Component))`。
- Component：模型选择器（数据源 `ctx.remote.models.catalog()`，分组渲染含 ANE）+ 当前选中回显 + 保存。
- 保存：fetch 插件 bridge 路由 POST 选中模型。
- locale zh/en 补卡片文案键。
- 保留现有菜单项。

### 4.3 文档/元数据重定位

- README.md：Requirements 过期"0.2.2-rc.5"→当前版本；定位改为"手动重新生成 + ANE + 模型选择"；新增设置页说明。
- package.json：description 更新；version 0.0.4→0.0.5。
- locale/ 元数据：补卡片文案键。
- docs/DETAIL.md / DETAIL.zh.md：定位与功能描述更新。
- docs/design-title-model-page.md：状态更新（WP2 解除阻塞并落地）。

### 4.4 测试

- interceptor.test.mjs：扩展路由改写用例（选中 ANE/其他/失效降级）。
- 新增设置读写测试（bridge 往返 + 选中生效）。
- client-lifecycle.test.mjs：覆盖新卡片注册生命周期。

## 5. 实施顺序（文档先行，用户规则）

1. 文档/元数据重定位（README、DETAIL、locale 元数据、design doc 状态）。
2. index.js：bridge 路由 + 拦截器路由改写。
3. client.js：配置卡片 + bridge 读写。
4. 测试扩展 + 运行。
5. 版本 0.0.5。
6. 用户确认后提交（docs 与代码同步）；推送待用户实测指令修复后一并处理。

## 6. 边界与失败模式

- 选中模型路由失效/不存在：拦截器降级回落钉住路由，不阻断标题生成。
- fm 不可用但选中 ANE：ensureFm 按需 spawn；失败报错降级（保留旧标题）。
- bridge 不可用/设置不可写：卡片提示 + 降级为手动配置。
- bridge 路由时序（宿主 reload 窗口期 exact 路由未注册，共享 /api 通道返回纯文本 "not found"）：describe 检查 res.ok 后对 404/5xx/网络错误退避重试至多 3 次，失败显示重试按钮；BRIDGE 保持相对路径（与宿主传输层 `path.slice(1)` + baseURI 约定一致，前导斜杠会丢部署前缀）。select 仅检查 res.ok 不重试。
- locale 僵尸字典（pre-fix 周期无 disposer 注册残留）：NS 由字典内容哈希派生——内容相同映射同一 ns（容忍仅作安全网），内容变化必得新 ns 自愈、无需刷新；legacy base ns 僵尸不再与新哈希 ns 碰撞。
- catalog 为空：选择器提示无可用模型。
- 选中变更即时生效（拦截器实时读配置），无需重启。
- 非标题请求（agent-loop/工具）：拦截器 passthrough，绝不改写。

## 7. 验收矩阵（Desktop 重启后实测）

1. 插件页出现模型选择器，列出 ANE + omlx 等。
2. 选 ANE → 保存 → 新会话自动标题走 fm（日志确认 127.0.0.1）。
3. 选 omlx → 保存 → 自动标题走 omlx。
4. 手动重新生成（菜单）→ 用选中模型。
5. 选中路由失效 → 降级回落，标题仍生成。
6. fm 缺席选 ANE → guidance/降级路径。
7. 与官方 bundle 共存：自动标题照常（bundle 驱动），插件页选择覆盖路由。

## 8. 假设与待确认项

- [待确认] bridge 存储后端：configEditor 对标题条目（及插件自身条目）的可编辑性需运行时验证。
- [待确认] 备选 schemastery 方案：loader 是否以链接路径解析插件模块（决定 Config 方案可用性）。
- [假设] 选择为全局（配置页无会话上下文），非 per-session。
- [已定] 代码为增量、不裁剪（用户确认现有代码都有用）；只新增设置页 + 拦截器路由改写。

## 9. 版本与提交

- version 0.0.5；docs 与代码同步提交；推送待用户实测后。

## 10. 实测 bug 修复记录（2026-12-14/15）

实地验证发现三处问题（两 bug 修复 + 一环境性发现），根因与修法（证据详见 `docs/design-title-model-page.md` 的「Field-test fixes」节）：

1. **raw keys（locale 僵尸字典）**——pre-fix 周期（6498080）无 disposer 注册字典，僵尸存活于 base ns `sessionTitleRegen`；现代码容忍碰撞但保留旧内容（仅 regenerateTitle 键），titleModel 等新键查不到 → raw keys。**修法：内容哈希 NS**（FNV-1a over `JSON.stringify(dictionaries)`）——内容相同映射同一 ns（容忍语义变 sound），内容变化必得新 ns 自愈；legacy 僵尸不再与新哈希 ns 碰撞。
2. **"not found"（bridge 路由时序）**——URL 构造本就正确（GUI 传输层用 `path.slice(1)` + baseURI 相对约定，baseURI 为根路径）；纯文本 "not found" 来自共享 /api 通道：鉴权通过、到达 /api 前缀，但当时 exact 路由未注册（宿主 reload 窗口瞬态竞态）。diag 日志 10:41:19 孤立 `writeTitleSelection`（真实宿主成功保存）证明失败为瞬态。**修法：describe 检查 res.ok + 对 404/5xx/网络错误退避重试至多 3 次 + 错误态重试按钮；select 仅检查 res.ok；BRIDGE 保持相对路径。**

3. **标题带 `<title>` 标签（模型输出标记）**——strata（本地 Qwen `local-strata/qwen4-35b-a3b-ud-iq4_xs`）把标题包在 `<title>…</title>` 里输出；DSH 标题提取与 normalize 不剥 HTML 标签，原样入库并经 currentTitle 反馈延续。**修法：拦截器在唯一咽喉处对全部标题路径输出剥掉 `<title>`/`</title>` 标记（token 级、跨块稳健），并在构建框架时清洁 currentTitle；旧污染标题下次重生成自愈。**
4. **（环境性，非代码）端上 system 模型 503**——`modelNotReady`（macOS 层面）；fm `/health`、`fm models`、`fm respond` 一致报错，Mac 未重启，路由正确。用户确认根因是 **Siri 语言**设置门控 Apple 智能端上模型可用性——设为受支持语言后 `system` 就绪（`✓ system (AFM 3 Core)`）；`pcc` 另需真 Terminal.app 上下文。无代码改动。

测试影响：`test/client-lifecycle.test.mjs` Test 2/3 适配新 ns 方案（扫描含 titleModel 的 ns、僵尸不碰撞断言、同内容容忍路径），新增同内容双 apply 容忍用例；interceptor 测试新增 `<title>` 剥标签用例（整标签 / 跨块拆分 / 无标签）；bridge 测试不受影响。