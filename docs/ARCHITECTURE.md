# Architecture

The design contract this package is written against. Source and test comments cite it as
`ARCHITECTURE §x.y`, so section numbering is stable: adding a section means appending, not renumbering.

The user-facing description lives in [README.md](../README.md).

## 1. Product

An OpenCode V2 provider plugin that runs the official Mistral Vibe runtime (`vibe-acp`) over ACP as a practical coding
and research agent. Vibe keeps its own agent loop and native capabilities: shell, file operations, search, agent
context and `AGENTS.md`, skills, MCP, sessions, compaction and caching. The plugin does only the integration OpenCode
cannot do itself and leaves optional Vibe configuration to the user through official Vibe mechanisms.

Out of the box: ordinary plugin install, provider registration, dynamic model and reasoning-effort discovery, official
Vibe authentication and allowance, direct assignment to OMO Slim agents, parallel independent sessions and worktrees,
streaming, available usage, cancellation, reliable Windows process cleanup.

Not in v0.2.0 (documented): enforced read-only roles (§4.5); OpenCode native-tool parity for what the bridge does not
carry — Vibe's own native equivalents, a name MCP cannot publish, and a tool the host starts passing after the Vibe
session opened (§4.3, §4.6); skills/MCP bridges or imports; configuration sync or management; title/compaction/generate
served by Vibe (§3.3); provider switching with shared native history (native fork/rewind at a Vibe prompt edge is
described in §3.4); crash recovery beyond `session/load`; OMO
host tools (e.g. `task_report`) inside Vibe; managed/organisation deployments; client fs/terminal capabilities.

## 2. Principles

1. Prefer official Vibe and OpenCode behaviour over reproducing it; a README instruction beats custom code when the
   practical result is equivalent.
2. The plugin writes no Vibe configuration and never answers a permission request with a Vibe grant.
3. OpenCode evaluates every approval request Vibe sends (§4). Nothing is presented as enforced that is not enforced;
   what bypasses OpenCode is documented at setup.
4. Fail closed only where the design requires it: credentials and billing (§5), containment (§3.5).
5. No second permission engine, no agent harness, no flags or dormant modes.

## 3. Architecture

### 3.1 Process and session
- One `vibe-acp` child per OpenCode session, spawned lazily, kept alive across turns, inside a Windows Job Object
  (kill-on-close) or a POSIX process group assigned before the first ACP byte.

  The runtime itself is resolved once per activation: the `binary` option, `VIBE_ACP_PATH`, the absolute entries of
  `PATH`, then the `uv` tool directory: uv's executable directory (`UV_TOOL_BIN_DIR` when set, else `XDG_BIN_HOME`,
  `$XDG_DATA_HOME/../bin`, `~/.local/bin`) and, when `UV_TOOL_DIR` is set, `UV_TOOL_DIR/mistral-vibe/bin`
  (`Scripts` on Windows) — the environment uv gives the tool, never the tool's root. Another application's private
  runtime directory is deliberately not searched — it is that application's to upgrade, and pinning this plugin to it
  would make this plugin's floor that application's release schedule; the `binary` option still points at it. The
  resolved path and the version it reports (`vibe-acp --version`) are logged once. A runtime below `MIN_VIBE_VERSION`
  (3.2.0, the release whose reasoning-level selector and host-tool descriptor this build is written against) is a
  *resolution failure* whose message names `uv tool upgrade mistral-vibe`, as finding none names `uv tool install
  mistral-vibe` — and neither throws. Activation still succeeds: the provider publishes exactly one
  placeholder model (`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`), discovery and the catalogue cache
  are skipped, and a request to that model streams that message as ordinary assistant text and finishes with `stop`, so
  the fix reads the same in the TUI and the GUI. A TUI entrypoint (§3.10) is meant to toast the same sentence at startup; in OpenCode 2.4.3 it does not. Neither
  message downloads anything. An unparsed version is logged and accepted: §2.4 fails closed for credentials and
  containment, not for a fact the runtime reports about itself.
- One spare `vibe-acp` is started ahead of the sessions it serves, unless the `prestart` option is `false`: at
  activation, once the runtime resolves and any catalogue refresh has finished, one child is started for the location's
  directory and driven through `initialize`. A session adopts it instead of spawning when the cwd matches, and a new
  spare is warmed immediately behind the adoption — before the adopted child's own session is opened — so it can
  overlap that turn's startup; a spare still initializing is awaited rather than duplicated, and one warmed for another
  directory, one that exited, and one whose handshake failed are all dropped, so the session spawns as it always did.
  Containment is unchanged and owes the spare nothing new: it is inside its job or process group before the first ACP
  byte, its `session/update`, `_session/retrying` and permission callbacks are routed through the entry that adopted it
  and dropped before that, and dispose ends it with every other tree of that instance. It costs one idle process per
  activation (README).
- One persistent ACP session per OpenCode session (`session/new`, `cwd` = the session directory).
  `clientCapabilities` advertises no fs or terminal, so Vibe keeps its native tools. When this activation can reach the
  hosting OpenCode form service it also advertises `elicitation.form` (§4.7); otherwise it advertises neither and
  `question` stays on the host-tool bridge.
- The child uses the user's ordinary Vibe home (`~/.vibe`, or the user's `VIBE_HOME`). No generated home, no tool
  policy, no trust-store handling. The environment is inherited minus `MISTRAL_API_KEY`; Vibe still selects the
  credential itself (it may load its own home `.env`), and §5 checks what it selected.
