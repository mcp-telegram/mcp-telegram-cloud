# Changelog

Notable changes to the hosted service at `mcp.mcp-telegram.com`, written for
the people who use it. The full commit history is on GitHub; this file only
records what you can notice or need to act on.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions are the ones tagged on this repository.

## [2.78.0] - 2026-12-30

### Added

- `telegram-send-file` can send a JPEG, PNG or WebP image as an ordinary photo, shown
  in the chat: pass `asPhoto`. `telegram-send-album` does so with `asPhotos`. Without
  them files arrive as they are, as before. An image refused as a photo
  (`NOT_A_PHOTO`) is not sent, and its upload can still be used to send it as a file.
  So can an upload that was not sent because the name of the chat was not clear.
- Poll options have IDs: `telegram-get-poll-results` shows them,
  `telegram-vote-poll` takes them in `optionIds`, next to `optionIndexes`, and
  `telegram-get-poll-voters` in `optionId`. A vote by ID cannot land on another answer
  if the options have changed.

### Changed

- Messages are sent, and chats are changed, only by the full name of a chat, its
  @username or its ID. A part of a name used to be enough if one chat matched, and a
  message could go to somebody else. Now the answer lists the similar chats and asks
  which one is meant. The same goes for translating and transcribing messages, reading
  unread mentions and reactions, viewing stories and asking inline bots, as these spend
  a quota or leave a trace. Other reading and searching still accept a part of a name.
- If you have read a chat by a part of its name, and another chat or person goes by the
  same words by now, nothing is sent there: the answer lists both and asks.
- `telegram-get-poll-voters` names the answers people chose, next to their IDs.
- Texts of poll options are shown in quotes, after the marks ✓ and ★, so that a text
  cannot pass for a mark.

### Fixed

- Poll results that Telegram hides until you vote are no longer said to be hidden
  until the poll closes.
- `telegram-get-poll-voters` says that a poll is anonymous. It used to answer as if
  the message did not exist.
- Polls with 11 and 12 options can be voted in and read in full.
- `telegram-get-message-link` says that the direct messages of a channel and
  communities have no links, and names the reason when you have lost access.

## [2.77.6] - 2026-12-30

### Changed

- The privacy policy says that the numeric Telegram user ID of every added account
  is stored, also when the account has a username. This is so since 2.77.2.
- The privacy policy, the FAQ and the guide to several accounts say what happens to
  your added accounts and AI clients when you disconnect.

## [2.77.5] - 2026-12-30

### Fixed

- Ending the session of your primary account in Telegram → Settings → Devices now
  disconnects the added accounts too, even while one of them is in use. Before, an AI
  client that was working with an added account kept its access to that account. While
  an added account is in use, the server asks Telegram about the primary one about
  every ten minutes, so it can take that long, or longer if Telegram does not answer.
- When you disconnect, the server also tries to sign the added accounts out of their
  Chatroost sessions in Telegram. Before, these sessions, and sometimes that of the primary
  account, stayed in the list of devices, although the server had already deleted them.

## [2.77.4] - 2026-12-30

### Fixed

- When Telegram signs out one of your added accounts, for example because you ended
  the session in Telegram, the answer now names that account and tells how to add it
  again. Before, it said "Session not found" and advised reconnecting the whole
  connector, which did not help. Your other accounts keep working, and nothing is
  sent from them instead.
- `telegram-accounts-list` marks such an account, and `telegram-accounts-switch` says
  that it has to be added again.
- If the first connection to Telegram fails, the answer gives the reason that is known.

## [2.77.3] - 2026-12-30

### Changed

- The service needs less memory for each connected client, and choosing the
  account that is already active no longer waits for the database. Tools and their
  answers are the same.

## [2.77.2] - 2026-12-30

### Fixed

- Your accounts are told apart by their Telegram ID, not by username. A username
  can pass to another person: when you added the new holder's account, it took over
  the entry of the previous one, and messages could still go out from the old
  account. Now these are two separate accounts.
- An account that has changed its username keeps its entry and label when you add
  it again.
- If several of your accounts match the name given to `telegram-accounts-switch` or
  `telegram-accounts-remove`, the answer asks for the account number instead of
  picking one.
