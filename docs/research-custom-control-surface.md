# Research: WING Custom Controls as a Companion surface

Written 2026-12-03. Question: can the WING's Custom Control section (user buttons, user encoders, their LEDs,
colours and labels) act as a Bitfocus Companion surface? The WING's buttons would press Companion buttons, and
Companion would write colour, text and state back to the console.

Sources, by short name:

- **WRP**: _WING Remote Protocols_ V3.0.5-1 (P.-G. Maillot), <https://docs.rs/crate/libwing/latest/source/Wing-Remote-Protocols.pdf>.
  Cited as "WRP p.N". N is the page number printed on the page.
- **Schema**: `companion-module-behringer-wing/schema/wing-definitions.json`. It is the libwing 1.0.6 property
  dump from a WING Compact on FW 3.0.5 (see its header, line 2). Cited by line.
- **Probe**: `companion-module-behringer-wing/.scratch/wing-emulator/issues/08-probe-real-console.md` and
  `.../probe/results/2026-12-02T14-22-13.md`. These are real-console runs on a WING Compact, FW 3.1.1.
- **#19**: <https://github.com/bitfocus/companion-module-behringer-wing/issues/19>. Comments are cited by their
  `#issuecomment-…` anchor. #273 is a one-line request, closed as a duplicate of #19.
- **CC/UL**: the community tool linked from #19, <https://github.com/Dmitry-Grigoryan/Behringer-WING-CC-UL-COMPANION>
  (commit `2fb94de`, 2026-11-15).
- **API 1.1.3 / 1.4.1**: `@companion-surface/base`. 1.1.3 is installed in this project. 1.4.1 is `latest` on npm.
- **Surface**: this project, `companion-surface-behringer-wing/src/…`.

---

## 1. Summary and recommendation

**A WING surface is feasible. Button presses can come over the network, but not in the way the current attempt
expects.**

1. **No parameter reports a press.** The `/$ctl/user` tree holds only configuration: `mode`, `name`, `$fname`,
   and `led`/`col` per column (WRP p.76–77; Schema 31487–32723). Nothing named `$state` or `$press` exists, and
   no `$ctl/user` path contains `val`, `$state` or `$press` in the static schema.
