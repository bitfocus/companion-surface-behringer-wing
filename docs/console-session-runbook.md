# Console session runbook (WING Compact)

A checklist for one session at the WING Compact (FW 3.1.1, 192.168.1.10). It answers the checks that block the
release: **C1** (with repeated presses), **C3** and **C2/Q1**. If time allows, it also does **C9**, **C5** and
**C13**.
The check definitions are in `docs/research-custom-control-surface.md` §5.

C10, C11 and C12 need a WING or WING Rack. They are not part of this session.

Only a person runs this session. Agents do not connect to the console.

## Before you start

1. **Build.** If the packaged `.tgz` from release ticket 06 is ready, import it on Companion's **Modules** page,
   so that you test the build that will ship. If it is not ready, use a dev build (`yarn build`) and write down the
   commit you tested.
2. **Companion 5.1 or later.** Set the log level to **debug**. The plugin writes these log lines:
   - `down <path>` and `up <path>` for each press and release it decodes (`#onValue` in `src/console.ts`).
   - `The console shows <view>` when the view on the console changes (`#readActiveView` in `src/console.ts`).
   - `Starting native event source` and `Resolved <path> to <id>` (debug level) from the native source
     (`src/events/native/index.ts`).
3. **An OSC tool** that can send a Get (an address with no arguments) to UDP 2223 and show the reply, for
   example `tools/wing-probe.mjs` in the `companion-module-behringer-wing` repo. In this runbook, "Get `X`" means:
   send `X` with this tool and write down the reply.
4. **The console.** Save the current show or a snapshot, so that you can go back to it. MIDI channel 16 must be
   unused, because claimed buttons also send real MIDI.
5. **The surface connection.** In **Surfaces → Remote**, add a Behringer WING connection:

   | Setting                                     | Value                                  |
   | ------------------------------------------- | -------------------------------------- |
   | Console                                     | `WING Compact`                         |
   | IP address                                  | `192.168.1.10`                         |
   | Use User mode, First page, Last page        | on, `10`, `10`                         |
   | Use DCA mode, First page, Last page         | on, `11`, `11`                         |
   | Use Main/Matrix mode, First page, Last page | on, `12`, `12`                         |
   | Sets                                        | empty                                  |
   | Wrap around                                 | on (C3 step 7 expects it to wrap)      |
   | Start on the WING's own buttons             | off                                    |
   | Button grid                                 | `2 wide (as on the console)`           |
   | Page buttons                                | `None` (C3 needs all 16 buttons)       |
   | Show advanced settings                      | on                                     |
   | Receive presses via                         | changes per check, see the table below |
   | MIDI channel                                | `16`                                   |
   | Restore when closed                         | on                                     |
   | Take over only used buttons                 | off                                    |

   Each mode has one page (first page = last page), so the pages below are fixed: U = 10, D = 11, MM = 12.

   **Receive presses via**, **MIDI channel**, **Restore when closed** and **Take over only used buttons** are shown
   only when **Show advanced settings** is ticked.

   On a WING or WING Rack, there are no modes: type the layers in **Layers** instead, for example `1-3`, and set
   **First page** to `10` (layer 1 = page 10, layer 2 = page 11, layer 3 = page 12).

   In **Surfaces**, open the surface settings and tick **Follows the layer selected on the WING**.

   Changing **Receive presses via** (between checks) restarts the connection: the controls are given back and taken
   over again, and the setup check runs again.

6. **Labels.** On pages 10, 11 and 12, give each Companion button a short text, for example `U-b1` … `U-b16` on
   page 10. The text is written to the WING LCD, so you can see which button is which.

| Check | Receive presses via            | Behringer Wing module connection |
| ----- | ------------------------------ | -------------------------------- |
| C1    | `OSC Subscription (exclusive)` | disabled                         |
| C3    | `OSC Subscription (exclusive)` | disabled                         |
| C9    | `OSC Subscription (exclusive)` | disabled                         |
| C5    | `OSC Subscription (exclusive)` | disabled                         |
| C13   | `OSC Subscription (exclusive)` | disabled                         |
| C2/Q1 | `Native TCP`                   | enabled, connected to the WING   |