- Plugin storage keeps `opencodeSessionId → {vibeSessionId, seen, messages, foreign, inflight}`
  (`seen` = the count and hash of user messages already delivered; `messages` = how many user messages the Vibe
  session has accepted, one per prompt that became one — a command prompt leaves it where it was, §3.2; `foreign` =
  the assistant message ids another provider produced that the session's seed carried, §3.4).
  `inflight` is written **before** a prompt is sent, carrying the `messages` count it starts from, and is replaced by
  the new `seen` and `messages` as soon as Vibe's first notification that can only follow an accepted prompt arrives:
  Vibe journals the user message before it runs anything (it echoes it as a `user_message_chunk` only to its VS Code
  client), and its first update of the turn follows that journal entry, so a turn cut off
  mid-flight leaves a row that already says what was delivered. Only acceptance is recorded, never dispatch: an error
  Vibe raises before a turn starts is the evidence "nothing ran" — a request JSON-RPC rejects before dispatch
  (`-32600`, `-32601`, `-32602`), and the stale-turn refusal below — so its marker is removed and those messages are
  sent again. Every other outcome leaves the marker, because the outcome is unknown: an abort, a fence, a runtime that
  died, and any code Vibe can raise *inside* a turn — rate limit, configuration, conversation limit, context too long,
  refusal, compaction failure (`vibe/acp/exceptions.py:1-30`).
  A row that still carries `inflight` is never resumed on trust. The saved session is reopened with `session/load` and
  the marker is settled against that replay, which proves delivery only when the replay ends with exactly the payload
  the marker describes **and** holds one user message more than the marker started from — the count is what tells a
  repeated message apart from the request that never arrived. A command prompt's marker is proven by that count alone:
  the runtime answers a command from its own handler and journals no user message for it, so the replay holds exactly
  what the marker started from (§3.2). Then the counts catch up and the turn continues on that session with only the
  messages it adds. A replay that does not prove it keeps the safe refusal with an explanation,
  because a compacted or trimmed replay lacks what would show the arrival, absence is not proof of non-delivery, and a
  row written before the count was kept cannot be settled at all. Nothing is resent and no marker is cleared without
  that evidence, and a recovery that cannot be recorded refuses the request instead of running on a count storage never
  took. After a plugin restart the same Vibe session is reopened with `session/load`; replayed updates are suppressed
  except for this check; a busy lease (another live owner) or a missing saved session is reported clearly.
  The turn is refused before anything is sent when the marker itself cannot be written.
- Prompts for one session are serialised. Different sessions share the Vibe home through Vibe's per-session leases;
  two sessions in the same checkout are the user's responsibility (use worktrees).
- A session reopened on a turn Vibe still calls running is recovered. A child killed mid-turn leaves that turn active,
  and `session/load` reopens the session with it still reported as running, so every prompt is refused with
  "A turn is already running". Nothing of such a prompt was admitted: the runtime raises before the turn starts. The
  plugin cancels the abandoned turn — `session/cancel` is a notification, so exactly once — and resends the identical
  prompt while the refusal stays that one, because the teardown that cancel started finishes asynchronously and a
  prompt arriving before it does is refused the same way. That teardown keeps reporting the abandoned turn as this
  session's own updates — its chunks, its tool calls, its plan and its counters (`vibe/acp/agent.py:857-861,898-901`) —
  and an ACP update carries no turn id, so from the first refusal until a resend is issued each update about the turn
  is dropped instead of read: it is not acceptance, it fires no recorded steer, it moves no counters and it enters no
  stream. An update about the session — a pushed selector, a title — is still read, because it belongs to no turn.
  The dropping ends where a resend begins, because an attempt Vibe admits streams its own updates before it answers;
  the resends follow waits of 250 ms, 500 ms, 1 s, 2 s and 4 s, and a wait ends as soon as the turn is fenced: a turn
  nobody is waiting for is not resent. A refusal that outlasts them is reported unchanged and its request is taken back
  in full — the marker removed, the delivered counts and the notification ids put back to what they were before it —
  because that refusal is the proof no turn ran, whatever the abandoned turn's teardown made the row look like.

### 3.2 Turns
- While idle, the plugin applies `model`, then `thinking`, then `mode` with `set_config_option` and checks the returned
  effective values. The first negotiation of each ACP child writes `model` and `thinking` even when they already match:
  Vibe keeps both in the shared user configuration, so an unwritten value is another session's pick and can become this
  one's effective value before the turn runs. A write leaves the session owning the model, and the level only for the
  model it landed on; a model switch, `session/load` and an unsolicited `config_option_update` write the level again,
  while later turns that repeat the same values skip both. `mode` is the session's own and stays conditional. The
  reasoning level is written to the config option ACP categorises as `thought_level`, whatever id that option holds,
  and falls back to `thinking` when the snapshot carries no such option: Vibe keeps the historical id today, so the
  lookup is by category rather than by name. Vibe persists model and thinking as the user's defaults (documented, §6).
- The first prompt of a Vibe session carries the OpenCode system/role instructions for the task, followed by the user
  input, in a system block that opens with the plugin's own note (§4.6). Later prompts carry every user input admitted
  since the last delivered one, in order (normally one message).
  Vibe keeps the history, so the provider-side prefix cache is reused. The forwarded instructions omit the
  `Instructions from: <path>` blocks for the two `AGENTS.md` files Vibe loads itself — the session directory's own, and
  `VIBE_HOME`'s — because OpenCode renders each instruction file into that prompt and Vibe reads the same files itself.
  The directory's own file is dropped only when that session's latest `session/new` or `session/load` answer reported
  `_meta.workspace_trust.status === "trusted"` (vibe/acp/agent.py:1840-1851): Vibe builds its whole project layer from a
  trusted cwd (vibe/core/config/harness_files/_harness_manager.py:140-153), so an untrusted directory means it read no
  project file at all, and stripping the block there deletes the project's instructions instead of de-duplicating them —
  the loss a live run on an untrusted session measured. Any other status, a missing or malformed `_meta`, and a session
  that has not answered yet all keep the block, and the seed is rendered once the session is open so a first prompt is
  decided by the `session/new` answer and a reopened one by the `load`'s. `session` trust also loads the file
  (vibe/core/trusted_folders.py:359-374) and the block is kept anyway: only the durable `trusted` word is taken as proof,
  which can cost a duplicate but never a loss. `VIBE_HOME`'s file is not trust-gated — `load_user_doc` reads it whenever
  the `user` source is on (same file, 274-282), and `vibe-acp` always initialises that manager with `("user", "project")`
  (vibe/acp/entrypoint.py:124) — so its block goes on the content match alone. A block has no delimiter of its own —
  OpenCode joins the parts of that system message with a blank line and puts the date, the environment and the selected
  agent's instructions after the last file block — so its extent is the header followed by exactly what the file holds
  now, compared with line endings and a leading byte-order mark treated as equal because the read path in between may
  normalise them. Anything else at that position is content the plugin cannot vouch for, and it travels unchanged. A
  parent directory's `AGENTS.md` and a subdirectory's still travel: Vibe reads a parent's only through its own trust
  store, and a subdirectory's only when the model opens a file beneath it. `CLAUDE.md`, OpenCode's own config
  `AGENTS.md` and any block this build does not recognise travel unchanged.
- Attached images are prompt content, not filenames. `initialize` records
  `agentCapabilities.promptCapabilities.image`; the model advertises `input: ["text", "image"]` only when it is true, and
  a prompt carries the image blocks of exactly the messages it delivers, beside their rendered text. The text render
  keeps an `[attachment: <media type>]` label either way, so the lineage hash never depends on what the installed runtime
  supports, and a runtime that advertises nothing keeps the text-only behaviour. The runtime's answer is one for all of
  its models, so it is never the only one: the catalogue's per-model `capabilities.vision: false` also forbids the
  advertisement, while a catalogue silent about a model leaves the runtime's answer standing, because an absent fact is
  not a refusal. Only what Vibe accepts is forwarded — its four media types, 10 MiB decoded, eight blocks per prompt —
  because its out-of-bounds refusal is raised while it prepares the prompt but shares its code with an in-turn image
  failure, so a session could not tell afterwards whether a prompt ran; the placeholder stands in for the rest, exactly
  as it does for a runtime without image support. Images travel with exactly the messages
  the prompt delivers, because the slice is the one `followUp` uses: a follow-up carries only its own, and a lineage
  restart starts from a cleared count, so its seed carries the images still visible in the history it re-sends — never
  one the host has already dropped from that history. A command prompt carries none (below).
- A lone user message that is one of Vibe's commands is sent as the command line alone. Vibe runs a command only when
  the prompt opens with one: it strips the text, takes the first whitespace-separated token, requires the `/` and
  resolves the name against its own registry, lowercasing it first (vibe/acp/commands/controller.py:123-135). A rendered
  `<user>` block never passes that test, so `followUp` unwraps it when the block's first content line is `/name` or
  `/name <args>` and the name is one of the four the plugin registers. What the block rendered besides that line — an
  `[attachment: <media type>]` label, a second line of text — goes with the wrapper: no command handler reads it, and a
  label read as an argument is wrong rather than merely redundant, while a line typed below the command would be dropped
  rather than answered. Only labels the render added, and blank lines, may follow it. Two messages delivered together
  stay wrapped, since that prompt opens with the first of them, and so does a session's first prompt, which carries the
  system seed in front of the user's text: Vibe answers both as chat.
- A command turn adds no user message to Vibe's history. The runtime answers it from its own command handler and
  journals no user message for it, and only a journal entry is what `session/load` replays; the delivered count still
  advances, because the message was delivered. What is recorded after that prompt is therefore the accepted count it
  started from, and a stranded marker for it is settled by that count alone (§3.1). Nothing already recorded moves: the
  lineage key stays the wrapped block and the replay check recomputes the same `followUp` from the same prompt, so the
  unwrapping changes what a prompt appends to that history and never how the messages before it are numbered.

### 3.3 Utility requests
OpenCode `title`, `compaction` and `generate` requests are not served by Vibe. The `model.request` hook marks
the request kind in a request header; a non-primary request reaching the provider fails with a clear error naming the
OpenCode setting to change. The same hook writes the effective agent and the serving plugin generation, which is what a
cached language model routes by (§3.8). The README configures OpenCode's title and compaction agents to a non-Vibe
model. Vibe compacts its own session history natively.

### 3.4 History lineage (native branch first, then fallback)
If an OpenCode request does not extend the delivered user messages (edit, revert, fork, host
compaction, or the same text carrying a different image), or the visible history holds an assistant message another
provider produced that this Vibe session never received, the plugin first tries the runtime's native branch: a fork
uses `session/fork` at the boundary's Vibe journal id, and a revert uses Vibe's `rewind/to` extension. The anchor comes
from OpenCode's `context` hook (the only place an OpenCode message id exists) and a `session/load` replay (the only
protocol read that carries Vibe's journal ids for a non-VS-Code client). Native branching is used only when the
boundary is the edge of one Vibe prompt; a boundary inside a multi-message prompt, a runtime without the methods, or a
failed request falls through to the seed below.

The fallback starts a new Vibe session seeded with the OpenCode messages rendered as plain text (the existing
`model/prompt.ts` render), and the stream begins with a short visible notice that the Vibe session was restarted. The
first request after that is not cache-warm.

The user-message lineage cannot see an assistant answer or tool round added by another provider: the user sequence is
unchanged, so only the assistant message's own model tells the difference. On every turn the registry reads
`ctx.session.context`, keeps the ids of assistant messages whose `model.providerID` is not `vibe-agent`, and compares
them with the `foreign` ids persisted on the session row. A new id seeds the whole visible history again — assistant
text, tool calls and tool results included — and an accepted seed records every visible foreign id on the row, so the
next turn is a normal continuation. An assistant Vibe produced itself (`model.providerID === "vibe-agent"`) is never
counted, so a Vibe-only conversation does not reseed. A row written before `foreign` existed has none, so an existing
session seeds once on upgrade; a history read that fails refuses the request before anything is sent rather than
assuming no foreign history exists. The read is the host's latest visible window; a provider-native compaction, which
§3.3 leaves to Vibe and the host, may keep older assistant rows out of that window.

What `seen` counts and hashes is a **lineage key** per user message, not the text the model reads. For a message with no
images the key *is* that text, so a record written before images were forwarded still matches and keeps extending. A
message carrying images adds one SHA-256 per payload, so a different image under identical text is a different key —
otherwise a replaced attachment would render identically and be dropped as already delivered. The key is never sent;
the model reads the text render alone.

### 3.5 Cancellation and cleanup
- Cancel: `session/cancel`, wait for the prompt to settle (bounded). If it does not settle, or the job still has a
  member other than `vibe-acp`, or membership cannot be read, terminate the job; the next turn respawns the child and
  `session/load`s the session. A prompt with an unknown outcome is never resubmitted; the cancelled turn, its external
  effects and a cache hit are not guaranteed.
- Steer: a message the host enqueues with `delivery: "steer"` for a session whose turn is live cancels that turn with
  `session/cancel` alone — no wait before it, no retirement after it — so the host's next request carries the message to
  the same child and the same Vibe session. The turn ends through its own settle path, which joins the turn's fibers and
  keeps a child that answered `cancelled`, so a steer costs neither a respawn nor a `session/load`. A
  `session.inbox.delivery.changed` is a steer on its `delivery` alone: the event carries no item type, so a change to
  `steer` cancels the running turn whatever the item is — a compaction, or a synthetic item a client promotes through
  `PATCH /api/session/:sessionID/inbox/:inboxID` (`session.inbox.update`), included. Nothing else cancels: a queued
  delivery, an enqueued item that is not a user message, a session with no live turn, the inbox event of the message the
  running turn is already serving (the `context` hook records that request's message ids), or a turn whose bridged
  host-tool call is parked (§4.6: the continuation of the same request delivers the steer). A steer that arrives
  before Vibe has taken the turn cannot cancel anything yet — the runtime ignores `session/cancel` while no turn is
  active (`vibe/acp/session.py:40-43`), so one sent early is dropped and leaves a turn that closes with nothing left to
  end it. The turn records that steer instead and sends the cancel on Vibe's first evidence that it is running it: the
  first `session/update` of the turn, which a turn the runtime has not started never sends. Vibe echoes the prompt only
  to its own VS Code client (`vibe/acp/agent.py:965,1000`), so for this plugin that update is the model's first output.
  A turn recovering from a stale-turn refusal has no update of its own to point at: the session's updates belong to the
  turn being torn down, so they are dropped between resends and do not fire the cancel there; one that lands while a resend
  is in flight is read as that resend's evidence (§3.1). A recorded steer is not a promise that its message arrives: the
  user can cancel a message still in the inbox, and the host publishes `session.inbox.cancelled` for it. The plugin then
  forgets that id — noted as `turn.steer_withdrawn` — and a turn whose recorded steers have all been forgotten fires
  nothing, because cancelling for a message nobody will send would end the turn with nothing to replace it. A turn that
  recorded several steers still fires while one of them is outstanding, and a steer whose cancel already went out is not
  taken back: that turn is closing on it, and the host sends the message next.
- `session.deleted`, dispose and child crash terminate the job; kill-on-close covers a plugin crash. No Vibe process the
  plugin did not start is ever signalled.

### 3.6 Streaming and usage
ACP updates map to OpenCode stream parts once each: text, reasoning, provider-executed tool calls (announced on first
sight, settled on completion), a `plan` as a `todowrite`, usage. OpenCode's todo panel reads that call and nothing else,
so its `todos` carry each entry's `content` and `status` (`packages/tui/src/util/todo.ts`). The `usage_update` `_meta`
counters are cumulative for the session; `PromptResponse.usage` is that turn's own delta, because Vibe subtracts the
turn's `at_start` before answering (`vibe/acp/agent.py:1043,1906-1914`). A turn's numbers therefore come from its
snapshots, and the reply speaks only for the output of a turn that reported none. A turn reports two different kinds of
number, because OpenCode reads two different things from one message.

`outputTokens` is the turn's accumulated output: the difference from a baseline initialised at `session/new` or
`session/load`, tolerant of absent counters, errors and resets. A fresh Vibe session's baseline is a known zero, while a
prompt with no usage measurement stays unknown, never guessed. Output does not repeat from call to call, so this is also
its consumption.

`inputTokens` is context occupancy, not consumption. OpenCode shows occupancy from one assistant message's token sum and
compacts on that same anchor (`packages/tui/src/util/session.ts:46-60`,
`packages/core/src/session/compaction.ts:1178-1202`), so its own Claude Agent provider reports the final API call's input
there and sums only the output (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts:44-55`). This
plugin reports the final *internal* call's prompt and cache read the same way: the delta between the two `usage_update`
snapshots that bracket that call, accepted only when it reproduces `usage_update.used`, which is Vibe's own measurement
of its newest call (`vibe/app_server/_unified_harness_backend_adapter.py:19252-19261`, whose docstring says the
cumulative counters "climb past the window on their own"). When that check fails, when no measurement was reported, or
when a counter reset, the prompt stays unknown rather than being guessed.

`usage_update` is sent fire-and-forget (`vibe/acp/agent.py:1947`), so the last snapshot of a turn can arrive after the
reply it belongs to. It is still the session's newest counters: it moves the baseline the next turn starts from. A turn
whose stream ends at a bridged host call reports what it has used so far, and the continuation reports only the
remainder (§4.6).

Consequences, stated rather than worked around: `cacheWrite` is never reported (Vibe publishes no cache-write counter);
`usage_update.size` is Vibe's compaction budget and is not reported as the context window; and accumulated input and
cache consumption cannot travel beside occupancy through this interface, because OpenCode offers one `tokens` object for
both. The reported occupancy is close to, not identical with, the meter's sum while a turn's accumulated output is part
of that sum.

### 3.7 Models and efforts
Discovered from the installed runtime through a throwaway session with a short TTL cache; never hard-coded; no prompt.
Each model's context window is read from Vibe's own catalogue, `<vibe home>/model_catalog_cache.json`
(`max_context_length`), because ACP publishes none and `usage_update.size` is the compaction budget (§3.6). An exact id
wins; a unique alias is accepted; an id claimed by several entries with different windows counts as unknown. Every
failure — no file, unreadable, malformed, unusable size — leaves OpenCode's own default rather than a guess, and nothing
is inferred. Output metadata is OpenCode's default 32 000 because Vibe publishes no cap; no officially verified Vibe output limit
exists, so the figure is metadata for the host, never a capability claim. Advertised thinking levels are exactly the
ones Vibe reports, with `Default` meaning no variant. A model's levels are read from its own catalogue entry: in Vibe
3.2.0 the `model` option's values each carry `_meta.thinking_levels`, so a client can show a model's levels before
switching to it (`vibe/acp/utils.py:190-208`). A discovery therefore writes the model option once, to load the remote
catalogue. A runtime that names no levels on the entry is still made current and its selector read back: no write for
the model the session is already on, and one round trip for each other model that advertises none. `CATALOG_VERSION` is bumped whenever the shape changes, so a cache
written without limits is discarded instead of served. A refresh that fails publishes no provider and therefore no route,
and the refresh itself is silent, so it reports `discovery.failed` with the failure and its cleanup cause — the only trace
such an activation leaves. A scratch directory that cannot be removed is reported as `discovery.cleanup` and costs no
catalogue: on Windows a background child that inherited the directory as its cwd makes the removal throw `EBUSY`, and the
directory is left in place either way, so withholding the catalogue would only turn a hygiene failure into no provider.
Every discovery scratch directory lives under one parent, `<os temp>/opencode-vibe-agent/`, which is used only when it is
provably this plugin's own: created 0700, a plain directory rather than a link, and on POSIX owned by this user with no
group or other write bits. An activation sweeps that parent's `discovery-*` entries older than 30 minutes — at most 200, one
removal attempt each, best effort, never a reason to withhold a catalogue, and reported as one note in the same line. A
parent that is a link, a file or another user's is neither swept nor entered, and discovery falls back to the plain
`vibe-agent-discovery-*` directory 0.1.1 created, so an unusable parent never costs a provider. A host that exited
mid-refresh therefore costs one empty directory, and only until the next refresh. Removing that directory retries,
because Bun's `fs.rmSync` ignores `maxRetries` and `retryDelay` (`src/temp.ts`).

### 3.8 Plugin reload and generation routing
OpenCode caches one language model per location and serves it again after this plugin's hooks are replaced, so a model
created by a retired generation would otherwise run on a disposed runtime
(`packages/core/src/aisdk.ts:270-271,337-338`). Each activation therefore registers its runtime in a module-scope
router under a fresh generation id, and the `model.request` hook — which OpenCode reads from the live generation on
every request (`plugin/hooks.ts:88-96`, `session/model-request.ts:355`) — writes that id into a provider request header.
The language model holds no runtime of its own: it resolves the generation per request, which keeps locations and
sessions isolated. A request that no live generation backs is refused with a message stating that nothing was sent.
Each generation still owns its children, permissions and storage. Disposal retires the generation before it disposes
the runtime, and a stale finalizer cannot remove a newer registration of the same id. A reload still ends a turn that
was running: the models are routed, the interrupted stream is not resumed.

### 3.9 Wake delivery (host-tool bridge only)
With `hostTools` off this section does nothing: no ids are tracked and `input.wakes` is ignored. The `context` hook it
reads through is registered either way, because §3.5 needs the request's message ids to tell the turn's own message from
a steer; with the bridge off the hook publishes no wake and writes no provider option. With it on, a background child's
result reaches the parent as a durable `session.inbox.enqueued` notification; the plugin keeps a per-session pending set
of `notificationID`s (filtered to synthetic subagent items), and the `context` hook intersects it with the ids of the
messages the reopened session replays, publishing the intersection as `event.options["wakes"]`. `doStream` reads that
back as `providerOptions["vibe-agent"]["wakes"]`, so one drained batch becomes exactly one `session/prompt`
carrying every pending block in order — one message per turn, advancing the §3.1 arithmetic by exactly one. Identity is
the `notificationID` alone: never the child session id, state or text, so repeat rounds of the same child and several
notifications arriving together each deliver as their own message.
Committed ids are persisted in the session row (and inside the in-flight marker, so a proven §3.1 recovery commits
them); a request carrying an already-committed id is refused rather than replayed, and delivery is idempotent across
reloads. Nothing is deduplicated by content. The pending set travels in the session row beside the committed ids —
every row writer stores it — so a notification enqueued between two requests survives a reload and is delivered
afterwards; it leaves the set only where an accepted prompt commits it (`commitWakes`), where a proven §3.1 recovery
does (`confirm`), or where the host cancels that message (`session.inbox.cancelled`, so a withdrawn background result is
never published), never at admission, because an id deleted before Vibe accepted the prompt could never be delivered
again. A row written by an older plugin has no such field and is read as an empty set, so an upgrade neither invents a
wake nor drops a committed one. The restore is not immediate, and cannot be: the row is read in `restore()`, which only
`turn()` calls, while the `context` hook that publishes the ids runs before the request reaches `turn()`. A restored id
is therefore published from the *second* request after a reload — the reload's first request loads the row and is sent
without that wake.

### 3.10 TUI entrypoint
The package's `exports["./tui"]` names `src/tui.ts`. The host resolves a plugin's `tui` entry through that subpath and
the TUI loads it for every installed plugin that has one, so the toast needs nothing in a user's configuration: the
plugin entry that registers the provider brings it too. `startupToast` runs the same `resolveRuntime` activation runs,
reading the same `binary` option, and returns nothing when a runtime at or above the floor resolves — one bounded
`vibe-acp --version` spawn at startup is the whole cost, and a usable install is silent. On a resolution failure it
shows an `error` toast titled `Vibe Agent` for 20 seconds, carrying the failure's own message and the sentence that
follows it: the provider stays registered with one placeholder model, and selecting that model gives the full steps.
The server part has no surface for this — its Effect context carries `event` and `rpc`, no UI — which is why the notice
is a second entrypoint rather than a log line. The GUI has none: a GUI entrypoint would be a prebuilt CommonJS
`gui-experimental` bundle, so in the desktop app the placeholder model's reply is the notice.

Status in 0.2.0: in a manual check against OpenCode 2.4.3 with an unresolvable `binary`, the placeholder model and its
reply appeared and no toast did, in the TUI or the GUI. Until the cause is found (a later release), the placeholder
model's reply is the only notice this design can rely on.

## 4. Permissions

### 4.1 Ownership
Vibe owns tool execution and decides which operations need approval. Each `session/request_permission` is correlated
with its `tool_call` by session and `toolCallId` and relayed to OpenCode's `ctx.permission.assert` with the effective
OpenCode agent and session. OpenCode evaluates its policy and saved approvals and shows its own prompt on `ask`. The
plugin answers Vibe `allow_once` on allow, the reject option on deny or user decline, cancelled on abort. It never
answers a session or permanent grant and never sets `save`.

### 4.2 Relay
The action is OpenCode's native name where a verified mapping exists, taken from the runtime-announced tool name:
`write_file`, `edit` → `edit`; `bash`, `process.start` → `shell`; `grep` → `grep`; `web_fetch` → `webfetch`;
`web_search` → `websearch`; `read_file` → `read`; a Vibe `outside_directory` scope → `external_directory` first. Any
other tool → `vibe` with the tool name as the resource. Resources are the invocation values (path, command, URL, query)
from the tool call, never Vibe's wider session patterns, slash-normalised relative to the session directory where
inside it. A known action whose resource is missing is refused, never downgraded.

### 4.3 What OpenCode does and does not decide
OpenCode decides whole-action rules and the stated resources for relayed requests. It does not reproduce its native
tool checks for Vibe (shell command parsing and path extraction, web redirect checks), and it never sees operations
Vibe performs without asking: in-workdir reads and search, allowlisted shell commands (even in `ask` mode), skills,
todo, process output/list/stop, scratchpad reads, anything the user's Vibe config, skills or MCP servers allow, and
everything the selected mode auto-approves (`accept-edits`: in-workdir edits; `smart-approve`: asks a Vibe utility
model first; `auto-approve`: everything). The README states this at setup.

### 4.4 Approval mode
A per-model option (`mode`: `ask`, `accept-edits`, `smart-approve`, `auto-approve`) settable per OMO agent through
OpenCode model options. Default `ask`. `smart-approve`'s utility model can use another provider and credential route,
outside §5's check; documented.

### 4.5 Roles
Vibe-backed agents are coding and research agents. There are no enforced read-only Vibe roles. A research role may use
Vibe in `ask` mode with OpenCode `edit` and `shell` deny rules; that refuses the edits and commands Vibe asks about,
but it is not a read-only guarantee (§4.3) and is labelled so in the README.

### 4.6 Host-tool bridge (on by default)

The `hostTools` plugin option defaults to automatic: each Vibe session advertises the tools the host passed that
request in `LanguageModelV3CallOptions.tools`, in the host's order, minus the closed `NATIVE_TOOL_NAMES` set — `bash`,
`shell`, `read`, `write`, `edit`, `patch`, `multiedit`, `apply_patch`, `grep`, `glob`, `list`, `webfetch`, `websearch`,
`task` —
because a bridged duplicate would give the model two ways to do one thing. `subagent` is an ordinary member of that
list: OpenCode executes it, and its background child's result arrives as a wake (§3.9). An explicit array is an
allowlist by name, and `[]` or `null` is the off switch: no bridge process, no MCP server declared in a session, no
host-tool hooks. The AGENTS.md de-duplication (§3.2), the 3.2.0 runtime floor and the `thought_level` lookup hold
either way, so the switch turns off the bridge, not the rest of 0.2.0. Naming a native duplicate fails activation. A
name the host does not pass is silently inert, which is the one footgun this
replaces the old closed-set error with: the set is no longer enumerable at activation, so a typo narrows rather than
throws. A call for a tool the session does not advertise is refused with an `isError` result and a diagnostic, so a
stale `tools/list` fails closed. Two descriptors are skipped rather than failing the session, each noted once per
session as `tools.skipped` with its reason: a name outside MCP's `^[A-Za-z0-9_-]{1,64}$`, and an `inputSchema` that is
not an object schema. `todowrite`, `question` and `skill` are advertised with one leading sentence of their description
pointing the model at the host's version, because those render in OpenCode's interface and read OpenCode's skill
folders, so they stay bridged although Vibe has a tool by each name; `subagent` is advertised with one saying its child
runs in the background and its result arrives as a new message only after the turn ends, so the model must not wait or
poll for it, including with its own wait tool, but finish its remaining steps and end the turn. That steer also states
what the call takes, because the host's own schema sends the model looking for a `models` tool this request cannot
carry: `model` is `provider/model` or `provider/model#variant`, passed as given or omitted; `agent` must be a subagent,
and a primary agent is refused with `Agent <name> cannot run as a subagent` (`tool/plugin/subagent.ts:130`); and a model
the user names is passed as written and called at once, with `tools.opencode.models` inside `execute` only as the retry
that refusal earns. That last route is the only way in: OpenCode publishes `models` as a CodeMode tool (`options: {
namespace: "opencode", codemode: true }`, `tool/plugin/opencode.ts:234-238`), so it never travels as a tool of its own,
and a guessed id earns the host's own `Model "<provider>/<id>" is not available.` (`tool/plugin/subagent.ts:88`).
Every session's first prompt opens its `<opencode-system>` block with the plugin's own note, bridge on or off, and the
note opens with where the model runs: Mistral Vibe inside OpenCode, where the user reads the replies and answers the
approval asks, and where titles, compaction and slash commands are OpenCode's. Vibe's terminal shortcuts do not apply
and its four commands reach it only as the user's `/vibe-<name>` commands (`VIBE_COMMANDS`), so the note never tells
the model to run one. Live, a session that had never been told answered "/usage isn't a command this session
supports". The note is the plugin's paragraph ahead of whatever OpenCode forwarded, never a user block, so the lineage
keys are the same with or without it and a later turn is not re-seeded; a system message that was empty, or that
stripped to nothing because Vibe already holds every file it named, still renders its block with the note as the body,
where 0.1.1 rendered the empty one with an empty body. It costs under a hundred words once per Vibe session, about
half that with no bridge, against the system prompt the seed already carries.
With the bridge on, the note then says that the tools and skills the block names are OpenCode's, reached through these
`mcp_opencode_host` tools, and names the bundled skill when this activation registered it: the block is where the
model first reads a skill id, so a note that arrives only in a tool description arrives after the model has already
decided the skill does not exist. The detail stays in the advertised descriptions, which for a steered tool say when
to prefer it to Vibe's own and what its call takes, so a new steer does not edit the note.

With the bridge on, each session's `session/new`/`session/load` declares one private stdio MCP server
(`opencode-host`): a small bridge script spawned *by Vibe* that parks each call over a per-generation pipe to the
plugin, which holds the park bound to the served session, execution and generation. The endpoint is a named pipe on
Windows; elsewhere it is a unix socket under the platform's temp directory when the whole path fits `sun_path` (103
bytes, macOS's limit), and otherwise under `/tmp` inside a directory created 0700 and removed with it — a path the
kernel truncates would leave a bridge nothing can connect to. That name is random for each generation and carries no
secret, because a pipe name is listable; the name is in the bridge's argv, so a descriptor cached from an older
generation never attaches a stale process. A listener that cannot bind is not a failed activation: it is a
`hostTools.disabled` line naming the endpoint and the platform's error, the bridge is closed, no session declares the
server, and the provider keeps serving ordinary requests (§2.4). The token that authenticates a connection is
HMAC-SHA256 of the session id under a per-generation secret, and it travels only in the environment of that session's
MCP server entry — never in argv, which a process listing shows. A `hello` that names another session is refused and
the connection is closed before it is bound, so one session's bridge speaks for that session alone.
Vibe announces the tools under the prefix it derives from the server name — `mcp_`, then that name with every
character outside `[A-Za-z0-9_]` replaced by `_`, so `mcp_opencode_host.<tool>` for `opencode-host`; the relay admits
exactly that group by answering the ask `allow_once` with zero policy reads — admission is not authorization, the
native tool's own assert on the decoded input is the single authority — and refuses anything else. The parked call is
injected into the running turn as a tool-call part without `providerExecuted` and resolved by an in-turn continuation
that never re-enters the serialised queue and sends no new prompt for the result itself (a steer the same request also
carries is sent once the running turn has settled); denials
and refusals cross the MCP boundary as `isError:true` results, never JSON-RPC errors, because a JSON-RPC error becomes
`mcp_transport_failed` and the text is dropped.

A request is that continuation when its **last `role: "tool"` message**, wherever it sits in the prompt, carries the park's
injected id — the host does not promise that the result is the request's last message, because a steer promoted into the
running turn is recorded as a user message after the just-written tool result — and the native result is read from that same
message. The host keeps the injected call and its native result in session history and replays them in every later request,
so a tool result in any earlier tool message is history, never a continuation, and a follow-up message is a new prompt
that reaches Vibe normally. A continuation that also carries a user message the session has not delivered yet (the steer)
resolves the park and then sends that message to Vibe within the same request, once the running turn has settled. A request
whose last message answers a host call that is no longer parked is a late result:
it is discarded with an `abandoned` finish and never replayed. A park leaves the registry the moment its continuation
resolves it or it is abandoned, so the registry holds only injected parks and never grows without bound. One park may be
outstanding per turn: a second bridged call while one is still parked is refused with an `isError` result, because
a second host-call would be emitted after the first finish, a stream shape the host is not promised to consume; once the
first park resolves, a later call in the same turn is parked and served normally.

The provider stream that carried the injection ends at the park: the request's stream is closed at the injected
`finish` whose reason is `tool-calls`, and the turn keeps running detached inside `session/prompt` instead of holding
that stream open. Holding it open deadlocks, because the host ends the step only when the stream closes, the stream
waits on the ACP turn, the turn waits on the MCP call, and that call waits on a continuation the closed step has not
been asked for yet. Events the detached turn emits between the hand-off and the continuation are dropped; the
continuation request's stream becomes the sink. What the turn had already used travels with the parked `finish`, and the
turn's real finish on the continuation carries only what ran after the park (§3.6), so each request's stream is well
formed on its own. With no continuation the park is bounded by the abandonment paths below, never by another timer.

A policy `ask` cannot approve a bridged tool. The ask is raised while the host executes the call a park injected, on
the step whose stream the plugin closed at the park, and the parked `tools/call` carries Vibe's fixed 60 s bound as
its only clock — no prompt tells a person that clock is running, and the ask has no answer path that resumes a step
that has ended. So an `ask` rule on a bridged tool is not a usable way to allow it: `allow` in policy is. The
`permission.asked` event is tied to the park by the tool call it belongs to (`source.id`, which is the call the
plugin injected), and that one request is rejected as published — `permission.reply` on the event's own `id`, since
`permission.allows` is not forwarded to plugins — and the park fails with an `isError` diagnostic naming the tool and
telling the operator to allow it in OpenCode policy (e.g.
`{permissions:[{action:"subagent",resource:"general",effect:"allow"}]}`) or run it from OpenCode directly. That is a
refusal with an explanation, never a silent deny, and it never touches another call's ask, a tool that is not
bridged, or a session this registry does not serve. An ask that names no call at all is left alone too: it is not
evidence that the parked call is the one being asked about. There is no parked-call deadline anywhere: Vibe's own
fixed 60 s MCP bound is the only clock. Abandonment (transport close,
cancel, step abort, turn end, dispose) fails the park closed with an `isError` result and discards any late native
result — a tool that may have executed is never replayed. The child's later result arrives as a wake (§3.9).

The bridge also ships its own map. `skills/vibe-agent-host-tools/SKILL.md` is registered on OpenCode's skill domain
with `ctx.skill.transform` when the plugin activates and disposed with it, so `skill` serves it beside the user's own
skills, the host lists it in the skill guidance it renders (`skill/instructions.ts`), and nothing is written into a
skill folder. The entry is the frontmatter split off the body, the pairing the host's own scanner makes
(`config/plugin/skill-file.ts`): the id is the directory name and `path` is the file. A domain that publishes no
`transform` registers nothing, logs `skill.disabled` once, and leaves the bridge working (§2.4).

### 4.7 User questions (elicitation)

Vibe's `ask_user_question` is enabled only when the ACP client advertises `clientCapabilities.elicitation.form`
(`vibe/acp/agent.py:203,808`). OpenCode 2.4.x already has the surface those answers belong to: its own `question` tool
creates a `Form` and the desktop/TUI render it. The plugin uses that same API instead of adding a second UI.

The capability is advertised only when the plugin can prove it is talking to its own host: it discovers the local
OpenCode service (`@opencode/client/service`), reads `server.info().pid`, and requires that pid to be this process.
A service belonging to another process would write the form into a database this session's dock never reads, so that
case is a logged `elicitation.disabled` and no capability — `question` stays on the host-tool bridge (§4.6), with its
60 s bound. A missing service, a timeout and a form failure are all the same disable-or-decline path, never a failed
activation.

One form elicitation maps to one OpenCode form. `requestedSchema` is a JSON object with primitive properties:

- a single choice (`string` with `oneOf`, or `enum`) becomes a `string` field with `options`;
- a multi choice (`array` whose items carry `anyOf`, or `enum`) becomes a `multiselect` field with `options` and
  `minItems: 1`;
- a plain `string` becomes free text; `number`, `integer` and `boolean` map directly;
- every property is required when the schema says so, and its `title`/`description` become the dock's labels.

The form title is the ACP `message`; the schema's `description` becomes the dock's footer note. A schema that is all
strings/multiselects is created with `metadata.kind = "question"`, so OpenCode's question dock renders it; any other
primitive shape uses `metadata.kind = "mcp-elicitation"`, the generic form dock. URL elicitation is refused: the
plugin never sends a user to a URL.

A form field with a secret-like key, title, description or option label does not get the free-text escape hatch, and a
free-text field that asks for a secret is refused entirely. This mirrors OpenCode's own ACP elicitation and keeps the
question dock from becoming a credential prompt.

The turn waits for the form's state, read every 400 ms. `answered` returns an ACP `accept` with exactly the form's
answer; `cancelled` returns `cancel`; an aborted ACP request cancels the form; a failed read returns `decline`. The
wait is bounded at thirty minutes (`elicitationTimeoutMs` for tests), and a bound expiry cancels the form rather than
leaving a question nobody is waiting for. Pending forms are cancelled when the session is deleted or the plugin is
disposed.

Because the native tool now exists, the host's `question` tool is not advertised through the bridge while a form
surface is present: two paths for the same user input would make the model choose between OpenCode's dock and a
60 s-bound MCP copy. When the form surface is absent, the bridge keeps `question` and its existing steer. Nothing here
runs a tool, reads a file or opens a terminal.

## 5. Credentials and billing

- Authentication stays inside the official runtime; the plugin never reads, stores or forwards a credential.
- Before the first prompt of each Vibe session and after any effective model change, the plugin reads `identity/read`
  and `account/read` and requires: status `ready`; plan kind `chat`; an API-key view absent or of scope `vibe`; an
  identity id, and not the organisation-managed chat plan `Team` (personal accounts also report their own workspace
  and organisation); a budget view with `paygEnabled === false` exactly. Anything missing, malformed or unknown fails
  closed before any prompt. Pay-as-you-go must be disabled in the account settings.
- Honest ACP client identity; no paid-API fallback; the host retry veto stays.

## 6. Documented limitations

§4.3 and §4.5; session-grouped approval feedback (no OpenCode `source`); Vibe writes model and thinking defaults,
migrations and session logs to its own home, so starting or changing an adapter session can change the user's Vibe CLI
defaults; the user's Vibe skills, MCP servers and hooks apply to every Vibe-backed agent; lineage changes restart the
Vibe session (§3.4); a forced cancel restarts the child (§3.5); title/compaction need a non-Vibe model (§3.3); local
non-managed deployments only. The context window is catalogue-derived, not protocol-derived (§3.7), so a model Vibe does
not list keeps OpenCode's 200 000 default.

A project-level `session.compaction.buffer` did not take effect in either of two live workspaces while manual compaction
on the same session succeeded, so automatic compaction relies on the per-model `auto_compact_threshold` Vibe reports. A
turn Vibe ends deliberately — `end_turn`, `cancelled`, `refusal` or `max_turn_requests` — finishes with `stop`
(`max_tokens` with `length`), never the `other` the host reports as a provider failure, although a forced cancel still
retires the child and the session survives (§3.5). A message typed while a turn runs cancels that turn (§3.5): what it
had already streamed stays, its tool call is interrupted, and the answer it was writing is not continued — the message
itself arrives as the next prompt, and only a cancel that cannot settle costs a respawn. Skills are advertised by both
sides: OpenCode's catalogue is forwarded with the system prompt while Vibe lists what it discovers itself, so a role
whose catalogue is broad can load skills the host already described; the per-role catalogue belongs to the host's agent
configuration. A plugin reload interrupts a running turn and does not resume its stream (§3.8): the delivered messages
survive, so the next message continues the session, but the interrupted answer is not continued. Reconciliation is
positive-only — a replay that does not end with the marker's payload keeps the session refused rather than risk a second
execution (§3.1). A request served while no plugin generation is registered, as when the plugin fails to load, is
refused with a message stating that nothing was sent; reloading the location or restarting OpenCode recovers it (§3.8).

Unverified against the host: four bridge integration points are exercised in the suite only against the fake ACP
agent, never against a live OpenCode — the `context` hook publishing `event.options["wakes"]` that core wraps into
`providerOptions["vibe-agent"]` (§3.9), the `session.inbox.enqueued` payload whose `inboxID` must equal the message id
of the request that carries it (§3.9), the `permission.asked` payload's `sessionID`/`action`/`resources`/`id` and its
`source.id` (§4.6), and the continuation request's shape: that the parked call's native result sits in the request's
last `role: "tool"` message, however the host orders the messages around it — a steer typed while the native tool
runs is promoted into the running turn and recorded as a user message after the just-written tool result, so the
result need not be the request's last message (§4.6). The mitigation in code reads only the last tool message and
takes the result from it, and park retirement keeps a replayed historical result from matching a live park. A live
OpenCode run with `hostTools` on confirms each: a
subagent wake arriving inside the model's provider options, an enqueued notification id matching a later request's
message id, a policy ask for a bridged tool publishing the event with those fields, and a steer typed during a bridged call
showing the next request carrying the native result in its last tool message.

The minimum runtime is 3.2.0 (§3.1), and a runtime whose `--version` cannot be parsed is accepted with a logged line
rather than refused. The bridged tool list is fixed when a Vibe session opens: Vibe asks a server for its tools once and
does not handle `notifications/tools/list_changed` — the bridge publishes `capabilities.tools.listChanged: false` for
that reason — so a tool added to OpenCode mid-session is reachable after the next session (a plugin reload or a new
OpenCode session), never inside the current one.