2. **A press becomes visible when a button is set to a MIDI push mode.** In modes `MIDICCP` and `MIDINP` (and the
   toggle modes `MIDICCT` and `MIDINT`), each button gets mode-specific children `ch`, `cc`/`note` and `val`
   (WRP p.130). On a real WING Compact, pressing user button U1/1 in a MIDI push mode pushed
   `/$ctl/user/U1/1/bu/val` with 127 on press and 0 on release over the OSC Subscription
   (#19, [elliotmatson, 2025-03-13](https://github.com/bitfocus/companion-module-behringer-wing/issues/19#issuecomment-2722085691)).
   This is the only real-console evidence of a press event. It was seen on one Compact bank (U1) only.
3. **The Subscription is the conflict.** WING has one OSC Subscription, and the last client to request it gets it
   (WRP p.14, p.28). The Probe confirmed this: after client B sent `/*S`, events went to B, and A was not told
   (Probe results §5). The Wing module renews `/*S` every 9 s (`src/handlers/connection-handler.ts:23,189`). The
   current surface renews every 8 s (`src/wing/protocol.ts:14`, `src/wing/connection.ts:200-201`). Running both
   makes them take the Subscription from each other, and both lose events.
4. **Native TCP is the likely way around it.** WING accepts up to 16 native TCP clients on port 2222 (WRP p.14,
   p.82). Each connected client receives changes made at the console with no subscription request (WRP p.91,
   wapi `wOpen`: "changes made directly at the console … will generate data the application will continuously
   receive"). libwing's `wingmon` connects and then only reads (libwing `tools/wingmon.rs:17-21`). This is
   unverified for button `val` events.
5. **Writing labels, colours and LEDs is plain OSC Sets, and Sets need no Subscription.** The writable paths are
   `name` (16 chars), `col` (1..12) and `led` (0..1). There is one `led` and one `col` per column, not per
   button (WRP p.76–77).

**Recommendation**

- **Input.** The surface claims the layers or banks that the user names, and sets each claimed button to
  `MIDICCP` on a MIDI channel the user chooses as unused, with a unique `cc` per button. `val` 127 means
  `keyDownById` and `val` 0 means `keyUpById`.
- **Encoders** (Full and Rack only). Set them to `MIDICC` and turn `enc/val` changes into `rotateById` deltas.
  This needs API ≥ 1.4 (API 1.4.1 `context.d.ts:66`) and is unverified.
- **Event transport.** Get events from a native TCP connection (port 2222) owned by the surface, not from `/*S`.
  Keep OSC on 2223 for Sets and Gets. If native events do not include `val`, the fallback is an opt-in mode in
  which the surface holds `/*S` and the user turns off the Wing module's connection. Both cannot work together.
- **Layout per model.**
  - Full and Rack: `/$ctl/user/1..16/1..4` with `bu`, `bd` and `enc`.
  - Compact: the 4-button banks `U1..U4`, `MM` and `D1..D4`. These have `bu` only, and no `bd` or `enc`
    (WRP p.76 fn 67–69; Schema 32463–32723).
  - The current attempt supports only the first layout, so it drives no physical control on the maintainer's
    Compact.
- **Before more code is written**, run the console checklist in §5. Items C1–C4 decide the design.

---

## 2. Evidence

### 2.1 The `/$ctl/user` tree (WRP p.72–77, Schema)

| Path                                                  | Type (Schema line)                           | Meaning (WRP)                                                                                    |
| ----------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `/$ctl/user/sel`                                      | int 1..16 (31250)                            | Current user layer. Set 1..16, but a Get returns the int 0..15 and the string 1..16 (p.72 fn 66) |
| `/$ctl/user/mode`, `/cmode`                           | enum (31251–31252)                           | Mode of the 5 buttons above the wheel / the 8 channel-mode buttons, full-size console (p.72)     |
| `/$ctl/user/{1..16}/{1..4}/led`                       | int 0..1 (e.g. 31489)                        | "User 1 LED 1 off/on switch" (p.76)                                                              |
| `/$ctl/user/{1..16}/{1..4}/col`                       | int 1..12 (e.g. 31490)                       | "User 1 LED 1 color" (p.76)                                                                      |
| `…/{1..4}/enc/{mode,name,$fname}`                     | enum / string 16 / RO string (31492…)        | Encoder function and label. The `name` prefix `                                                  | `inverts the text and`\*` forces the value to show. Not valid on Compact (p.76 fn 68) |
| `…/{1..4}/bu/{mode,name,$fname}`                      | enum 33 items / string 16 / RO (31496–31498) | Upper button. The `name` prefix `                                                                | ` inverts the text (p.77)                                                             |
| `…/{1..4}/bd/{mode,name,$fname}`                      | same                                         | Lower button. Not valid on Compact (p.77 fn 69)                                                  |
| `/$ctl/user/{U1..U4,MM,D1..D4}/{1..4}/{led,col,bu/…}` | same types (32463–32723)                     | Compact only: U = User, MM = Main/Matrix, D = DCA (p.76 fn 67)                                   |
| `/$ctl/user/user/{1..4}/{bu,bd}`                      | (31274…)                                     | "User Layer node (bottom with Link enabled)". No `led` or `col` (p.73)                           |
| `/$ctl/user/daw{1..4}/{1..4}/{bu,bd}` (+ `btn`)       | (31311…, `btn` 31317)                        | DAW button sets (p.73–76)                                                                        |
| `/$ctl/user/gpio/{1..4}/bu`                           | (31253…)                                     | GPIO buttons. **`bu` only**: 4 × 3 leaves (p.72–73)                                              |
| `/$ctl/user/cuser/{1..3}`                             | int 1..24 (32724…)                           | F1..F3 knob positions (p.77)                                                                     |
| `/$ctl/cfg/usrmode`                                   | BUS / CC (25014)                             | "Use F1-F3 as BUS or Custom Control" (p.64)                                                      |
| `/$ctl/cfg/cscmode`                                   | BUS/DCA/MAIN/USER (25016)                    | Mode of the Compact's 16 buttons (p.64)                                                          |
| `/$ctl/cfg/dcacc`                                     | 0..1 (25022)                                 | "16 User Custom Control buttons on DCA buttons activated [Compact only]" (p.65)                  |
| `/$ctl/cfg/rackmode`                                  | CH, MGRP, CC, … (25017)                      | Mode of the Rack's 4-control CC section (p.64)                                                   |
| `/$ctl/cfg/lights/{btns,leds,rgbleds,…}`              | int % (24973–24976)                          | Global brightness for the whole console                                                          |

- **Mode-specific children** exist only after a mode is set. The Appendix "Buttons" lists them (WRP
  p.128–131).
  - Example: `MIDICCP` adds `ch` 1..16, `cc` 0..127 and `val` 0..127.
  - Encoder mode `MIDICC` adds `enc/ch`, `enc/cc` and `enc/val`.
  - The tree changes shape when parameters change (WRP p.24, "JSON Structure dynamic changes").
  - This is why `val` is absent from the static Schema.
- **The tree is the same on every model.** The Schema comes from a Compact (line 2), yet it contains
  `/$ctl/user/1..16` with `enc` and `bd`. A path existing does not mean the hardware exists. Use WRP fn 67–69
  and the model string.
- **The Custom Control settings are part of the show data.** Library scopes list "CC" as a configuration scope
  (WRP p.177, p.179). Changing modes, names or colours edits the engineer's show, and recalling a snapshot can
  undo the surface's changes.

### 2.2 Custom Control hardware per model (WRP p.8–10)

| Model       | Hardware                                                                                                                                                                                                                                                                                                           | Tree to drive                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| WING (full) | "4 rotary encoders and 20 buttons with 2 LCDs" (p.8). "A large CC section with 2 sets of 8 buttons for CC, transport controls … DAW control and two LCD", plus "4 additional encoders and 4 buttons and LCD, and 8 buttons to select functions" (p.9). The F1–F3 keys can act as Custom Controls (`usrmode`, p.64) | `/$ctl/user/1..16` (4 × bu/bd/enc), `user/user`, `daw1..4`, `gpio` |
| Rack        | "1 LCD + set of 4 encoders and 8 buttons CC section, with Layer level indicator, VIEW and >4 <4 buttons" (p.9). The CC section has to be in `rackmode` = `CC` (p.64)                                                                                                                                               | `/$ctl/user/1..16` (4 × bu/bd/enc)                                 |
| Compact     | "16 buttons in two vertical sets of 8 with a dedicated LCD acts as a CC section" (p.10). Used as user buttons through `cscmode` = `USER` or `dcacc` = 1 (p.64–65). No encoders                                                                                                                                     | `U1..U4`, `MM`, `D1..D4` (4 × `bu`)                                |

The Probe reports the model string `wing-compact` (Probe §9). WRP p.14 gives `ngc-full` for the full console.
The Rack string is not in these sources. libwing lists `wing-rack` (libwing `SPEC.md`, "Supported Hardware").

### 2.3 How presses can reach a client

| Route                                     | Evidence                                                                                                                                                                                                                                         | Verdict                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| A press-state parameter                   | None in WRP p.72–77. The Schema has no `$ctl/user` path with `val`, `$state` or `$press` (0 matches)                                                                                                                                             | Does not exist                                                                               |
| **MIDI push/toggle mode → `…/val` event** | #19 [2722085691](https://github.com/bitfocus/companion-module-behringer-wing/issues/19#issuecomment-2722085691): `/$ctl/user/U1/1/bu/val` 127 then 0 on a Compact, seen through the module's OSC Subscription. Mode children come from WRP p.130 | **Use this.** Verify for 1..16 layers, `bd`, and encoders                                    |
| MIDI CH6 "Custom Controls Remote"         | WRP p.122–123: "Custom Controls Remote (**RX only**, user layers 1..16) on MIDI Ch 6". Notes 0..127 → layer buttons, CC → rotaries. Enabled by `/$ctl/midi/encustctl` (p.79)                                                                     | Direction is _into_ the WING (an external device presses the CC). It does not report presses |
| Real MIDI out (DIN or USB)                | The MIDI modes send MIDI (p.130). The DAW/MCU mode is bidirectional over USB or DIN (p.122, p.186)                                                                                                                                               | Works, but needs a cable to the Companion host                                               |
| GPIO side effect                          | `/$ctl/gpio/N/$state` is RO (p.77; Schema 32731)                                                                                                                                                                                                 | Only 2–4 GPIOs. A hack                                                                       |
| Native TCP events                         | WRP p.91: native clients receive changes made at the console. WRP p.28: `/*b~` events "are formatted exactly as the binary/native interface"                                                                                                     | Probably carries the same `val` changes. Unverified                                          |

**The prior WIP followed this route.** Branch `add-cc-support` of the module (commit `294b188`, 2025-12-29,
`src/handlers/cc-handler.ts:21-24,207-218`) matched `/$ctl/user/U<n>/<c>/(enc|bu|bd)/val`:

- 127 meant press and 0 meant release.
- An encoder value above 0 meant right and below 0 meant left. That guess is likely wrong if `enc/val` is the
  absolute 0..127 value of WRP p.131.
- It sent the presses to Companion through the Satellite API.
- Its other regexes contain literal `1\.\.4`, so they never match.

### 2.4 Writing colour, LED and label

- **Plain Sets.**
  - `name`: string, 16 chars max.
  - `col`: int 1..12.
  - `led`: int 0..1.
  - All are documented as settable (WRP p.76–77). `$fname` is read-only.
- **Node Sets.** A node Set `,s "led=1,col=5"` is answered with `OK` or an error string on `<node>*` or `/*`
  (WRP p.20–22). The CC/UL tool uses this form and checks for `OK` (CC/UL `src/wing.js:125-130`).
- **Colour index offset: risk.**
  - The Probe found that for strip colour, `col` ascii is one more than its int: `,i 0` reads back as `"1"`
    (Probe item 10).
  - The handoff lists "Set Scribble Light Color is probably off by one" as an open check
    (`.scratch/handoff-2026-12-02.md`, Open items 1).
  - The surface sends the index 1..12 as `,i` (`src/wing/protocol.ts:116-129`, `src/wing/connection.ts:119-122`).
    It may show the next colour.
  - Sending the ascii string (`,s "5"`) avoids the question, because numeric text is accepted (Probe item 4).
    Verify on the console.
- **Out-of-range values are clamped.** For example, `col 99` gives the top colour (Probe item 4).
- **One `led`/`col` pair per column.** WRP labels it "LED 1" per column node. The sources do not say what it lights
  physically: one LED or both buttons, the LCD strip, or something else.
- **No RGB values.** The 12-colour palette has no RGB values in WRP or the Schema. The RGB table in
  `src/wing/protocol.ts:116-129` is an approximation.
- **Update 2026-12-06: 18 colours.** The WING Edit colour picker for custom controls shows 18 colours, a 6 × 3
  grid numbered row by row (`col` 1–6 top, 7–12 middle, 13–18 bottom). Snapshot values confirm the order (`col` 9
  red, `col` 13 lime). `PALETTE` in `src/wing/palette.ts` holds RGB values sampled from the picker; console check
  C5 confirms them. The `1..12` ranges elsewhere in this document are what the sources said at the time.

### 2.5 Subscription, keep-alive and size rules

- **One OSC Subscription, given to the last requestor.** It must be renewed within 10 s (WRP p.14, p.28).
  - `/*S` gets single-typed events and `/*s` gets triplets. `/*b~` gets native binary events.
  - `/%<port>/*S` sends events to another port, but it is still the one Subscription (p.28).
- **Probe results:**
  - `/*S` gets no reply and no initial dump.
  - The old holder gets no notice.
  - Changes at the console send the path and its `$` twin.
  - OSC Sets from clients reach the holder only as `$` twins, and not reliably.
  - Fader moves make about 100 events/s.
  - (Probe items 1–3.)
- **No bundles.** The UDP packet limit is 32 kB (WRP p.17, p.21). WRP states no send-rate limit.
- **Native TCP limits.** Up to 16 clients, shared with WING Edit and other apps. A connection idle for 10 s is
  closed (WRP p.14, p.82). libwing re-sends the `0xdf 0xd1` keep-alive every 7 s (libwing `SPEC.md`
  "Keep-Alive").

### 2.6 Coexistence with the Wing module

- **The module holds the Subscription.** It sends `/*S` every 9 s (`src/handlers/connection-handler.ts:23,116,189`
  on `main`).
- **The meters branch adds a native connection.** Branch `feat/meters`, not yet on `main`, opens one native TCP
  connection for meters. It reads and discards the console's TCP data
  (`.claude/worktrees/meters-integration/src/handlers/meter-handler.ts:124`;
  `.scratch/meters/spec.md:73`).
  - If WRP p.91 holds, that connection is already receiving console change events today.
  - A second native connection from the surface uses one more of the 16 slots.
- **A surface plugin and a connection module run as separate processes, with no data channel between them.**
  - #19 raised the same trade-off: wait for surface modules, or forward data between modules, or use Satellite
    ([elliotmatson 2025-10-25](https://github.com/bitfocus/companion-module-behringer-wing/issues/19#issuecomment-3446747204)).
  - The surface API has no such channel: API 1.1.3 `context.d.ts` and `plugin.d.ts` expose only
    surface↔host calls.
- **Options:**
  1. **Native events in the surface (preferred).** No conflict with the module's `/*S`. Needs a small native
     client: escape and channel framing (WRP p.83), tokens (WRP p.84), and an id → path map.
     - For `val`, which is not in the static propmap, resolve the id at runtime. Navigate to the button node
       and ask for its definition (token `0xdd`; the response holds `hash.l` and the name, WRP p.84).
     - The meter code on `feat/meters` (`src/meters/protocol.ts`) already does the escape framing.
  2. **Surface holds `/*S`, opt-in, and the module connection is off.** This is how the current attempt works.
     The module loses all feedback and variables, so it is only acceptable as a documented exclusive mode.
  3. **The module forwards events**, for example with `/%port/*S` to a local port that both read. This couples
     two separately installed plugins, and #19 already rejected it ("I don't like forwarding data around between
     modules").
  4. **The module does it all through Satellite.** This is the old plan on branch `add-cc-support`. Companion's
     surface plugin API supersedes it.

### 2.7 The community tool (CC/UL), what it really does

CC/UL does the reverse of this project. It mirrors the WING's Custom Control _assignments_ onto a Stream Deck and
then runs each function itself.

- It reads `mode`, `name`, `$fname` and the mode fields of each button (`src/wing.js:90-106`).
- On a Stream Deck press it carries out the function with OSC. For example, it toggles the target mute
  (`src/wing.js:173-275`).
- It never reads WING button presses.
- It uses one-shot UDP Gets and Sets with a 500 ms timeout (`src/wing.js:59-88`) and polls
  (`src/index.js:228-295`). It never sends `/*S`, so it does not disturb the module's Subscription.
- It discovers consoles with `WING?` to UDP 2222 (`src/discovery.js:16-41`; WRP p.14).
- On the Compact it treats `U<n>` banks as `bu` only (`src/wing.js:91-93`). This agrees with WRP fn 67–69.

It is useful as primary evidence of console behaviour for Gets, node Sets that answer `OK`, and Compact paths. It
is not evidence for press detection.

### 2.8 Companion surface plugin API

Installed version is 1.1.3. `latest` is 1.4.1. The README maps base 1.2 to Companion 4.3, 1.3 to 5.0, and 1.4 to
5.1 (API 1.4.1 `README.md`).

- **Plugin** (`SurfacePlugin<TInfo>`, API 1.1.3 `plugin.d.ts:8-57`).
  - It has `init`, `destroy` and `openSurface(surfaceId, pluginInfo, context)`, which returns
    `{ surface, registerProps }`.
  - It has one discovery style. `detection` (the plugin finds devices and emits `surfacesAdded`/`surfacesRemoved`,
    `detection.d.ts`) or **`remote`** (`remote.d.ts:21-53`):
    - `configFields` for the connection, such as the IP.
    - `checkConfigMatchesExpression`.
    - `startConnections` / `stopConnections`.
    - `rejectSurface`.
    - Events: `surfacesConnected` (with `deviceHandle`), `connectionsFound` (UI suggestions) and
      `connectionsForgotten`.
  - The bitfocus network Stream Deck plugin uses the same remote pattern
    ([`companion-surface-elgato-stream-deck/src/remote.ts`](https://github.com/bitfocus/companion-surface-elgato-stream-deck/blob/HEAD/src/remote.ts)).
    It ref-counts connections by address and emits `surfacesConnected` with a fresh `deviceHandle` per connect.
- **Register props** (`types.d.ts:48-76`).
  - `surfaceLayout.controls` maps a control id to `{row, column, stylePreset?}`. `stylePresets.default` is
    required.
  - A preset requests `text`, `textStyle`, `colors: 'hex'|'rgb'` or a `bitmap` (`surface-layout.d.ts:16-82`).
  - Other props: `brightness`, `transferVariables`, `pincodeMap`, `location`, `configFields`.
  - 1.2+ adds `canChangePage` (API 1.4.1 `types.d.ts:82`).
- **Instance** (`instance.d.ts:4-74`).
  - `init`, `close`, `updateConfig`, `ready`, `setBrightness`, `blank`, `showStatus`.
  - `draw(signal, {controlId, color?, text?, image?})`.
  - 1.2+ adds `pageNumber` to draw props, and 1.4.1 adds `pressed` (API 1.4.1 `types.d.ts:95,114`).
- **Input** (`context.d.ts:6-56`).
  - `keyDownById`, `keyUpById`, `keyDownUpById`, `rotateLeftById`/`rotateRightById`, `changePage`,
    `sendVariableValue`, `disconnect`.
  - 1.4 adds `rotateById(id, delta)` and the capabilities `supportsLeds` and `supportsNonSquareButtons` (API
    1.4.1 `context.d.ts:11,66`).
- **Manifest.** `runtime.apiVersion` is overwritten at build time from the installed base version
  (`node_modules/@companion-module/tools/scripts/lib/build-util.js:88`). The `0.0.0` in source is harmless.

---

## 3. The existing attempt (`companion-surface-behringer-wing`)

> **Historical.** This section describes the first attempt as it stood on 2026-12-03. That code was replaced; files
> it cites, such as `src/instance.ts` and `src/server/*`, no longer exist. Line references here do not match the
> current source. The current design is in the README.

### What it gets right

- **The remote plugin model.**
  - IP config field, `checkConfigMatchesExpression`, ref-counted connections per address, `connectionsFound`
    from discovery, and `surfacesConnected` once the console answers `/?` (`src/remote.ts:38-158`).
  - This matches the API and the bitfocus Stream Deck plugin.
- **Discovery and identity.**
  - `/?` on 2223 works. The console answers on `/*` with `WING,<ip>,<name>,<model>,<serial>,<fw>` (Probe
    item 9; parser at `src/wing/protocol.ts:29-40`).
  - The `/?` keep-alive every 3 s with a 10 s loss timeout fits WRP p.14 (`src/wing/connection.ts:7-9,82-85`).
- **Correct write paths and limits.** `name` is cut to 16 chars, `col` and `led` are per column, and a burst
  limiter avoids floods (`src/wing/protocol.ts:76-81,95-102`; `src/wing/connection.ts:10-12`).
- **Ownership of layers.** Only configured layers are written, and the docs warn that labels are saved in shows
  and snapshots (`src/instance.ts:168-170,192-194`; `companion/HELP.md:19`).
- **Restore with a cap.** It restores console-side changes at most 3 times (`src/instance.ts:245-289`). This
  covers snapshot recalls, which send events because they are console-side changes (Probe item 3).
- **Style preset.** `{ text: true, colors: 'hex' }`, with no bitmap (`src/surface-schema.ts:31-40`).

### What is wrong or missing

1. **Press detection listens for a value that does not exist.**
   - `OscStatePressSource` takes any `$`-prefixed button field as a press (`src/input.ts:31-46`). No such field
     is documented or in the Schema (§2.1).
   - The real signal, `…/bu|bd/val` in MIDI push mode, is dropped as "Unhandled" (`src/instance.ts:250-264`).
   - The simulator copies the invented `$state` (`tools/wing-sim.mjs:8-9`).
2. **The surface never sets a MIDI mode** (and `ch`/`cc`), so even a correct listener would see nothing.
3. **It takes the module's Subscription.** It sends `/*S` every 8 s (`src/wing/connection.ts:170-177,200-201`).
   With the Wing module running, each takes the Subscription from the other (WRP p.28; Probe §5).
   - `companion/HELP.md:35` understates this ("may interfere").
   - `rejectSurface` keeps the connection, and with it the `/*S` renewals, running (`src/remote.ts:123-125`).
4. **No Compact support** (the maintainer's console).
   - The regexes accept only numeric layers (`src/wing/protocol.ts:86-90`).
   - The layout is `1..16` × `bu`/`bd` (`src/surface-schema.ts:42-50`).
   - On a Compact `bd` is "not valid" and the physical buttons are `U1..U4`/`MM`/`D1..D4` (WRP p.76–77
     fn 67–69).
   - The model is read but used only for the product name (`src/wing/protocol.ts:42-46`).
5. **No encoders.** `enc` is not in the layout (`src/surface-schema.ts:44`). On Full and Rack the 4 encoders per
   layer are half the point.
6. **The colour index may be off by one** (§2.4): `,i` 1..12 versus the probed `,i 0 → "1"`.
7. **Risky defaults.**
   - It owns layers 1–16 by default (`src/instance.ts:47-52`). The first connect overwrites every label in the
     show.
   - `blank()` writes empty names to all owned layers (`src/instance.ts:140-149`), which wipes labels whenever
     Companion blanks the surface.
8. **Layout size.** The layout has 32 rows × 4 columns (`src/surface-schema.ts:31-53`). How Companion maps a
   32-row surface onto a page grid is not established here; see Q8.
   - Two alternatives:
     - Emit one surface per WING layer from the same connection, which #19 proposed
       ([3444912448](https://github.com/bitfocus/companion-module-behringer-wing/issues/19#issuecomment-3444912448)).
     - Follow `/$ctl/user/sel` with `canChangePage`.
9. **Base pinned to `^1.1.3`.** It lacks `rotateById`, `pressed`, `pageNumber` and `canChangePage` (§2.8).
10. **The build does not compile.** Leftover Videohub code in `src/server/*` is imported by nothing, but
    `tsconfig.build.json` includes it. `tsc -p tsconfig.build.json --noEmit` fails: TS6133 at
    `src/server/console.ts:103` (2 errors). The stale `dist/server` remains.
11. **The existing notes are partly wrong** (`docs/wing-user-buttons.md`):
    - They list `gpio/{1..4}` as `bu + bd`, but it is `bu` only (line 63; Schema 31253…).
    - They call `apiVersion 0.0.0` a problem, but it is filled at build (line 87).
    - They give 1.4.0 as latest, but it is 1.4.1 (line 86).
    - §5 "State of the scaffold" (line 123) is out of date.
    - Route A (line 19) watches `led`, but the observed signal is `val`.

### Unknown (not settled by any source)

- Do native TCP clients receive `val` press events, and with what id?
- Do the 1..16 layer buttons, `bd`, and Full/Rack encoders behave like Compact U1 `bu`?
- Does a press overwrite the configured `val` (the MIDI value to send), and is that saved in the show?
- What do `led` and `col` light physically? Does the console drive the LED itself in MIDI modes, and does a
  remote `led` Set override it?
- The colour index offset, and the palette's RGB values.
- Does writing `enc/val` re-centre an encoder so that relative turns can be read?
- Do events arrive only for the visible layer (`sel`), or for every layer?

---

## 4. Open questions

- **Q1.** Native events: does a native connection on 2222, with no subscription, receive `/$ctl/user/…/val` on
  press while the Wing module holds `/*S`?
- **Q2.** Is `val` reported for every button family (`1..16/bu|bd`, `U/MM/D`, `user/user`, `daw`, `gpio`) and for
  `enc` in `MIDICC`?
- **Q3.** Does `MIDICCP` also send real MIDI out on DIN/USB (WRP p.130 suggests it does)? Does that matter if the
  user chooses an unused channel?
- **Q4.** Push versus toggle: in `MIDICCT`, does `val` alternate between 0 and the configured value? This would
  allow latch buttons.
- **Q5.** `col` Set: does `,i 5` show palette entry 5 or 6? Does `,s "5"` show 5?
- **Q6.** What does `led` light? With `led` = 1 and a MIDI mode set, does the console also light the LED on press?
  **Answered (2026-12-07, WING Compact FW 3.1.1, DCA bank column 1 upper button):** in `MIDICCP` the button's
  LED shows `val` and the column's `led` is ignored: `val` 127 with `led` 0 is lit; `val` 0 with `led` 0 or 1 is
  off. With native events the WING reports `val` only when it changes: after the plugin wrote `val` 127, the
  next press sent nothing and only its release (`0`) arrived. The plugin now lights a button with `val` 126 and
  leaves it at 0 when unlit, so a press (127) is always a change (`BUTTON_LIT_VALUE` in `src/events/decoder.ts`).
  Still to check: that 126 lights the LED like 127.
- **Q7.** Do Sets to `name`, `col`, `led` or `mode` on a non-visible layer work, and does the LCD refresh when that
  layer is shown?
- **Q8.** How does Companion map a 32-row (or 48-row with encoders) surface onto its pages? Is one surface per
  layer better?
- **Q9.** Rack model string and `rackmode` = `CC`. Compact `cscmode` = `USER` versus `dcacc`: which bank is live
  when?

## 5. Console checklist (WING Compact, FW 3.1.1, 192.168.1.10; Full or Rack where noted)

Prepare first: an unused MIDI channel, a scratch show or snapshot, and the Wing module connection disabled for C1.
Then enabled for C2.

- [ ] **C1. Press event over OSC.**
  - Set `/$ctl/user/U1/1/bu/mode` to `MIDICCP`, `ch` 16, `cc` 1.
  - Subscribe with `/*S` (`tools/wing-probe.mjs`), then press and release U1/1.
  - Expect `…/bu/val` 127 then 0. Record any other paths too (`led`, `$`-paths).
- [ ] **C2. Coexistence.**
  - Enable the Wing module (it holds `/*S`).
  - Open a native TCP connection to 2222 (handshake `0xdf 0xd1`, keep-alive under 10 s), then press U1/1.
  - Do native events arrive? Note the node id, and resolve it with a `0xdd` definition request.
  - Confirm that the module still gets its events.
- [ ] **C3. Other banks** (Compact): which physical button is U1/1, U2/1, U3/1, U4/1? The surface assumes
      U1 and U2 are the top and bottom 4 of the left set, U3 and U4 of the right set (`src/wing/compact.ts`). Does
      `/$ctl/cfg/cscmode` switch the 16 buttons between U, D and MM banks? Then repeat C1 for `D1/1`, `MM/1` and `/$ctl/user/1/1/bu` with `cscmode` and
      `dcacc` set each way. Which bank do the physical buttons drive?
- [ ] **C4. Toggle mode:** set `MIDICCT` and press twice. Record the `val` sequence. Then Get `…/bu/val`: did the
      press change the stored value?
- [ ] **C5. Colour:** Set `/$ctl/user/U1/1/col ,i 1`, then `,i 12`, then `,s "1"`. Record which colours show and
      what the Get returns (all three args).
- [x] **C6. LED:** Set `led` 0 and then 1 with a MIDI mode set. What lights? Does a press change it? Is an event
      sent? The LED shows `val`; `led` is ignored (see Q6).
- [ ] **C7. Label:** Set `bu/name` to 16 chars, then to `|ABC`. Check the LCD. Check that `$fname` is unchanged.
- [ ] **C8. Snapshot:** save, change a name over OSC, and recall. Is a `name` event pushed? (This is the
      restore path.)
- [ ] **C9. Non-visible layer:** with `sel` on another layer, Set a name or colour there and press a button there.
      Do events arrive?
- [ ] **C10 (Full/Rack). Encoder:** set `enc/mode` to `MIDICC` and turn the encoder slowly and then fast. Record
      the `enc/val` events. Set `enc/val` to 64 and turn again: does it continue from 64?
- [ ] **C11 (Full). Bottom buttons:** test `bd` on a 1..16 layer, `user/user/1/bu`, and `gpio/1/bu` in a MIDI mode.
- [ ] **C12. Model strings:** record the `/?` reply on a Full and on a Rack.