- The sign-in page no longer hangs when a login is refused.

### Changed

- When an account signs in again, the new session is used at once, and the
  Chatroost session it replaces is ended in Telegram, so old devices do not pile up.
- If Telegram does not say in time whose a stored account is, nothing changes, and
  the page for adding an account asks you to try again in a minute.

## [2.77.1] - 2026-12-29

### Fixed

- Names and texts written by other people can no longer look like separate
  entries of a list. A stranger's message with a line break could add a contact
  request that did not exist, and a chat name could add a chat. This covers all
  lists, including chats, members, contact requests, polls, bot buttons and
  translations.

### Changed

- Texts of several lines, such as drafts, descriptions and translations, come
  with their later lines indented. The indent is not part of the text.

## [2.77.0] - 2026-12-28

### Added

- `telegram-list-chats` can list only the chats that had messages in a period:
  pass `minDate`, `maxDate` or both. Each chat comes with the time of its last
  message in the period and what it was: incoming, outgoing, a channel post or a
  service event. Archived chats are included, message texts are not shown. If one
  call cannot look through all the chats, the answer says so and how to get the
  rest.

### Fixed

- Links and code blocks work with `parseMode: "md"`. `[text](https://example.org)`
  was sent as it is written, with brackets and the address, and a code block with
  a language came out broken. This applies to messages, scheduled messages,
  captions of voice messages, albums and stories, and the text of business chat links.
- Formatting markers without a pair stay in the text, and so does a link whose
  address is not clear. If it is not clear where code begins or ends, the whole
  message is sent as plain text.
- A line break in a chat name no longer makes the name look like another chat in
  `telegram-list-chats`.
- A chat is found by its name as the lists show it, also when the name has
  unusual spaces in it.
## [2.76.5] - 2026-12-28

### Added

- When Telegram asks for your cloud password during sign-in, you can press "Show"
  to see what you have typed, and the page shows the hint you once set for it.

### Changed

- A wrong cloud password stays in the field, so you can check it. It used to be
  cleared.

### Fixed

- On the English sign-in page the message about a wrong cloud password disappeared
  at once.
- If the connection drops while you enter the password, the page clears it and shows
  a new QR code when it is back.

## [2.76.4] - 2026-12-28

### Fixed

- `telegram-view-media` shows a picture that was sent as a file without a type. It
  answered "No picture to show", while `telegram-download-media` showed it.

### Changed

- Your assistant may ask you to confirm before it adds a Telegram account or rates
  a transcription. The added account becomes the active one at once, and a rating
  cannot be taken back.
- `telegram-resolve-business-chat-link` is no longer marked as read-only: Telegram
  may count it as a view of the link, and the owner of the link sees that number.

## [2.76.3] - 2026-12-27

### Fixed

- A message sent by `@username` could go to the chat that had this name before.
  When you send or change something, the server now asks Telegram again if it last
  saw whose name it is an hour ago or more, or if it has seen the name on two
  chats. If the recipient must never change, use the numeric chat ID.
- If Telegram gives conflicting answers while it is being asked about a name,
  nothing is sent and the answer says so. Try again in a minute.
- A name written without `@` that turned out to be a username is no longer taken
  for the title of another chat when it is used again in the same spelling, while
  the connection to Telegram lasts.

## [2.76.2] - 2026-12-26

### Fixed

- Tool calls no longer read today's call count from the database. On a slow disk
  that read could hold up everyone's requests for several seconds. The daily
  limit itself is unchanged.

## [2.76.1] - 2026-12-24

### Fixed

- `telegram-view-media` shows a preview of about 320 pixels. It was Telegram's
  blurred placeholder of 40 pixels, on which nothing could be made out.

## [2.76.0] - 2026-12-24

### Added

- `telegram-view-media` shows a photo, a sticker or the preview frame of a video.
  It only reads, so apps may skip the confirmation they ask for before
  `telegram-download-media`, which stays as it is and is still the way to get a
  file. In ChatGPT the new tool appears after OpenAI's daily check.

## [2.75.0] - 2026-12-24

### Changed

