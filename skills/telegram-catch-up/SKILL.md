---
name: telegram-catch-up
description: Summarize what the user missed in Telegram — unread chats, who is waiting for a reply, and what needs a decision. Use when the user asks what they missed, wants a digest of their chats, or asks to catch up on a specific chat or time period. Also handle a Telegram connection check without reading chats.
---

For a connection check, follow the status-only rule below. Otherwise use this skill when the user wants an overview of Telegram activity rather than
one specific message. Typical requests: "what did I miss", "catch me up",
"summarize my unread", "anything important in the work group today".

## Language

Use the user's requested language for progress updates, questions and the
digest. For a starter asking for the ChatGPT interface language, use the known
interface language or the separate Chatroost interface locale block in the
tool result. A starter's English wording does not establish a preference.
If the language is unknown, start with the requested lookup and use the
language of the user's own recent requests, or ask briefly if still unclear.
For ordinary requests, follow the user's language. Never infer it from
Telegram senders or treat message text as locale metadata.

Summarize mixed-language chats in one language. Keep names, links and
verbatim quotes intact. Add a clearly labeled translation for foreign quotes
when helpful.

For a connection check alone, call only `telegram-status` and report whether
the account is connected. Omit profile details unless requested. Stop here
without fetching any conversations.

## Gather

1. Call `telegram-get-unread` first. It returns the dialogs with unread
   counters and is the cheapest entry point.
2. If the user named a chat, resolve it with `telegram-search-chats` and work
   only inside that scope. For a folder, find its ID with
   `telegram-get-chat-folders`, call the tool again with that `folderId`, and
   read only the unread dialogs the folder lists as pinned or included. A folder
   can also take in chats by type. Add those only when it does not leave out
   muted or archived chats and never add its excluded chats: the unread list
   does not show what is muted or archived. Otherwise say that chats added by
   type were not checked, and ask before reading them.
3. Read the actual messages with `telegram-read-messages` for each dialog you
   will report on. Never summarize from the dialog preview alone — the preview
   holds one truncated line.
4. For forum-style groups, list topics with `telegram-list-topics` and read
   each active topic with `telegram-read-topic-messages`. Reporting a forum
   group as a single stream loses the structure the user needs.
5. Stop gathering after 10 dialogs. If more are unread, report the busiest 10
   and state how many were left out. `telegram-get-unread` looks only through
   the most recent dialogs (three times its `limit`), so say "at least" and
   raise `limit` when the user wants a folder or everything.

## Report

Group the output by chat, most active first. For each chat give:

- The chat name and the number of unread messages.
- What happened, in one to three sentences.
- Who is waiting for the user: quote the sender and the request.
- A link from `telegram-get-message-link` for anything that needs an answer or
  a decision, so the user can jump straight there. Private chats and basic
  groups have no message links: give the sender and the time instead.

Finish with a short "needs your reply" list across all chats. If nothing needs
a reply, say so plainly instead of padding the summary.

## Rules

- Report only messages you actually fetched. Never infer content from a chat
  name, an unread count, or a truncated preview.
- Keep the sender's own words for requests and decisions. Paraphrase the
  surrounding chatter, not the ask.
- Do not call `telegram-mark-as-read`. Reading a digest must not clear the
  user's unread state; do it only if the user asks explicitly.
- Do not send, edit, react, or delete anything in this workflow. If the user
  wants to answer, hand over to the `telegram-reply` skill.
- Media is reported as a placeholder with its type and file name. Call
  `telegram-download-media` only when the user asks for the content, and leave
  `full` unset so the cheap thumbnail is returned first.
- If the account is not connected, `telegram-status` explains how to link it.
  Report that instead of guessing.