Do C1, C3, C9, C5 and C13 first. Do C2 last, because it needs a different setup.

## C1: press over OSC, and repeated presses

Setup: OSC Subscription, Wing module disabled. Set the console's custom control mode to USER.

1. Wait for the log line `Claimed … controls on MIDI channel 16`.
2. Get `/$ctl/user/U1/1/bu/mode`. Expect `MIDICCP`.
3. Get `/$ctl/user/U1/1/bu/val`. Expect `0` for a black button and `126` for a coloured one: a button's LED
   shows its `val`, and the plugin lights it with 126.
4. Press and release the physical button that shows `U1/1` (in the assumed layout, the top button of the left
   set).
5. Write down the log lines (`down …` / `up …` and the path), and whether the Companion button reacted.
6. Get `/$ctl/user/U1/1/bu/val`. Write down the value.
7. Do steps 4 to 6 two more times, on the same button. You then have three presses.

Record: for each of the three presses, the log lines, whether Companion reacted, and the `val` after the press.
Also write down any other path in the log for that button.

Expected: each press gives `down /$ctl/user/U1/1/bu/val` and then `up /$ctl/user/U1/1/bu/val`. `val` reads `0`
after a release for a black button, and `126` again (after Companion redraws it) for a coloured one, whose LED
is lit again.

Also record what the `val` event carries on press and on release. Holding a Compact page button (ticket 16)
assumes that press is `val` 127 and release is `val` 0, as the fake WING sends them; a hold takes effect 0.6 s
after the press unless the release came first. If the release does not come as its own event, every press
becomes a hold: change `#onInput` in `src/surface.ts` and the decoder in `src/events/decoder.ts`.

If the result is different:

| Result                                              | What to change                                                                                                                                                                                                                   |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The event comes on another path or value            | `parseValPath` in `src/wing/banks.ts`, and `ControlInputDecoder.decode` in `src/events/decoder.ts`.                                                                                                                              |
| No event at all                                     | The design does not work, so the release stops.                                                                                                                                                                                  |
| A coloured button's LED is off or dim at `val` 126  | Light with 127 instead (`BUTTON_LIT_VALUE` in `src/events/decoder.ts`). Then a press of a lit button sends no `127`, only its release: count a lone `0` on a lit button as a press and release in `#onValue` (`src/console.ts`). |
| Only every second press of a coloured button reacts | The WING does not set `val` to 127 on press when it was 126: see the row above.                                                                                                                                                  |

## C3: Compact bank to physical button, and `cscmode` views

Setup: as for C1.

1. Set the custom control mode on the console to **USER**. Get `/$ctl/cfg/cscmode` and write down the reply.
   Check that the log shows `The console shows U` and that Companion goes to page 10.
2. Press the top button of the left set. Write down the path in the `down …` log line. Expect `U1/1`.
3. Do step 2 again for the top button of the right set (expect `U1/2`), the 2nd button of the left set (expect
   `U1/3`) and the 3rd button of the left set (expect `U2/1`).
4. Check that the LCD labels match the Companion grid (`U-b1` at the top left, and so on).
5. Set the mode to **DCA**. Do steps 1 to 4 again: expect `D`, page 11, and paths `D1`…`D4`.
6. Set the mode to **MAIN**. Do steps 1 to 4 again: expect `MM`, page 12, and paths with `MM`. Write down which
   buttons do something, because `MM` has only 4 buttons.
7. Paging (optional). Set **Last page** of User mode to `11`. Set the mode to **USER**, and in Companion go to
   the next page: expect page 11. Go to the next page again: expect page 10 (it wraps). Set the mode to **DCA**
   and back to **USER**: expect page 10 again, the page last used in User mode. Then set **Last page** back to
   `10`.