- Reading messages by `@username` no longer asks Telegram again after a pause in
  the conversation: names are kept in memory for 24 hours. Telegram limits these
  lookups per day.
- While Telegram refuses lookups, chats from your own list are still found, and
  other names get an answer with the time left.
- Sending does not use the remembered names.
- The [privacy policy](https://mcp-telegram.com/privacy) says that these names are
  kept, and for how long.

## [2.74.5] - 2026-12-24

### Fixed

- `telegram-create-poll` creates quizzes again. Telegram rejected every quiz with
  `QUIZ_CORRECT_ANSWER_INVALID`, whichever option was marked as correct.

## [2.74.3] - 2026-12-24

### Changed

- Tool descriptions say what the tools do. `telegram-search-global` searches all
  chats of your account, not only public ones. `telegram-accounts-add` makes the
  new account active once its login is complete. `telegram-delete-message`
  deletes for everyone. `telegram-toggle-story-pinned` has no limit of three
  stories; Telegram's limit is on stories pinned to the top of the profile.

## [2.74.0] - 2026-12-23

### Added

- An app can sign in without registering: its `client_id` may be the address of
  a metadata document on its own website. The sign-in page then names the domain
  the document is on.
- The sign-in page says so when the access code goes to a program on your own
  device, such as Claude Code or Cursor.
- Sign-in responses carry the `iss` parameter (RFC 9207).

### Changed

- A reused refresh token ends only the sign-in it belongs to. Access tokens issued
  before this version for the same account and app may still be revoked with it.

## [2.73.0] - 2026-12-23

### Changed

- Apps that sign in through `http://localhost/...` may use any port, as was
  already the case for `127.0.0.1` and `[::1]`. The path and query must still
  match what the app registered.

## [2.72.0] - 2026-12-23

### Added

- Service messages are no longer empty when you read a chat. They are marked
  `[service]` before the sender and say what happened: someone joined, a message
  was pinned, the chat was renamed, a call was missed.
- Voice messages, video messages and GIFs are labelled as such. A dice, a
  contact, a venue, a location or a checklist shows its content; the phone
  number of a contact is not shown.
- `telegram-get-updates`, `telegram-get-channel-updates` and quick replies show
  attachments and events.

### Changed

- The second and further lines of a message are indented, so its text cannot
  pass for another message in the list.

### Fixed

- `telegram-get-contact-requests` no longer lists your own Saved Messages.
- `telegram-get-megagroup-stats` and `telegram-set-profile-color` explain why
  Telegram refused.

## [2.71.0] - 2026-12-23

### Added

- `telegram-get-replies` takes an optional `offsetId`, so you can read older
  replies of a long thread.

### Changed

- `telegram-get-replies`, `telegram-read-topic-messages` and
  `telegram-search-global` return as many messages as you ask for, up to 500 per
  call. Until now Telegram's limit of 100 per request applied. If there may be
  more, the answer says how to get the older ones.
- Service events, such as joins or pins, no longer take the place of messages in
  these lists.

## [2.70.8] - 2026-12-22

### Fixed

- Messages that hold only a poll, giveaway, location, contact or another
  attachment without a file no longer look empty when you read or search
  messages. A poll shows its question and options, the others say what they are.

## [2.70.7] - 2026-12-22

### Changed

- `telegram-read-messages` and `telegram-search-messages` return at most 500
  messages per call. A larger `limit` still works: you get the newest 500 and, if
  there may be more, a note on how to ask for the older ones.
- `telegram-read-topic-messages` says when a `limit` above 100 was cut: Telegram
  gives at most 100 messages of a topic per request, and until now the rest was
  dropped without a word.

## [2.70.6] - 2026-12-22

### Fixed

- A tool call stays with the Telegram account that was active when it arrived.
  If you switch accounts before the call starts, it is refused with a message
  instead of running on the other account.
- The audit page records a destructive call that failed because Telegram was not
  connected.
- Removing an account no longer resets a newer account choice to the primary one.

## [2.70.5] - 2026-12-22

### Fixed

- A username, numeric ID, phone number, Telegram link or `me` is resolved as
  an address only. Display names are matched only for plain names, among your
  dialogs, and only when Telegram says there is no such username.
- Two chats with the same name, or an empty chat, give an error instead of a
  guess.
- `telegram-delete-message` deletes only messages that are in the given chat
  and says which IDs were not found there.

## [2.70.4] - 2026-12-22

### Fixed

- `telegram-get-chat-info` waits at most 5 seconds when Telegram limits
  requests for chat details, not up to a minute. If the wait is longer, it
  answers with the name, ID, type and username and says that the description
  was not loaded and when to ask again.
- The member count is the current one when Telegram returns it; otherwise the
  answer says it may be outdated.

## [2.70.3] - 2026-12-22

### Fixed

- `telegram-search-chats` no longer waits about 30 seconds when Telegram
  limits requests for chat descriptions. The search answers at once; some
  results may come without a description.
- `telegram-get-message-link` says why there is no link (a private chat, a
  basic group or an unknown message) instead of returning an error.

## [2.70.2] - 2026-12-22

### Fixed

- `telegram-get-replies`, `telegram-get-discussion-message`,
  `telegram-transcribe-audio` and `telegram-get-transcription` say that there
  are no replies, no discussion thread or no voice in the message instead of
  returning an error.

## [2.70.0] - 2026-12-21

### Changed

- **Channel and group IDs are printed in the marked form**: `-100...` for
  channels and supergroups, `-...` for basic groups. User IDs stay bare
  numbers. A bare number in a request means a user if one is known, otherwise
  a channel or group with that number. Bare IDs from earlier answers are still
  accepted but can be ambiguous; before sending, take the ID from a new
  answer.

### Fixed

- Chats are now found by numeric ID beyond the first 100 dialogs (up to
  1,000); before, such calls often failed with "Cannot find chat".

## [2.69.3] - 2026-12-21

### Fixed

- `telegram-press-button` no longer presses the button again when the bot
  does not answer in time; it says the press was sent without an answer.
- `telegram-join-chat`, `telegram-get-my-role` and `telegram-list-topics`
  report a pending join request, an existing membership, "not a member" and
  a chat without topics as results instead of errors.

## [2.69.0] - 2026-12-21

### Changed

- The Telegram client library is now
  [teleproto](https://github.com/sanyok12345/teleproto), a maintained fork of
  the archived GramJS. Existing connections keep working without a new
  sign-in.

## [2.68.27] - [2.68.28] - 2026-12-21

### Changed

- **The Privacy Policy now lists every log we keep.** Two new items in
  "What we collect" and "Data retention", in all site languages:
  - *Server request logs*: time, method, path without parameters, response
    code, duration and user agent. Instead of your IP address they keep only
    its network part (for example 203.0.113.0/24) and an identifier derived
    with a secret key that changes every day. The proxy's raw file on the
    server, which still has full addresses, is cleared every day.
  - *Service technical logs*: which tool was called, by which AI client,
    with what result and how long it took, plus errors, under a
    pseudonymous user identifier. An error message may contain a numeric
    chat ID; message text, phone numbers and IP addresses are not included.
  - Both are deleted after 15 days.

## [2.68.26] - 2026-12-21

### Fixed

- Website pages no longer log a React hydration error (#418) for visitors
  whose browser language is not English: the language menu is now sorted
  the same way on the server and in the browser.

## [2.68.21] - [2.68.22] - 2026-12-16 / 2026-12-17

### Added

- **Install from the ChatGPT app directory.** Chatroost is published there
  as "Chatroost: Unofficial Telegram"; the ChatGPT guide starts from the
  directory listing in all 20 site languages.

### Changed

- The ChatGPT guide explains the sign-in step, how to check the connection
  and how to disconnect more clearly.

## [2.68.19] - [2.68.20] - 2026-12-16

### Added

- Guides for searching Telegram from ChatGPT and Claude, a comparison of
  Telegram MCP servers, and transcribing voice messages (English and
  Russian).

### Changed

- The Chatroost skills in ChatGPT answer in the language you use with the
  assistant, or in your ChatGPT interface language when asked.

## [2.68.16] - [2.68.18] - 2026-12-14

### Fixed

- **"Unknown client" after a reconnect.** An AI client that was ever
  authorized keeps its registration for a year after its last token, and a
  lost registration is restored when the client connects again. If the page
  still appears, it explains in your language how to reconnect.

### Changed

- **Large listings run one at a time per user.** A `read-messages`,
  `search-messages`, `list-chats` or similar call with a `limit` above 200
  waits for your previous large listing to finish. If it would wait more
  than 2 minutes, it is refused before reaching Telegram, with a message
  saying so.

## [2.68.11] - 2026-12-12

### Added

- **Video walkthrough for the ChatGPT desktop app.** The ChatGPT guide shows
  a 5-minute video (Windows, Free plan) above the desktop app steps, in every
  site language. Subtitles switch on in the page language when the video has
  them (Spanish, Portuguese, German, French, Hindi, Indonesian, Russian,
  Japanese).
- The page shows a preview image from our own site and loads nothing from
  YouTube until you press play; the player then loads from
  youtube-nocookie.com. The Privacy Policy describes this under "Embedded
  videos".

## [2.68.6] - 2026-12-10

### Changed

- **The website now matches what the service does.** The Terms no longer
  call the service read-only, describe sending and other actions, and list
  the daily limits (5,000 tool calls, 20 irreversible actions). The FAQ and
  the Privacy Policy say that a connection stays active until you end it in
  Telegram → Settings → Devices, with no inactivity timeout, and that
  editing a sent message needs your client's confirmation, not the opt-in.
- The Terms are translated into all site languages; the English text applies.
- Guides link to the real account pages (`/my/uploads`, `/my/settings`,
  `/my/audit`) instead of addresses that answered 404, state the actual
  upload limits (50 MB in the browser, up to 2000 MB from a URL or an upload
  link) and albums of 2-10 files.
- The ChatGPT guide covers the ChatGPT desktop app, which also works on the
  Free plan; the Claude guide follows the current Customize → Connectors menu.
- FAQ and troubleshooting answers are part of the page HTML, so search
  engines and text readers see them.

## [2.68.5] - 2026-12-10

- Your linked device in Telegram → Settings → Devices is called
  "Chatroost <version>", and older sessions pick up the name on their next
  connection. `telegram-create-group` reports users who could not be invited.

## [2.68.3] - 2026-12-10

- On restart the server waits up to a minute for running tool calls to finish
  before it stops, instead of being killed mid-call; idle streams are closed
  once tools settle.

## [2.68.0] - [2.68.1] - 2026-11-26

- `telegram-add-contact` works with a username or user ID, no phone number
  needed, and refuses contacts you already have.

## [2.67.0] - [2.67.2] - 2026-11-17 / 2026-11-18

- Media downloads and uploads stream through the server without being
  stored. Agents can get one-time download links and one-time upload links
  (`telegram-create-upload-link`) for files up to 2000 MB.
- Busy sessions queue requests instead of failing, and errors carry codes.

## [2.66.0] - 2026-11-17

- Show folder contents, add or remove chats in a folder, rename and delete
  contacts.

## [2.64.0] - [2.65.0] - 2026-10-26 / 2026-11-06

- Tool labels match their real effect: sends and overwrites are marked as
  changing something, so AI clients ask you before they run. Precise
  location, phone numbers and birth dates are only returned when you turn
  them on.
- Security fixes (2.64.5-2.64.7): sessions are bound to Telegram ids,
  stricter token and sign-in handling, rate limits on unissued tokens.

## [2.63.0] - 2026-10-09

- Hard-to-undo edits (editing a message, a group, a folder or your profile)
  ask your AI client to confirm and no longer need the irreversible-actions
  opt-in.

## [2.62.0] - 2026-09-30

- New page "How we access Telegram" in 20 languages.

## [2.60.0] — 2026-09-21

### Added

- **Agents can finally send a local file.** `POST /my/upload` now accepts the
  same OAuth Bearer token your MCP client already uses for `/mcp`, so a client
  can turn a file on its own disk into an `uploadId` and pass it to
  `telegram-send-file`, `telegram-send-album`, `telegram-send-voice`,
  `telegram-send-video-note`, `telegram-send-story` or
  `telegram-set-profile-photo`. Until now the upload endpoint was reachable
  only from a browser session, so those tools were listed but unusable unless
  you published the file to a public URL first or copied an ID out of the
  dashboard by hand. See "Sending a local file" in the README.

  The browser path is unchanged and stays CSRF-protected (same-origin
  `Origin`/`Referer` required). The token path deliberately skips that check:
  a browser never attaches a Bearer token by itself, and the `Authorization`
  header forces a CORS preflight that this endpoint does not answer.

- New `UPLOAD_RATE_LIMIT` / `UPLOAD_RATE_WINDOW_MS` settings (default 20
  uploads per minute, per token or IP). The byte quota only bounds uploads
  that are still pending, so an endpoint callable by scripts needs a rate cap
  as well. Self-hosters who bulk-upload can raise it.

## [2.56.0] — 2026-09-08

### Security

- The authorization page built an inline script out of the OAuth request
  parameters (`state`, `client_id`, `redirect_uri`) using `JSON.stringify`,
  which does not escape `</script>`. A crafted link could therefore close the
  script element and run arbitrary markup on that page. Values are now escaped
  so they cannot terminate the element. The page shipped in production renders
  through a different code path, so exploitation required the fallback page to
  be in use — but the hole was real and is now closed, with a regression test.

### Fixed

- The consent screen said the client "wants **read-only** access to your
  Telegram" while the connector exposes tools that send, edit and manage
  chats. It now describes what is actually granted, and says that irreversible
  actions stay off until you enable them. If you connected before this change,
  you agreed to a description that understated the access — please re-read it
  and disconnect if it is not what you want.

## [2.55.2] — 2026-09-08

### Security

- Review-access tokens are stored as SHA-256 hashes instead of plaintext, so a
  leaked database or backup cannot be replayed. Existing links keep working.
- The `/review` endpoint is rate-limited (`REVIEW_RATE_LIMIT`, default 10 per
  15 minutes per IP) and no longer logs client IP addresses.

## [2.55.0] — 2026-09-08

### Changed

- **Your AI client will ask for confirmation more often.** Every tool carries
  MCP hints that tell ChatGPT and Claude how risky an action is, and ours were
  wrong: all 174 tools claimed their effects never left your account, including
  the ones that deliver messages to other people. 74 tools are now marked as
  affecting the outside world. Nothing about the tools changed — only the
  honesty of what we tell your client about them.
- **More actions now require your opt-in.** The irreversible-action gate
  (off by default, per-account, at `/my/settings`) previously covered 11 tools.
  It now covers 24, including banning and kicking users, removing admins,
  leaving a group, closing a poll, filing reports, deleting a profile photo and
  enabling auto-delete. If one of these stops working with a refusal, that is
  the gate — switch it on if you want it. Measured before shipping: none of the
  newly gated tools had been called in the previous 90 days.

### Removed

- `telegram-send-paid-reaction` is disabled on the hosted service. It spends
  Telegram Stars, i.e. money, on a model's initiative. It had no calls in 90
  days. Self-hosters can re-enable it with `MCP_TELEGRAM_ENABLE_STARS=1`.

## [2.54.12] — 2026-09-08

### Added

- Review-access links: a revocable, time-limited URL that grants a prepared
  demo account to a browser without the Telegram QR code. Built so plugin
  directory reviewers can test the connector at all — they have no phone signed
  into the account. Issued by the operator only; see `docs/configuration.md`.

## [2.54.11] — 2026-09-08

### Fixed

- The privacy policy was wrong in three places, and is rewritten in all 20
  languages:
  - it claimed we do not collect "phone numbers, contact lists, or profile
    data", while `telegram-get-contacts` returns exactly that to your AI
    client. Access and storage are now described separately, with a new
    section listing everything the connector can reach.
  - it said OAuth tokens are "stored in memory, not persisted". They are stored
    in our database and deleted when you disconnect.
  - it did not mention the audit record kept for irreversible actions, which
    includes a short summary of the arguments (up to 200 characters, which can
    contain a chat identifier and the beginning of a message). Retention for
    usage logs and that audit is 90 days, now stated.

## Earlier

Releases before 2026-09-08 are documented only in the commit history.
