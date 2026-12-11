# Session Title Regen

Adds a **Regenerate session title** item to the right-click menu of every session row in the sidebar.

## Usage

- Right-click a session in the sidebar and choose **Regenerate session title**, or type `/session-title-regen` in the command palette.
- The title is regenerated from the session's messages. A manually-set (pinned) title is unpinned; automatic titling resumes afterwards, so the title keeps following the conversation.
- To keep a title unchanged, rename it manually — a manual rename pins the title until the next regeneration.

## Limitations

- Requires a session-title provider bundle (e.g. conversation-following titles) to be installed; without one, the built-in fallback derives the title from the session's messages.
- LLM-based title providers enforce an input-size limit (`maxInputBytes`, 4096 bytes by bundle default): when the session's collected prompts exceed it, regeneration fails — the error is logged to the console and the title stays unchanged. Raise it via an `- id: optional-session-title-all-prompts` override in the profile's `cordis.patch.yml`; note the override replaces the whole config row (no deep merge), so restate every field.
- Subagent-owned sessions are not supported.
- Sessions without any messages are left unchanged.