8. Get `/$ctl/cfg/dcacc` and write down the reply. Set it the other way (`0` or `1`), and do steps 1 and 2
   again. Write down which bank the buttons now drive. Then set it back.

Record: for each mode, the `cscmode` reply, the page Companion goes to, and the path of each of the four buttons
from steps 2 and 3. Also the `dcacc` value and its effect.

Expected (the assumption in `src/wing/compact.ts`, from the user's description of the console, not yet
confirmed): within a bank the buttons are numbered left to right, then top to bottom, so each bank fills two rows
across both sets:

```
 left   right
 U1/1   U1/2      bank 1 (rows 0–1)
 U1/3   U1/4
 U2/1   U2/2      bank 2 (rows 2–3)
 U2/3   U2/4
 U3/1   U3/2      bank 3 (rows 4–5)
 U3/3   U3/4
 U4/1   U4/2      bank 4 (rows 6–7)
 U4/3   U4/4
```

`cscmode` USER/DCA/MAIN selects U/D/MM. In MAIN mode only the top two rows do something.

If the result is different:

| Result                                                          | What to change                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The buttons are in other positions                              | `compactPhysicalPosition` and its inverse `compactBankColumn` in `src/wing/compact.ts`, and the layout comment at the top of that file. In `companion/HELP.md`, the "WING Compact" drawing under "The grid", the DCA and MAIN bullets, and the comparison table.                                                                                                  |
| `cscmode` does not switch the banks (for example, `dcacc` does) | `COMPACT_VIEWS` and `compactViewForMode` in `src/wing/banks.ts`. The view polling in `#readActiveView` (`COMPACT_MODE_PATH`) in `src/console.ts`. The Compact mode checkboxes (`VIEW_CHECKBOXES`, **Use User mode** and so on) in `src/config.ts`. In `companion/HELP.md`, the "Setup" step about **Modes to use** and the DCA and MAIN bullets under "The grid". |

## C9 (optional): labels on a view that is not shown

Setup: as for C1.

1. Set the console's mode to **USER**.
2. In Companion, change the text of one button on page 11 (the D view), for example to `NEW`.
3. Set the console's mode to **DCA**. Look at the LCD.
4. Do the same with a button colour on page 11.

Record: whether the LCD shows the new label and colour right away when you switch to DCA.

If the result is different: the LCD does not refresh when the view changes, so the plugin must write the labels
again when the view changes. Change the `viewChanged` path: `#readActiveView` in `src/console.ts`, and the
column writes in `#writeColumn`.

## C5 (optional): the 18 colours

The 18 `col` values are the colours of the WING Edit colour picker (a 6 × 3 grid), in another order (see the results). The RGB values in `PALETTE` in `src/wing/palette.ts` were sampled from a
screenshot, so they are approximate. This check confirms the order and the colours on the real console.

Setup: as for C1.

1. On page 10, give Companion buttons the background colours in `PALETTE`. Use the exact RGB value of each entry,
   so that each button maps to its own `col`. Use one button per column, because there is only one colour per
   column. If page 10 has fewer than 18 columns, do the colours in rounds: record each round before the next.
2. For each column, write down the colour that the console shows. Take a photo if you can.
3. Get `/$ctl/user/U1/1/col` and write down the reply.
4. On the WING (or in WING Edit), open the colour picker of a column the plugin coloured. Confirm that the picker
   highlights the colour with the same position (row by row) as the `col` that the plugin wrote.
5. Set one of the coloured Companion buttons to black (no colour). The plugin turns that column's `led` off and
   writes `col` 18 (light grey). Look at the button's number box and name on the Compact's display: confirm that
   they look neutral, like the entries of controls that nobody has set.

Record: for each `col` 1..18, the colour on the console, and whether it matches the name and RGB in `PALETTE`.
Whether the picker position matches the `col` written. And whether `col` 18 looks neutral with the LED off.

