// 节点 N5/N6/N7/N11 离线插点测试
// 直接复用官方源码的真实实现，验证帧构造、systemPrompt、重建逻辑。
import { readFileSync } from 'node:fs'

const LOG = (tag, obj) => console.log(`\n### ${tag}\n` + (typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)))

// ---- 从官方 all-prompts provider 源码逐字提取的实现 ----
function systemPrompt(config, hasCurrentTitle) {
  return [
    "Create a concise title for an AI coding-assistant session from the supplied human messages.",
    "Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
    "Use the language of the messages.",
    `Aim for about ${config.targetWords} words in non-CJK languages or ${config.targetCjkCharacters} CJK characters.`,
    "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.",
    ...hasCurrentTitle ? [
      "An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.",
      "Follow-up questions, additional details within the same topic, acknowledgements such as \"thanks\", and requests to continue do not by themselves justify a title change.",
      "Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.",
      "Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate."
    ] : []
  ].join("\n")
}
function frameMessages(messages, currentTitle) {
  if (currentTitle !== undefined) return `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle, messages })}`
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`
}

// ---- 从插件 index.js 逐字提取的实现 ----
const TITLE_FRAME = /^(?:Generate|Update) the session title from this JSON (?:array of human messages|object)/
const GENERATE_FRAME_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
function frameText(message) {
  if (!message) return undefined
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
    if (texts.length > 0) return texts.join('\n')
  }
  return undefined
}
function parseFrame(text) {
  const newline = text.indexOf('\n')
  if (newline < 0) return undefined
  const prefix = text.slice(0, newline + 1)
  let json
  try { json = JSON.parse(text.slice(newline + 1)) } catch { return undefined }
  if (Array.isArray(json)) return { prefix, currentTitle: undefined, conversation: json }
  if (json && typeof json === 'object' && Array.isArray(json.messages)) return { prefix, currentTitle: json.currentTitle, conversation: json.messages }
  return undefined
}
function buildFrame(prefix, currentTitle, conversation) {
  const body = currentTitle !== undefined ? JSON.stringify({ currentTitle, messages: conversation }) : JSON.stringify(conversation)
  return prefix + body
}
function rebuildTitleRequest(options, reframed) {
  const messages = options.messages.map((m, i) => i === reframed.index ? rebuildMessage(m, reframed.frame) : m)
  return { ...options, messages }
}
function rebuildMessage(message, text) {
  if (Array.isArray(message.content)) return { ...message, content: [{ type: 'text', text }] }
  return { ...message, content: text }
}

// ---- 测试数据：模拟 runProvider 传入的真实结构 ----
const config = { targetWords: 15, targetCjkCharacters: 40 }
const messages = [
  { seq: 10, role: 'user', content: [{ type: 'text', text: '帮我把这个 DSH 插件的标题重生成修好' }] },
  { seq: 12, role: 'user', content: [{ type: 'text', text: '还是只有一个单词' }] },
]
const currentTitleAnchor = '项目' // 模拟 foldSessionTitle 得到的 provider 标题

LOG('N6 systemPrompt(有锚点)', systemPrompt(config, true))
LOG('N6 systemPrompt(无锚点)', systemPrompt(config, false))

const anchoredFrame = frameMessages(messages, currentTitleAnchor)
const freshFrame = frameMessages(messages, undefined)
LOG('N7 frameMessages(有锚点) 前120字符', anchoredFrame.slice(0, 120))
LOG('N7 frameMessages(无锚点) 前120字符', freshFrame.slice(0, 120))

// N11：模拟 executeSessionTitleLlm 构造的 options（deepFreeze 前）
const options = {
  provider: 'appleOnDevice', model: 'system', maxTokens: 256,
  messages: [{ role: 'user', content: [{ type: 'text', text: anchoredFrame }] }],
  system: systemPrompt(config, true), sessionId: 'sess-x', purpose: 'session-title',
}
// N10/N11：analyze 出 reframed（丢锚点降级）→ rebuild
const parsed = parseFrame(anchoredFrame)
LOG('N10 parseFrame(anchoredFrame)', { prefix: parsed.prefix, currentTitle: parsed.currentTitle, convLen: parsed.conversation.length })
const reframed = { index: 0, frame: buildFrame(GENERATE_FRAME_PREFIX, undefined, parsed.conversation), conversation: parsed.conversation }
const rebuilt = rebuildTitleRequest(options, reframed)
LOG('N11 rebuild 后的 user 帧前120字符', rebuilt.messages[0].content[0].text.slice(0, 120))
LOG('N11 rebuild 后是否含 currentTitle 字段', rebuilt.messages[0].content[0].text.includes('currentTitle'))
LOG('N11 rebuild 后 system 是否仍是有锚点版本(关键!)', rebuilt.system.includes('return it exactly unchanged'))

// 验证 TITLE_FRAME 正则能识别两种帧
LOG('TITLE_FRAME.test(Update帧)', TITLE_FRAME.test(anchoredFrame))
LOG('TITLE_FRAME.test(Generate帧)', TITLE_FRAME.test(freshFrame))