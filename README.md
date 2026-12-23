# companion-surface-behringer-wing

See [HELP.md](./companion/HELP.md) and [LICENSE](./LICENSE)

## Getting started

Executing a `yarn` command should perform all necessary steps to develop the module, if it does not then follow the steps below.

The module can be built once with `yarn build`. This should be enough to get the module to be loadable by companion.

While developing the module, by using `yarn dev` the compiler will be run in watch mode to recompile the files on change.

`yarn test` runs the unit tests and the integration tests. Most of those use a WING simulated in memory (`src/__tests__/simulated-wing.ts`), some a small fake WING on UDP (`src/__tests__/fake-wing.ts`). `yarn typecheck` checks the types, including the tests.

## Trying it with a fake WING

`tools/fake-wing-web.ts` is a fake console with a web page that draws its custom control section. Click the buttons, scroll or drag the encoders, and watch the labels, colours and LEDs the surface writes. It needs Node 24 or later (it runs TypeScript directly) and prints only its URL, plus errors.

```sh
node tools/fake-wing-web.ts --model wing-compact   # or ngc-full, wing-rack
# options: --port 2223 (OSC) --http 8080 (web page) --host 127.0.0.1
#          --snapshot show.snap (start with its custom controls) --serial S0001 (for two fakes side by side)
```

Open the printed URL (default http://127.0.0.1:8080/). In Companion, add a remote surface connection for this plugin with:

- Console: the `--model` you passed (`wing-compact` = WING Compact, `ngc-full` = WING, `wing-rack` = WING Rack)
- IP address: `127.0.0.1`
- Layers (WING or WING Rack): type for example `1-2`, with First page for the first layer
- Compact: give User mode its First page and Last page (pages 1–99; Last page `0` = up to page 99). Only USER mode is used; in DCA and MAIN mode the buttons keep their own console functions and Companion does nothing. Switching back to USER on the console goes to the last used page; Companion page changes stay inside the range (tick Wrap around to go round). By default the surface starts on the WING page, where only the two page buttons are Companion's: press the right one to reach the first Companion page
- Optional: Sets, a block of pages per part of a show with an optional name, for example `Opener 11-15, Headliner 21-25, 31-35`. Unnamed sets are labelled `SET 3` and so on; the set menu lists them by name: on the Compact as home, on the WING and WING Rack on the Home layer
- Tick **Show advanced settings**, then:
  - Receive presses via: OSC Subscription
  - OSC port: `2223`, or the `--port` you passed

On the Compact, the page draws the 16 buttons in two columns of 8, laid out as checked on a WING Compact. The USER, DCA and MAIN tabs change the console's custom control view (`/$ctl/cfg/cscmode`), which decides which banks the buttons drive. The plugin uses USER only: in DCA and MAIN the buttons keep the console's own functions.

The page shows "Subscription holder: yes" once the surface has connected; presses go nowhere before that. Closing the connection restores the original labels, which the page shows too. `tools/fake-wing.ts` is a simpler fake driven from the terminal: type `help` for its commands.

## Design

See [docs/research-custom-control-surface.md](./docs/research-custom-control-surface.md) for the protocol research this is built on.

- `src/remote.ts`: one remote connection per console, announced as one surface. A Save that changes only live settings applies them without a reconnect.
- `src/config.ts`: the connection and surface settings, how they are read, and the setup check (`setupProblems`).
- `src/surface.ts`: the surface Companion opens: passes Companion's draws to the console and the console's presses to Companion.
- `src/navigator/`: where the surface is. `navigator.ts` holds the current set and handles the page buttons. `pages.ts` keeps the surface on the page of the layer the WING shows (on the Compact, USER mode). `ranges.ts` says which pages each layer has. `set-menu.ts` draws the set menu.
- `src/grid.ts`: where each WING control sits on the Companion grid.
- `src/console.ts`: one console's connection: the layer it shows, the decoder, and passing presses on.
- `src/ownership/`: control ownership. `ownership.ts` claims the controls Companion or the plugin draws, writes their columns, takes back what the engineer or a snapshot recall changed, and says where each press goes. `claims.ts` puts controls in MIDI CC mode one at a time and records and restores their originals. `warning.ts` keeps the 6 s warnings (COMPANION, SETUP?, PAGE LOCK?) and the take-back log lines. WING and Rack claim only the controls whose Companion button is used; the Compact claims every button of USER mode on its Companion pages, or only the used ones with Take over only used buttons.
- `src/events/`: where presses come from. `osc-subscription.ts` holds `/*S` (exclusive with the Wing module). `native/` uses the native TCP protocol (the default). `decoder.ts` turns `…/val` changes into presses and turns.
- `src/wing/`: `link.ts` is the one way to and from the console ([docs/adr/0001-one-wing-link.md](./docs/adr/0001-one-wing-link.md)), over the OSC client and an adapter (`osc-adapter.ts`). Also discovery, banks per model and the colour palette.

Not yet verified on a real console: see the checklist in the research doc (§5). [docs/emulator-request-cc-buttons.md](./docs/emulator-request-cc-buttons.md) is a brief for extending the Wing module's emulator, so the surface can be tested end to end.
