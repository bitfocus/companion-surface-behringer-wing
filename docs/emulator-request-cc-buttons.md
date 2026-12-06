# Request: Custom Control buttons in the WING Emulator

Written 2026-12-03 for an agent working in `companion-module-behringer-wing`. Self-contained: you do not need the
surface repo, but its design basis is `companion-surface-behringer-wing/docs/research-custom-control-surface.md`
("research doc" below).

Sources, by short name:

- **WRP**: _WING Remote Protocols_ V3.0.5-1, <https://docs.rs/crate/libwing/latest/source/Wing-Remote-Protocols.pdf>.
  "WRP p.N" is the printed page number. This brief takes WRP facts from the research doc and from
  `.scratch/osc-data-model-research/research.md`. Check the pages yourself before you code R4.
- **#19**: <https://github.com/bitfocus/companion-module-behringer-wing/issues/19>, comment
  [2722085691](https://github.com/bitfocus/companion-module-behringer-wing/issues/19#issuecomment-2722085691):
  on a real Compact, U1/1 in a MIDI push mode pushed `/$ctl/user/U1/1/bu/val` 127 on press and 0 on release over
  `/*S`. This is the only real-console evidence of a press.
- **Probe**: `.scratch/wing-emulator/probe/results/2026-12-02T14-22-13.md` (real Compact, FW 3.1.1).

**Code base.** All `file:line` refs are to `origin/main` at `69355f3` (merge of #303, "Serve WING native meters
from the Emulator"). Local `main` was 2 commits behind when this was written, so pull first. Paths are relative
to the module repo root.

---

## 1. Goal and non-goals

**Goal.** Make the Emulator good enough to test the Companion surface plugin end to end on localhost:

1. The surface sets a control to `MIDICCP` and writes `ch`, `cc` and `val`. The Emulator accepts and stores them,
   and answers Gets the way the console would.
2. A tester (REPL) or a test (API) presses, releases or turns a control. The Subscription holder gets `…/val`
   events, as in #19.
3. Phase 2: a native TCP client on the native port gets the same changes as native binary data.
4. `/?` reports a model string that the surface parses into the right layout.

**Non-goals.**

- No change in behaviour for the module. Every existing test in `emulator/src/**/__tests__` and
  `test/integration` must pass unchanged. The one exception is the model-string test in R5.
- No other button modes (MUTE, SOLO, DAW, GPIO …) and no other button families (`user/user`, `daw1..4`, `gpio`).
- No real MIDI out, no snapshots or show recall, no LED or LCD simulation.
- No guessing beyond what is marked "unverified". Every guess is a fixed default, as the spec's gap defaults are
  (spec §4 "Gap defaults").

**Scope note.** `.scratch/wing-emulator/map.md` ("Out of scope") and `spec.md` §1 list the native binary protocol
as out of scope. They also say the Emulator exists to test the module. #303 already moved the first line. Record
the new purpose (the Emulator also serves the surface plugin's tests) as a map decision, or as ADR
`docs/adr/0003-…` next to `0002-emulator-in-module-repo.md`, before you build R4.

---

## 2. How the Emulator works today (what you build on)

### Tree and values

- `schema/definitions.ts:61-78` `loadSchema()` reads `schema/wing-definitions.json` (libwing 1.0.6, Compact
  FW 3.0.5). It merges `schema/overlay.json` into it. `expandRanges` (`:49-59`) expands numeric `{a..b}` only,
  so `U{1..4}` works but `{U1,MM}` does not. An overlay path that the dump already has throws (`:73`). Each
  overlay entry needs a `source` note (`schema/README.md:78`: "Add only paths confirmed on a real console or in a
  primary source").
- `emulator/src/schema-tree.ts:26-48` `loadTree()` converts the definitions into a `Tree`, once per process
  (`cached`). It sets `displayOffset` on every `…/col` int whose min is 1 (`:17-21`). **This includes
  `/$ctl/user/*/col`.** A Set `,i 5` is stored as 5 and shown as `"6"`, and `,i 12` is clamped (see Q5).
- `emulator/src/tree.ts:60-88` `treeFromRecord()` builds a **static** tree. `lookup`, `paths` and `children` never
  change at runtime. `baselineValue()` (`:91-101`) gives an int the in-range value closest to 0 and an enum its
  first item. So `bu/mode` starts as `OFF`.
- `emulator/src/values.ts:13-36` `createValueStore()` keeps values apart from definitions. `get` falls back to the
  baseline, `reset` restores the startup state.
- Today's schema has `…/bu/{mode,name,$fname}`, `…/bd/{…}` and `…/enc/{mode,name,$fname}` under
  `/$ctl/user/{1..16}/{1..4}` (e.g. `schema/wing-definitions.json:31487-31502`). It has
  `/$ctl/user/{U1..U4,MM,D1..D4}/{1..4}/{led,col,bu/…}` (`:32463-32723`). It has no `ch`, `cc`, `note` or `val`.
  In the `bu/mode` items, `MIDICCT` is index 21, `MIDICCP` 22, `MIDINT` 23 and `MIDINP` 24 (`:31496`). In the
  `enc/mode` items, `MIDICC` is index 10 (`:31492`).

**Precedent for a mode-dependent path.** `/fx/{1..16}/time` is in the overlay (`schema/overlay.json`, last
entry). Its source note reads "it only exists while a delay model is loaded". The Emulator serves it always
(commit `abdd00c`). Nothing in the Emulator hides a path by mode today.

### Requests (`emulator/src/index.ts`)

- `find`/`leaf` (`:137-146`) look a path up in the tree and the value store. `leaf` throws `Unknown path`.
- `respond` (`:181-204`):
  - `/?` returns `identity` (`:133`, `:182-184`).
  - `/*S`, `/*s` and `/*b` take the Subscription (`:185-188`; `subscription.ts:19`).
  - A node path goes to `respondToNode` (`:189-190`; `nodes.ts:16-27`), which answers a plain Get with the child
    names.
  - An unknown path gets `problem: 'unknown'` and no reply (`:192`). That is the real console's behaviour (Probe §6:
    `/ch/40/doesnotexist` got no reply to a Get or a Set).
  - A Get replies with `getReplyArgs` (`format.ts:56-71`): `,sfi` for ints and `,s` for enums.
  - A Set goes through `applySet` (`set-rules.ts:14-43`). Ints are clamped (`storeNumber`, `:54-60`), and enums
    take a case-insensitive name or a 0-based index.
- `receive` (`:206-218`) logs, replies, then calls `notify(changed, true)`.

### Change events

- `notify(path, fromClient)` (`index.ts:162-170`) is the one route to the holder. A console-side change sends the
  path and then its `$`-twin. A client's Set sends only the twin. A twin goes out only if the tree has one
  (`twinPath`, `:326-330`). `val` has no twin, so a client Set of `val` sends nothing.
- `send` (`:173-179`) is the single way out. It logs every message, and drops it while `silenced` or
  `restarting`.
- `edit(path, ascii)` (`:257-265`) is the console-side change. It uses `applyConsoleValue` (`set-rules.ts:46-52`),
  stores the value, calls `notify(path, false)` and returns `{ ascii, problem? }`. It throws on an unknown path or
  a rejected value.
- Event args come from `eventArgs` (`format.ts:74-84`): `,i` for ints, so `val` goes out as `,i 127`.

### Native port (#303)

- `emulator/src/native.ts`:
  - `createNativeDecoder()` (`:26-66`) unescapes `0xdf` and splits bytes by channel (`0xdf 0xd0+n`).
  - `encodeNative(channel, data)` (`:69-79`) does the reverse.
  - `METER_CHANNEL = 3` (`:10`).
- `emulator/src/native-server.ts` `openNativeServer()` (`:83-306`):
  - A TCP server with `maxConnections = 16` (`:21`, `:249`).
  - It closes a connection after 10 s with no data (`NATIVE_IDLE_MS`, `:18`, `:214-218`).
  - Each connection has its own decoder and meter parser (`:212-213`).
  - Channel 3 goes to `handle()` (`:154-200`). **Every other channel is logged as `native:data` with
    `problem: 'ignored'` and dropped** (`:222-236`).
  - **The server never writes to a TCP socket.** Meter data goes out over UDP (`tick`, `:117-125`).
  - Connections live in a private `connections` set (`:85`), and the `NativeServer` interface (`:42-51`) does not
    expose them.
  - `booting`, `disconnectAll` and `fault` support `restart()` and `meterFault()` (`index.ts:275-288`).
- Meter tokens and the parser are in `emulator/src/meters.ts` (`createMeterRequestParser`, `:99…`). They use the
  same pattern you need for an engine-token parser: a pending token, then argument bytes.

### Test API and REPL

- `startEmulator(options)` (`index.ts:129`) takes `model`, `state`, `host`, `port` and `nativePort`. Port 0 picks a
  free port. The `Emulator` interface is at `:63-110`.
- Test helpers are in `emulator/src/__tests__/client.ts`:
  - `connectClient` (`:23-68`): a UDP client with `send`, `next` and `quiet`.
  - `sendApplied` (`:71-80`): waits until the Emulator has logged the message.
  - `connectMeterClient` (`:96-126`): TCP plus UDP.
- `subscription.spec.ts:23-29` has a `subscribed()` helper that waits for the inbound `/*S`. Copy it.
- REPL:
  - `repl/parse.ts`: the `Command` union (`:3-15`), `COMMAND_NAMES` (`:17-31`) and `parseCommand` (`:35-81`).
    `withPath` (`:103-106`) requires a leading `/`.
  - `repl/session.ts`: `HELP` (`:13-29`) and `execute` (`:40-125`). `tryRead` (`:128-135`) prints an error instead
    of throwing.
  - `repl/complete.ts:3`: `PATH_COMMANDS`.
  - `emulator/cli.ts`: the process, and `emulator/README.md`: the user docs. Update the README table for every new
    command.

---

## 3. Requirements

### R1. Mode-dependent children

**Behaviour.**

| Node           | Mode                 | Children (WRP p.128–131, as quoted in the research doc §2.1) |
| -------------- | -------------------- | ------------------------------------------------------------ |
| `…/bu`, `…/bd` | `MIDICCP`, `MIDICCT` | `ch` int 1..16, `cc` int 0..127, `val` int 0..127            |
| `…/bu`, `…/bd` | `MIDINP`, `MIDINT`   | `ch` int 1..16, `note` int 0..127, `val` int 0..127          |
| `…/enc`        | `MIDICC`             | `ch` int 1..16, `cc` int 0..127, `val` int 0..127            |

Paths: `/$ctl/user/{1..16}/{1..4}/{bu,bd,enc}/…` and `/$ctl/user/{U1..U4,MM,D1..D4}/{1..4}/bu/…`.

- While the mode matches, a Get, a Set, `edit`, `children`/`ls` and a node Get of `…/bu` all include the
  children.
- While it does not match, the children are **absent**:
  - A Get or a Set is `unknown`, with no reply and a log mark. This is the same as any unknown path (`index.ts:192`).
  - A node Get of `…/bu` lists `mode`, `name` and `$fname` only.
  - `edit` throws `Unknown path`.
- **Unknown:** what a real console answers for a Get on a child that is absent in the current mode. **Default:** no
  reply, as for any unknown path (Probe §6). The Probe also shows that a node's child list follows the loaded model
  (`/ch/40/eq` lists the STD model's bands, Probe §6). That supports a child list that changes with the mode.
- **Values across mode changes.** Keep the stored values. Leaving the mode hides them, and coming back shows them
  again. On first entry they are the baseline: `ch` 1, `cc` 0, `note` 0, `val` 0. **Unverified:** the console may
  set its own defaults (see §5, "Defaults on mode entry").
- **No event for appearing or disappearing children.** A mode change sends only the `mode` event, as today.
  **Unverified** (WRP p.24 says the tree changes shape, not what is pushed).

**Recommended implementation: overlay for the types, plus a small gate in the Emulator.**

1. **`schema/overlay.json`**: add definitions for the children, with source
   `"WRP V3.0.5-1 p.130 (Buttons appendix): child of MIDICCP/MIDICCT/MIDINP/MIDINT; val seen on a WING Compact in #19"`.
   Use `{1..16}`, `U{1..4}`, `D{1..4}` and a separate `MM` entry. This follows ticket 05 ("a hand-kept overlay for
   confirmed paths missing from the dump") and the `/fx/{1..16}/time` precedent. Expect about 16·4·3·4 + 9·4·4 =
   912 leaves. Startup time must stay fast (ticket 17).
   - Update the overlay test in `schema/__tests__/definitions.spec.ts`, as `abdd00c` did for `/fx/N/time`.
   - Check that `ch` and `cc` do not hit `displayOffset` (`schema-tree.ts:17-21` only matches `/col`).
2. **`emulator/src/custom-control.ts`** (new, pure functions, no I/O):
   - `MIDI_BUTTON_MODES`, `MIDI_ENCODER_MODES` and `modeChildren(nodeKind, mode): string[]`.
   - `gatedChild(path): { modePath, allowed: string[] } | undefined` recognises a mode child by regex on
     `^/\$ctl/user/(\d+|U[1-4]|MM|D[1-4])/[1-4]/(bu|bd|enc)/(ch|cc|note|val)$`.
   - `isPresent(path, valueOf)` returns false when the sibling `mode` value does not allow the child.
3. **`emulator/src/index.ts`**: route every lookup through the gate:
   - `find` (`:137-141`) returns undefined for an absent child. This covers Get, Set, `edit` and `get`.
   - The node branch of `respond` (`:189-190`) and the `children` API (`:289`) filter the child names.
   - `state()` (`:293-294`) keeps hidden values. They are real stored values, and `resolveState` loads them back
     because the tree knows their types.
   - Do not touch `tree.ts`. The tree stays static, which keeps `loadTree()`'s cache valid.

**Rejected alternatives.**

- Overlay only, always present: one line of work, but a Get of `val` on an `OFF` button would answer. The surface
  reads the original `ch`, `cc` and `val` before it changes the mode, so it must handle "no reply". The Emulator
  has to reproduce that.
- Definitions in Emulator code instead of the overlay: this keeps `schema/` "static dump plus always-present
  paths". The schema is planned to feed the module schema too (README line 3), but the overlay already holds a
  mode-dependent path. If the maintainer prefers this, move the definitions into `custom-control.ts` and add them
  in `schema-tree.ts` `build()`. Ask the maintainer (§5, "Where should mode-child definitions live?").

### R2. Simulated press, release and turn

**Test API**, added to the `Emulator` interface (`index.ts:63-110`):

```ts
/** Console-side actions on a custom control. `control` is the node, e.g. '/$ctl/user/U1/1/bu'. */
press(control: string): ControlOutcome
release(control: string): ControlOutcome
/** press, then release, in the same tick. */
tap(control: string): ControlOutcome
/** Encoder only; delta in steps, e.g. +3 or -1. */
turn(control: string, delta: number): ControlOutcome

interface ControlOutcome {
	/** The value pushed to `…/val`; undefined when nothing was pushed. */
	value?: number
	/** Why nothing was pushed, e.g. 'mode OFF is not a MIDI mode'. */
	skipped?: string
	problem?: 'clamped'
}
```

- **The control must exist.** A path that is not a `bu`, `bd` or `enc` node under `/$ctl/user` throws, as `edit`
  does. Also throw on `turn` of a button and on `press` of an encoder.
- **One route out.** Store the new `…/val` with `values.set` and call `notify(valPath, false)`, the same path as
  `edit` (`index.ts:257-265`). The holder gets `/$ctl/user/U1/1/bu/val ,i 127`. No `$`-twin exists, so none is sent.
  `silence` and `restart` suppress it like any event. In phase 2 the same change also goes to native clients (R4).
- **Push mode** (`MIDICCP`, `MIDINP`): `press` pushes 127 and `release` pushes 0, as in #19.
  - **Unverified:** whether the console pushes the configured `val` or always 127, and whether a press overwrites
    the stored `val` (research doc "Unknown", C4).
  - Default: push 127 and 0, and store them. A Get after a release returns 0.
- **Toggle mode** (`MIDICCT`, `MIDINT`, **unverified**, Q4/C4): `press` alternates. It pushes 127 when the stored
  `val` is 0, and 0 otherwise. `release` pushes nothing and returns `skipped: 'toggle mode'`.
- **Not a MIDI mode** (any other mode, including `OFF`): nothing is stored or pushed. Return
  `{ skipped: 'mode <X> is not a MIDI mode' }`. A real console would run the button's function. The Emulator does
  not model that.
- **Encoder** (`enc/mode` = `MIDICC`, **unverified**, research doc §2.3 and C10):
  - `turn` sets `val` = clamp(stored + delta, 0, 127). It pushes only if the value changed.
  - At a limit it returns `problem: 'clamped'`. If nothing moved, it returns `skipped: 'at limit'`.
  - `val` is absolute 0..127 (WRP p.131 per the research doc). Do not send relative deltas.
  - Any other `enc/mode`: skipped, as for buttons.
- **Log.** `notify` → `send` already logs the outgoing event. If there is no holder, nothing is logged, as for
  `edit`. The REPL prints the outcome.

**REPL** (`repl/parse.ts`, `repl/session.ts`, `repl/complete.ts`, README):

| Command               | Effect                     |
| --------------------- | -------------------------- |
| `press <control>`     | Console-side press         |
| `release <control>`   | Console-side release       |
| `tap <control>`       | Press and release          |
| `turn <control> <±n>` | Turn an encoder by n steps |

- `<control>` is a full path (`/$ctl/user/U1/1/bu`) or a short form relative to `/$ctl/user` (`U1/1/bu`,
  `3/2/enc`). Expand the short form in a parse helper next to `withPath` (`parse.ts:103`). Do not change
  `withPath`.
- Output examples:
  - `U1/1/bu val = 127`
  - `U1/1/bu: nothing sent (mode OFF is not a MIDI mode)`
  - `3/2/enc val = 127 (clamped into range)`
- Add the four commands to `COMMAND_NAMES` and `HELP`, and to `PATH_COMMANDS` so paths tab-complete.
- `turn` takes `+3`, `-1` or `3`. A non-integer gives the usage line.

### R3. Compact versus Full layout

**Recommendation: keep one tree. Do not reject `bd` or `enc` Sets on `--model compact`.** Optionally guard only the
new console-side actions.

- One tree for every model is a recorded decision: ticket 05, spec §3, the README `--model` row ("Changes only the
  identity").
- It also matches the console. The schema was dumped from a Compact (header, line 2) and still contains
  `/$ctl/user/1..16` with `enc` and `bd`. A real Compact accepts and answers those paths. Only the hardware is
  missing (WRP p.76 fn 67–69).
- Rejecting them would make the Emulator **less** like the console, and would change behaviour for the module.
- **Optional guard (cheap, recommended):** `press`, `release`, `tap` and `turn` throw when the model has no such
  hardware:
  - `compact`: only `U1..U4`, `MM` and `D1..D4`, with `bu`.
  - `full` and `rack`: only `1..16`, with `bu`, `bd` and `enc`.

  This changes no protocol behaviour, and it catches test mistakes such as "pressed `bd` on a Compact". The message
  names the model, e.g. `wing-compact has no lower buttons (bd)`.

### R4. Native change events (optional, phase 2)

**Purpose.** The surface's experimental `native` event source connects to 2222 and sends no subscription. It
resolves node ids with `0xdd` and expects console-side changes as native data (research doc §2.6 option 1). The
Emulator should let that code path run on localhost. **The real console is unverified here** (research doc Q1 and
C2). The Emulator's behaviour is a model of WRP p.91, not of observed traffic.

**What exists:**

- Framing: `createNativeDecoder` and `encodeNative` (`native.ts`).
- A per-connection TCP lifecycle with idle close, the 16-client cap, and `booting`/`refuse` faults
  (`native-server.ts`).
- A token-parser pattern (`meters.ts` `createMeterRequestParser`).
- `0xdf 0xd1` keep-alives already reset the idle timer: any data does (`native-server.ts:220-221`).

**What is missing:**

1. **Writing to TCP.** No code writes to a connection socket. Add a `write(channel, bytes)` per connection that
   uses `encodeNative`.
2. **An engine-channel token parser.**
   - Today every non-meter channel is dropped as `native:data` (`native-server.ts:222-236`).
   - Confirm on WRP p.83 which channel carries engine tokens. `.scratch/osc-data-model-research/research.md:59`
     says "ch 2 = audio engine", while libwing's keep-alive selects `0xd1`.
   - Tokens needed (WRP p.84, as listed in research.md:52-59): `0xda` (root), `0xdb` (up), node select by
     index/name, `0xd7 <hash32>` (select by hash), `0xdc` (data request) and `0xdd` (definition request).
3. **Node ids (hashes).**
   - The console's hash function is not published.
   - libwing's `propmap.rs` holds the real ids of static nodes. Each record's definition starts with
     `parent.l hash.l index.w` (WRP p.84), and `schema/generate.ts:72` skips exactly those 10 bytes. So the
     generator could emit a `hash` field later.
   - Mode children (`val`) are not in the propmap, so a real id for them cannot be known offline.
   - **Minimal:** synthetic stable ids, e.g. FNV-1a 32 of the path, kept in a `Map<path, id>` and its reverse. The
     surface resolves ids at runtime through `0xdd`, so the ids need not match a console. Document that they do
     not.
4. **The `0xdd` answer.** For the current node, send one definition record per child:
   `0xdf len parent.l hash.l index.w name longname flags + type data` (research.md:52, WRP p.84 and p.94–95 in
   V3.1.3-a numbering). Only the children the gate allows. Integer and enum type data are enough for this subset.
5. **Change push.**
   - On every console-side change (`edit`, `press`, `release`, `turn`), write `0xd7 <hash32> <value token>` on the
     engine channel to **every** open native connection, with no subscription (WRP p.91, wapi `wOpen`).
   - Put the hook in `notify`, or next to it, so OSC and native share one trigger. The native push must not depend
     on whether there is an OSC holder.
   - Respect `silenced` and `restarting`, as `tick` does (`native-server.ts:118`).
   - **Unverified:** whether client OSC Sets are also pushed natively. Default: no, console-side only.
6. **Log.** Add `native:` entries in the style of `meters:*` (`meters:connect` …), e.g. `native:define`,
   `native:select` and an `out` entry `native:event` with the path and value.

**Minimal subset to build:**

- Engine-channel parsing of `0xda`, name/index select, `0xd7` and `0xdd`, enough for a client to walk to
  `/$ctl/user/U1/1/bu` and read the definition of its children, including `val`'s hash.
- Change pushes for console-side changes.
- Skip `0xdc` value reads and native Sets. The surface uses OSC on 2223 for those.
- Expose `nativeClients(): number`, or include the count in `status()`, so tests and `status` can show the
  connections. `EmulatorStatus` is at `index.ts:47-61`.

**Not in scope:** `/*b` binary events over OSC. `/*b` takes the Subscription slot today but sends `/*S`-format
events (`subscription.ts:19`; spec §4). `/*b~` (research doc §2.3) is not even accepted as a subscribe address.

### R5. `/?` model string

- **Today:** `MODEL_NAMES` (`index.ts:113-117`) is `full: 'wing'`, `rack: 'wing-rack'`, `compact: 'wing-compact'`.
  The test is `startup.spec.ts:131-143`. `spec.md` §4 gap 9 and ticket 17 still say `WING`, `WING-RACK`,
  `WING-COMPACT`, which is stale.
- **Evidence:**
  - `wing-compact` comes from a real Compact (Probe §2, reply
    `WING,192.168.1.10,WING-Compact-1,wing-compact,…`).
  - WRP p.14 gives `ngc-full` for the full console. The module's own test uses `ngc-full`
    (`src/handlers/__tests__/device-detector.spec.ts:13`).
  - `wing-rack` comes only from libwing's list and is unverified (Q9 in the research doc).
- **Change:**
  - Set `full` to `'ngc-full'`. Keep `wing-rack`, with a comment that it is unverified.
  - Update `startup.spec.ts:133`, the comment at `index.ts:112` and spec §4 gap 9.
- **Safe for the module:** `device-detector.ts:127-140` reads `data[3]` but always sets `WingModel.Full`, and
  `variable-handler.ts:645` reads only the IP and name.
- **Surface side, for reference:** `parseModel` (`companion-surface-behringer-wing/src/wing/info.ts:43-48`) maps
  "compact" and "rack" by substring and everything else to full. So `wing` and `ngc-full` both parse, but only
  `ngc-full` is documented.

---

## 4. Acceptance tests (Vitest, in the existing style)

Put them in new files next to the current ones:

- `emulator/src/__tests__/custom-control.spec.ts`
- `emulator/src/__tests__/custom-control-native.spec.ts` (R4)
- REPL cases in `repl/__tests__/parse.spec.ts` and `session.spec.ts`
- schema cases in `schema/__tests__/definitions.spec.ts`

Use `startEmulator()`, `connectClient`, `sendApplied` and the `subscribed()` helper from `subscription.spec.ts`.

```ts
const BU = '/$ctl/user/U1/1/bu'

beforeEach(async () => {
	emulator = await startEmulator()
	module = await connectClient(emulator.port) // the holder (surface)
	other = await connectClient(emulator.port)
})

test('MIDICCP adds ch, cc and val, and a press pushes val 127 then 0', async () => {
	await sendApplied(emulator, other, `${BU}/mode`, { type: 's', value: 'MIDICCP' })
	await sendApplied(emulator, other, `${BU}/ch`, { type: 'i', value: 16 })
	await sendApplied(emulator, other, `${BU}/cc`, { type: 'i', value: 1 })
	await sendApplied(emulator, other, `${BU}/val`, { type: 'i', value: 127 })
	module.send('/*S')
	await subscribed()

	emulator.tap(BU)

	expect(await module.quiet()).toEqual([
		{ address: `${BU}/val`, args: [{ type: 'i', value: 127 }] },
		{ address: `${BU}/val`, args: [{ type: 'i', value: 0 }] },
	])
})
```

### R1

1. With mode `OFF`, Gets of `…/bu/val`, `…/bu/ch` and `…/bu/cc` get no reply (`other.quiet()` is `[]`) and are
   logged `unknown`. `emulator.get(…/val)` throws `Unknown path`.
2. After `mode MIDICCP` (by name and by `,i 22`), a Get of `…/bu/val` replies `,sfi "0" 0 0`, and a Get of
   `…/bu/ch` replies `"1"`.
3. Sets clamp: `ch ,i 17` stores 16, `cc ,i -1` stores 0, and `val ,i 200` stores 127, each logged `clamped`.
4. A node Get of `…/bu` lists `mode name $fname` with `OFF`, and adds `ch cc val` with `MIDICCP`. With `MIDINP` it
   lists `ch note val`. `emulator.children(BU)` agrees.
5. `enc/mode MIDICC` (`,i 10`) on `/$ctl/user/1/1/enc` adds `ch cc val`. `bu` is unaffected.
6. Going `MIDICCP` → `OFF` → `MIDICCP` keeps `cc` = 1. `reset()` hides the children again.
7. `state()` → `startEmulator({ state })` round-trips a MIDI-mode button (mode, ch, cc and val).
8. The Compact paths work as well (`U1..U4`, `MM`, `D1..D4`).

### R2

9. `press`/`release` in `MIDICCP` push `,i 127` and then `,i 0` to the holder only. `other` gets nothing.
10. `press` in `OFF` returns `{ skipped: … }`, and the holder gets nothing (`quiet()` is `[]`).
11. `MIDICCT`: `press` four times pushes `127, 0, 127, 0`. `release` pushes nothing.
12. `turn('/$ctl/user/1/1/enc', +3)` from 0 pushes `,i 3`. `turn(…, -10)` pushes `,i 0` with `problem: 'clamped'`.
    A further `turn(…, -1)` pushes nothing.
13. Without a holder, `press` changes `get(…/val)` and sends nothing. With `silence(true)` nothing goes out.
14. A path that is not a control throws. `turn` on a `bu` throws.
15. (R3 guard) With `model: 'compact'`, `press('/$ctl/user/1/1/bd')` throws. With `model: 'full'`, it works.
16. REPL: `parseCommand('press U1/1/bu')` expands to the full path. `turn 3/2/enc x` returns the usage line.
    `session.run('tap U1/1/bu')` prints the outcome.

### R5

17. `startup.spec.ts` `model`: `full` answers `ngc-full`. The others are unchanged.

### R4 (phase 2)

18. A native client connects, sends nothing but keep-alives, and receives `0xd7 <hash> <val>` on the engine
    channel after `press`, while a separate OSC client holds `/*S` and still gets its event.
19. A `0xdd` walk to `/$ctl/user/U1/1/bu` returns records for `mode`, `name`, `$fname`, `ch`, `cc` and `val`, with
    stable ids. The id in the change event equals the id in the `val` record.
20. `restart(ms)` and `meterFault('refuse')` close native event clients as they close meter clients.

### Regression

21. `yarn test` and `yarn typecheck` pass. No existing test changes except item 17.

---

## 5. Open questions

For the user or maintainer:

- **Where should mode-child definitions live?** In `schema/overlay.json` (recommended, follows `/fx/N/time`) or
  in Emulator code, so the schema keeps only paths that always exist?
- **Scope.** Is it acceptable to widen the Emulator's purpose to "test the surface plugin" (map Out of scope,
  spec §1)? Should this be recorded as ADR 0003?
- **Q5 (colour).** The Emulator already treats `/$ctl/user/*/col` like strip colours (`displayOffset`,
  `schema-tree.ts:17-21`): `,i n` shows `n+1`, and `,i 12` clamps. Keep it until console check C5 says otherwise?
  The surface sends `,i 1..18` today: the WING Edit picker shows 18 colours (update 2026-12-06).

For a real console (numbers from the research doc §5 checklist):

- **C1/C3.** Does `val` appear on `1..16/bu`, on `bd` and on the D/MM banks as on `U1/bu`?
- **C4.** Does a press push the configured `val` or always 127? Does it overwrite the stored `val`? What does a
  toggle mode push?
- **Absent children.** Does a Get on `…/bu/val` in mode `OFF` really get no reply? What does a node Get of `…/bu`
  list in each mode?
- **Defaults on mode entry:** which `ch`, `cc` and `val` does the console set when the mode
  becomes `MIDICCP`? Is an event pushed for them?
- **C10.** Is `enc/val` absolute 0..127, and does a turn at a limit push anything?
- **C2/Q1.** Do native clients get `val` changes with no subscription? On which channel, and in what token shape?
- **C12.** What is the Rack's `/?` model string?
