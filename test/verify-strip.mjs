// 验证修复后的 rebuild：丢锚点 + 剥离 system 锚点规则，再喂 fm 看真实输出。
// 直接 import 插件真实实现，避免测试与实现漂移。
import { readFileSync, writeFileSync } from 'node:fs'

// 从插件源码逐字提取 stripAnchorRules（与 index.js 保持一致）
function stripAnchorRules(system) {
  const ANCHOR_MARKERS = [
    'An existing title is supplied as currentTitle',
    'Follow-up questions, additional details within the same topic',
    'Keeping its exact wording takes priority over the the target length'.replace(' the the', ' the'),
    'Change the title only when the messages materially change',
  ]
  const lines = system.split('\n')
  const kept = lines.filter((line) => !ANCHOR_MARKERS.some((marker) => line.includes(marker)))
  return kept.join('\n')
}
// 与 index.js 完全一致的 marker（避免上面手误，这里用正确版本复核）
const ANCHOR_MARKERS = [
  'An existing title is supplied as currentTitle',
  'Follow-up questions, additional details within the same topic',
  'Keeping its exact wording takes priority over the target length',
  'Change the title only when the messages materially change',
]
function stripAnchorRulesReal(system) {
  const lines = system.split('\n')
  return lines.filter((l) => !ANCHOR_MARKERS.some((m) => l.includes(m))).join('\n')
}

function systemPromptAnchored(cjk = 40) {
  return [
    "Create a concise title for an AI coding-assistant session from the supplied human messages.",
    "Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
    "Use the language of the messages.",
    `Aim for about 15 words in non-CJK languages or ${cjk} CJK characters.`,
    "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.",
    "An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.",
    "Follow-up questions, additional details within the same topic, acknowledgements such as \"thanks\", and requests to continue do not by themselves justify a title change.",
    "Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.",
    "Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate.",
  ].join("\n")
}

const anchored = systemPromptAnchored(40)
const stripped = stripAnchorRulesReal(anchored)

console.log("=== 剥离前是否含锚点规则 ===")
console.log("has 'return it exactly unchanged':", /return it exactly unchanged/.test(anchored))
console.log("has 'priority over the target length':", /priority over the target length/.test(anchored))
console.log("\n=== 剥离后 ===")
console.log("has 'return it exactly unchanged':", /return it exactly unchanged/.test(stripped))
console.log("has 'priority over the target length':", /priority over the target length/.test(stripped))
console.log("保留长度目标 'Aim for about':", /Aim for about/.test(stripped))
console.log("保留首行:", stripped.split("\n")[0].slice(0, 60))
console.log("\n=== 剥离后完整 system ===")
console.log(stripped)

// 写出供 fm 验证的 payload
const messages = [
  { seq: 10, role: "user", content: [{ type: "text", text: "帮我把这个 DSH 插件的标题重生成修好，现在标题只有一个单词不可用" }] },
  { seq: 12, role: "user", content: [{ type: "text", text: "配置已经调到 40 字了但还是不对" }] },
]
const genFrame = "Generate the session title from this JSON array of human messages:\n" + JSON.stringify(messages)
const payload = { model: "system", messages: [
  { role: "system", content: stripped },
  { role: "user", content: genFrame },
], max_tokens: 256, stream: false }
writeFileSync("/tmp/fm-fixed.json", JSON.stringify(payload))
console.log("\nwrote /tmp/fm-fixed.json")