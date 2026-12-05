# Slack Skill

First-class Slack integration for governed Agent and Team conversations,
messaging, channel operations, and signed interactive approval decisions.

The Skill owns request verification, event normalization, durable reply
delivery, acknowledgement lookup, paginated channel discovery, and interactive
callback verification. Hosts use the portable OpenSeal conversation and
callback-adapter contracts; no Slack-specific logic is required in the kernel
or product UI.

## Node Types

- **slack-send-message** — Send messages, with optional files and images, to channels, threads or DMs
- **slack-read-messages** — Read a page of channel history, or a specific thread
- **slack-read-file** — Show the model a PNG, JPEG or WebP image shared in a channel
- **slack-search-messages** — Search keywords in one page of channel or thread history
- **slack-channel-list** — Search and page through authorized channels
- **slack-add-reaction** — Add a reaction to a message
- **slack-remove-reaction** — Remove a reaction from a message
- **slack-update-message** — Update a message by timestamp
- **slack-delete-message** — Delete a message by timestamp
- **slack-create-channel** — Create channels (including private channels)
- **slack-rename-channel** — Rename a channel
- **slack-archive-channel** — Archive a channel
- **slack-set-channel-topic** — Set a channel topic
- **slack-set-channel-purpose** — Set a channel purpose
- **slack-send-ephemeral-message** — Send an ephemeral message to one user
- **slack-list-users** — List users in the workspace
- **slack.callback.ingress** — Verify signed Slack interactions and emit a
  canonical `approval.decided` callback event
- **slack.callback.socket_mode** — Maintain a pooled Slack Socket Mode
  connection for one exact app-token binding and route interactions to the
  owning Agent callback through the same signed normalizer

## Setup

1. Create a Slack app with the scopes required by the selected actions and
   install it to the workspace.
2. Store the bot token and signing secret as fields of the same Slack Vault
   credential. They are bound opaquely as `slack_bot_token` and
   `slack_signing_secret`; neither is an action input.
3. Enable Socket Mode on the Slack app and add its `slack_app_token` to the
   same Vault credential. Slack delivers events and interactions only over
   Socket Mode; there are no public Events or Interactivity URLs.
4. Select an authorized channel by name during Agent or Team authoring. The
   Skill persists the exact channel ID and continues pagination using Slack's
   opaque cursor.
5. For interactive approvals, create an OpenSeal callback registration for the
   `interactions` callback adapter, map eligible Slack user IDs to approval
   principals, and subscribe `approval.decided` to the `approvals` consumer.
   Registrations begin paused and activate only after the exact Skill binding
   and credentials have been reviewed.

The host pools one isolated Socket Mode connector for registrations sharing that
exact app credential. The connector signs each forwarded envelope with the
binding's signing secret, so events and approvals pass through the same
`slack.conversation.ingress` and `slack.callback.ingress` verifiers.

## Thread context and search

The conversations adapter advertises `context_history` so the host can retrieve
the originating thread's root and earlier messages before the agent answers.
That retrieval stays inside the exact incoming channel and thread. Existing
connection credentials are reused; message text cannot select another account.

Each incoming message also carries its Slack user ID and display name, workspace
ID, channel ID and name, channel type, thread ID, message timestamp, and provider.
Name lookups use `users.info` (`users:read`) and `conversations.info` with the
applicable conversation read scope. They run after acknowledgement; missing
permissions retain stable IDs without guessing names. Names describe the source
and never grant permissions or identify the sender as the agent's owner.

The read action accepts `threadTs` to retrieve a root message and its replies.
Both read and search actions accept `cursor`, `oldest`, and `latest`, and return
`hasMore`, `nextCursor`, and `nextLatest` for bounded pagination. Search matches
every whitespace-separated keyword without interpreting Slack search modifiers.
The channel must be an exact Slack channel or DM ID, and the agent uses the
originating conversation by default. Searching another channel requires an
explicit authorized request.

Search returns `coverage`, `scannedCount`, `includesThreadReplies`, and
`providerHistoryLimited`. A single page without matches is not proof of absence.
Channel history does not include replies inside other threads; supply that
thread's `threadTs` to search its replies. Slack retention and plan restrictions
still apply. The bot needs the applicable `channels:history`, `groups:history`,
`im:history`, or `mpim:history` scope and access to the conversation. If Slack
rejects a read, the action returns the provider error instead of an empty result.