If the result is different: change the `rgb` values (or the order) in `PALETTE` in `src/wing/palette.ts`. If the
index is off by one, change how `#writeColumn` in `src/console.ts` writes `col`. Also update the "Known limits"
bullet about colours in `companion/HELP.md`. If `col` 18 does not look neutral with `led` off, change the index
that black maps to (`NEUTRAL_INDEX` in `src/wing/palette.ts`) to the entry that does.

## C13 (optional): special characters in names

Setup: as for C1. Set the console's mode to **USER**. Do not change the text of the Companion button on page 10
that is at `U1/1` during this check. If you change it, the plugin writes its own name to the button again.

The tool must send the name as a UTF-8 string. A name has at most 16 characters (`MAX_NAME_LENGTH` in
`src/wing/banks.ts`), so the characters are in two names.

1. Send `/$ctl/user/U1/1/bu/name` with the string `◀ ▶ ← → « »`.
2. Look at the LCD above the button that shows `U1/1`. Take a photo if you can.
3. Get `/$ctl/user/U1/1/bu/name`. Write down the reply, and its bytes if the tool shows them.
4. Do steps 1 to 3 again with the string `ä é < >`.

Record: for each of the ten characters `◀ ▶ ← → « » ä é < >`, what the LCD shows (the character, another
character, a box, or nothing). Also the reply of each Get, and whether it is the same as the string you sent.

If the result is different:

| Result                                          | What to change                                                                                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The arrows (`◀ ▶` or `← →`) show correctly      | The page-button labels (`pageButtonDisplay` in `src/wing/display.ts`: `< PAGE 2`, `PAGE 4 >`, `< WING`, `WING >`, `SET n >` or a set name, `USER >`) can use the arrows.                    |
| Some characters do not show, or the Get differs | `toWingName` in `src/wing/display.ts` must replace those characters with ones that the WING can show (for example `ä` to `a`). Add the characters to "Known limits" in `companion/HELP.md`. |
| Only plain ASCII shows                          | Keep the ASCII page-button labels. `toWingName` must replace all characters that are not ASCII.                                                                                             |

## C2/Q1: native TCP events alongside the Wing module

Setup: enable the Behringer Wing module connection to `192.168.1.10`, and check that it is connected. Move a fader
on the console and check that the Wing module shows the new value: this shows that the module holds the `/*S`
subscription. In the
surface connection, set **Receive presses via** to `Native TCP`. Keep **Native port** at
`2222`.

1. Check the log for `Starting native event source`, `Connected`, and (at debug level) `Resolved
/$ctl/user/U1/1/bu/val to …`.
2. Press and release the button that shows `U1/1`. Write down the `down` / `up` log lines.
3. Do step 2 again two more times.
4. In the Wing module, change something that sends feedback (for example, move a fader on the console). Check
   that the Wing module still gets its events, so it still holds the `/*S` subscription.
5. Wait for 1 minute without input. Check that the native connection stays up (no `Disconnected` line).

Record: whether `Resolved …` lines come; whether presses arrive and with what path; whether the Wing module
still works; whether the connection stays up.

If the result is different:

| Result                                | What to change                                                                                                                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| It works                              | Remove "experimental" from the `eventSource` field in `src/config.ts` and from "Receiving presses" in `companion/HELP.md`. Think about making `native` the default (`DEFAULT_CONNECTION_CONFIG.eventSource` in `src/config.ts`). |
| Events come in another form           | Fix `src/events/native/` (`framing.ts`, `tokens.ts`, `resolver.ts`). The assumptions are listed in the comment at the top of `src/events/native/index.ts`.                                                                       |
| No events without a subscription      | Remove the `native` choice from the `eventSource` field in `src/config.ts` and remove the native source. Keep the note in `companion/HELP.md` that the OSC Subscription and the Wing module cannot run together.                 |
| The connection drops after about 10 s | The keep-alive is wrong: `KEEP_ALIVE_INTERVAL` and the keep-alive in `src/events/native/index.ts` (assumption 4).                                                                                                                |