This action uses the bot-compatible Conversations API rather than pretending
that `search.messages` accepts bot tokens. Slack's native Real-time Search API
is a separate integration: bot requests require `search:read.public` and a
short-lived `action_token` from the initiating event; native private-channel and
DM search requires user authorization. See the official
[Conversations history reference](https://docs.slack.dev/reference/methods/conversations.history/)
and [Real-time Search guide](https://docs.slack.dev/apis/web-api/real-time-search-api/).

## Reading shared images

`slack-read-messages` lists each message's files (`id`, `name`, `mediaType`,
`sizeBytes`, at most eight). `slack-read-file` takes the channel and one of
those file IDs and returns the image as a data URL in `image`, which the host
keeps as a chat file (tool-output/<call>/) and shows to the model like any other
chat image. The file must be shared in that
exact channel, so the host's channel authority also bounds which files can be
read. PNG, JPEG and WebP of any size are supplied; other files return
`not_an_image` and GIFs `unsupported_image`, both without downloading. It needs the `files:read` bot scope.

## Sending files

`slack-send-message` takes an optional `files` list of `{name, content}`. The
model passes each chat file as `{"$file": "<path>"}` in `content`; the host puts
the file's bytes there as a data URL just before the call. Up to 10 files of up
to 100 MB each are uploaded with `files.getUploadURLExternal` and shared in one
post by `files.completeUploadExternal`, with `message` as its text, in the
channel, thread (`threadTs`) or DM. A file Slack refuses or whose content cannot
be read is listed in `failedFiles` and the rest are still sent. The receipt
timestamp is read back from `files.info`. Sending files needs `files:write` and
`files:read`; sending them to a user ID also needs `im:write` to open the DM
(or pass the DM's `D…` conversation ID). Text-only sends are unchanged.

## Conversation attachments

The conversations adapter supports `attachments`. Signed message events retain
provider file IDs, names, MIME types and sizes; private URLs stay out of the inbox.
After acknowledgement, the worker downloads files with the bound bot token and
stores confidential artifacts owned by the originating conversation's agent.

Add **`files:read` and `files:write`** to the Slack app's bot scopes, reinstall the
app, and update the saved bot token if Slack issued a new one. The bot must have
access to the originating conversation. Existing message-event subscriptions
include files shared in messages; a separate `file_created` subscription is not
needed. Missing file permissions are reported explicitly without repeated setup
requests or pretending that the agent read the file.

The host supplies PNG/JPEG images to vision-capable models and extracts content
from text/CSV/JSON, XLSX, PDF with a text layer, and DOCX files. Scanned PDFs need
OCR; unsupported files are marked unreadable. Each message can have up to eight
files, of any size. Extracted text has a separate bounded context budget.

Canonical reply artifacts (any number per reply, of any size) arrive inline up
to 100 MB each and as a short-lived download link above that; the Skill reads
both only through `internal/filepayload`, which checks size and digest, and
streams them to Slack via `files.getUploadURLExternal`, a binary POST,
and `files.completeUploadExternal` into the exact originating channel/thread,
ten files per message: the first message carries the reply's text and later
ones follow in the same thread.
The upload IDs are checkpointed before sharing; acknowledgement recovery checks
those same IDs and the original thread before sending again. URLs, credentials
and file bytes are never stored in outbox progress. Provider uploads are private
and never use public-link sharing or the retired `files.upload` endpoint.

## Answer visuals

The conversations adapter advertises `visuals`, so the host sends an answer's
visual in the delivery request's `visuals` field (artifact id and version, the
surface without quiz answer keys, and its `fallbackText`) instead of leaving it
out. The answer posts as Block Kit: its text first, then the visual's title as a
header and each component as sections, fields, context, dividers and at most one
`table` block per message. Images show their captions because chat images have
no public URL. A streamed answer gains its visual when its message is finished
with `chat.update`.

Choices, quizzes, polls, respond buttons and forms can be answered in Slack.
Up to five options are buttons and more are a select; a quiz or poll that takes
several options, and a form, are a button that opens a modal (`views.open`,
with the bot token the conversation ingress now receives). Each element's
`action_id` starts with `openseal_card`; a button's value (or a select's
`block_id` plus the option value) names the endpoint, the visual's artifact id
and version and the component. Socket Mode routes a click or a submitted card
modal to that endpoint's conversation ingress, which emits a
`conversation.card.interacted` event; OpenSeal checks it against the stored
visual, records it for the person and refreshes the card with `chat.update`,
marking chosen options and counting answers. Approval, entity and edit
buttons, closed polls, flashcards, explorers and drafts stay static text, and
anything too long for Slack's value limits falls back to text.

Messages stay within Slack's limits: 50 blocks (a cut card ends with "…see the
full card in HelloSeal"), 3000 characters per section, 10 fields of 2000, 150 per
header and 100 table rows within 10,000 characters. The top-level `text` holds
the answer and the fallback text for notifications. An answer that also carries
files shares them with that text as the comment, since a file share cannot
carry the blocks.