## After the session

1. Delete the surface connection. After about 1 second, with **Restore when closed** on, the plugin writes back
   the original modes, names and colours. Check two buttons on the console.
2. If anything looks wrong, load the show or snapshot that you saved.
3. Enable the Wing module connection again, if you disabled it.

## Results

| Check                        | Result (pass / differs / not done)                                                             | What you saw                                                                                                                                                                                                                                                                                                                                                                                                                          | Follow-up area if it differs                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| C1                           |                                                                                                |                                                                                                                                                                                                                                                                                                                                                                                                                                       | `parseValPath` (`src/wing/banks.ts`), `src/events/decoder.ts`, HELP "Receiving presses"  |
| C1 ×3                        | pass (2026-12-08, WING Compact FW 3.1.1, native events, dev build of 2b46f4d)                  | Retest with lit = `val` 126. 126 lights the button orange like 127. Every press of a lit button arrives (127 on press, 0 on release), and the plugin writes 126 again ~15 ms after the release. Side by side, a button lit with 127 lost every second press: a press of a lit 127 button sends only a `0`. On 12-07 the LED looked off at 126 only because the colour never reached the console (stale `dist/`, then a page mismatch) | `BUTTON_LIT_VALUE` (`src/events/decoder.ts`), `#writeVal`/`#onValue` in `src/console.ts` |
| C6                           | pass (2026-12-07), refined 2026-12-08                                                          | DCA bank column 1 upper button, `MIDICCP`: `val` 127 + `led` 0 lit; `val` 0 + `led` 0 off; `val` 0 + `led` 1 off. The LED shows `val`; `led` is ignored. Refined: the light has three states. Dark = the button has no function; white = it has a function (`val` 0 in MIDI CC mode); orange = active (`val` 126 or 127, or held). In `MIDICCT` (toggle) a press latches orange/white                                                 | `#writeColumn` (`src/console.ts`)                                                        |
| C3 U                         | pass (2026-12-08, WING Compact FW 3.1.1, native events, dev build of 2b46f4d)                  | Matches `src/wing/compact.ts`: top-left `U1/1`, top-right `U1/2`, right 2nd row `U1/4`, left 3rd row `U2/1`, left 5th row `U3/1`. LCD labels matched the Companion grid                                                                                                                                                                                                                                                               | `compactPhysicalPosition` (`src/wing/compact.ts`), HELP "The grid"                       |
| C3 D                         | pass, then dropped (2026-12-08, WING Compact FW 3.1.1, native events, dev build of 2b46f4d)    | Label for `D1/2` appeared top-right, as for USER. Presses not captured. The maintainer dropped DCA mode: the Compact supports USER only                                                                                                                                                                                                                                                                                               | `COMPACT_VIEWS`, `compactViewForMode` (`src/wing/banks.ts`), HELP "Setup"                |
| C3 MM                        | differs, then dropped (2026-12-08, WING Compact FW 3.1.1, native events, dev build of 2b46f4d) | In MAIN mode buttons 1–4 (rows 1–2) are the console's own four mains; `MM/1`–`MM/4` are buttons 5–8 (rows 3–4), in the usual order. Presses `MM/1` and `MM/2` arrived (127/0). The maintainer dropped MAIN mode: the Compact supports USER only                                                                                                                                                                                       | `COMPACT_VIEWS`, `compactViewForMode` (`src/wing/banks.ts`), HELP "Setup"                |
| C3 `dcacc`                   | not done                                                                                       | Not needed: DCA mode dropped                                                                                                                                                                                                                                                                                                                                                                                                          | `#readActiveView` (`src/console.ts`), `src/config.ts`, HELP "Setup"                      |
| C2/Q1                        | pass (2026-12-07, WING Compact FW 3.1.1)                                                       | Wing module connected: native connected at once, presses fired, still up after 1 min idle, Wing module kept following the faders. No `Resolved …` line in the log excerpt (debug level)                                                                                                                                                                                                                                               | `src/events/native/`, `eventSource` in `src/config.ts`, HELP "Receiving presses"         |
| C9                           |                                                                                                |                                                                                                                                                                                                                                                                                                                                                                                                                                       | `#readActiveView` (`src/console.ts`), `#writeColumn` (`src/ownership/ownership.ts`)      |
| C5                           | differs (2026-12-24, WING Compact FW 3.1.1, plain OSC writes)                                  | The 18 colours are those of the picker, but numbered in another order: 1 grey blue, 2 medium blue, 3 dark blue, 4 turquoise, 5 green, 6 olive green, 7 yellow, 8 brown, 9 red, 10 coral, 11 magenta, 12 purple, 13 orange, 14 light blue, 15 salmon, 16 teal, 17 dark grey, 18 light grey (looks white). Retest with the plugin (2026-12-24, build of 44fc23c): green, red, yellow and magenta showed as intended                     | `PALETTE` (`src/wing/palette.ts`)                                                        |
| C13                          | differs (2026-12-24, WING Compact FW 3.1.1, plain OSC writes)                                  | Only ASCII shows; `< > &` show. Every other character is left out and the rest stays: `Gäste` shows `Gste`. A Get returns the text as sent, cut at 16 bytes (not characters), even inside a character                                                                                                                                                                                                                                 | `toWingName` spells such letters out (`src/wing/display.ts`)                             |
| Held `val`                   | pass (2026-12-24, WING Compact FW 3.1.1, plain OSC Gets)                                       | A held button reads `val` 127 for the whole hold (13 s) and 0 once released. A normal and a quick tap both last about 65 ms, with about 65 ms between quick taps                                                                                                                                                                                                                                                                      | `#confirmHeld` (`src/console.ts`), `HELD_ECHO_WINDOW_MS` (`src/wing/link.ts`)            |
| Settings kept                | pass (2026-12-24, WING Compact FW 3.1.1, Ethernet, build of 44fc23c)                           | All settings of the 16 USER buttons were the same before and after: connect and disconnect; 12 quick page changes; two snapshot recalls while Companion used buttons, one of them with a button held; a short and a long network interruption                                                                                                                                                                                         | `src/ownership/ownership.ts`                                                             |
| Press and release            | pass (2026-12-24, WING Compact FW 3.1.1, Ethernet, build of 44fc23c)                           | 21 presses, including 10 fast taps and a 19.4 s hold, each had one matching release                                                                                                                                                                                                                                                                                                                                                   | `src/console.ts`                                                                         |
| Snapshot recall, button held | pass (2026-12-24, WING Compact FW 3.1.1, Ethernet, build of 44fc23c)                           | The recall releases the held button; the next taps work                                                                                                                                                                                                                                                                                                                                                                               | `src/console.ts`, `src/ownership/ownership.ts`                                           |
| Cable out                    | pass (2026-12-24, WING Compact FW 3.1.1, Ethernet, build of 44fc23c)                           | Out for about 3 s: the connection held. Out for about 30 s: the plugin reconnected by itself, and the owner saw buttons respond within 5 s of plugging in. Presses made while unplugged were not delivered. No warning appeared                                                                                                                                                                                                       | `src/console.ts`, `src/wing/link.ts`                                                     |
| Warning label                | differs (2026-12-24, WING Compact FW 3.1.1, Ethernet, build of 44fc23c)                        | The label `COMPANION` was cut off on the display. The warning now reads `IN USE`; the owner approved the word on the desk                                                                                                                                                                                                                                                                                                             | `src/ownership/warning.ts`                                                               |
| Console restart              | not done                                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                       | `src/console.ts`                                                                         |
| WING full size, WING Rack    | not done                                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                       | `src/wing/`                                                                              |

Also write down: the date, the build you tested (`.tgz` version or commit), the Companion version and the console
firmware.
