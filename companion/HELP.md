# Behringer WING custom controls

Use the user buttons (and on the WING and WING Rack, the user encoders) of a Behringer WING as Companion buttons.
Companion's button text is shown on the WING's custom control display, and the button colour lights the column.

Needs Companion 5.1 or later.

## Setup

1. In **Surfaces → Remote**, add a Behringer WING connection with the console's IP address. Consoles on the same
   network are also listed for you to add, with the console type set and the first layer chosen.
2. Set **Console** to the type of console: WING, WING Rack or WING Compact. The grid in Companion follows this
   setting. If the console reports another type, the plugin logs an error, writes nothing to it, opens no
   surface and does not hold its OSC subscription (or native connection), so the Wing module can still use it.
3. Choose the layers to give to Companion:
   - WING and WING Rack: type them in **Layers**. Use layer numbers 1–16 and ranges such as `1-4`, separated
     by commas or spaces, for example `1-4, 9`. The default is `1`. Parts that are not a layer or a range
     (`17`, `abc`, `4-1`) are skipped, and the plugin logs one warning that names them.
   - WING Compact: under **Views to use**, tick **User (U1–U4)**, **DCA (D1–D4)** and **Main/Matrix (MM)**.

   Other layers keep their own custom controls. If no layer is chosen, the plugin logs a warning and claims
   nothing.

4. Set **First page**, the Companion page of the first layer, for example `10`. The layers are sorted by number: the lowest
   goes on that page, the next on the page after, and so on. `9, 1-4` with page 10 puts layer 1 on page 10,
   layer 4 on page 13 and layer 9 on page 14. On a Compact the order is User, DCA, Main/Matrix.
5. The console appears as one surface. In **Surfaces**, open its settings and **allow page changes**: the
   surface then follows the layer selected on the WING to its page. Without that it stays on one page and
   logs a warning.

Each setting has a **?** hint that explains it. The settings you rarely need are hidden: tick **Show advanced
settings** to see **Receive presses via**, **MIDI channel**, **Restore when closed**, **OSC port** and **Native
port** (Native port only when presses are received via Native TCP).

## The grid

Each chosen layer has its own Companion page: the n-th layer, in number order, is on page (first page + n − 1). The grid on
that page depends on **Console**.

### WING and WING Rack

One layer is 4 columns × 3 rows. Row 0 is the 4 encoders (`enc-1` … `enc-4`), row 1 the upper buttons (`bu-1` …
`bu-4`), row 2 the lower buttons (`bd-1` … `bd-4`).

```
WING / WING Rack: one layer (e.g. Layer 3) → Companion 4 × 3 grid

 ┌────────┬────────┬────────┬────────┐
 │ enc 1  │ enc 2  │ enc 3  │ enc 4  │  →  row 0   enc-1 … enc-4
 ├────────┴────────┴────────┴────────┤
 │        LCD (names, colours)       │
 ├────────┬────────┬────────┬────────┤
 │ bu 1   │ bu 2   │ bu 3   │ bu 4   │  →  row 1   bu-1 … bu-4
 │ bd 1   │ bd 2   │ bd 3   │ bd 4   │  →  row 2   bd-1 … bd-4
 └────────┴────────┴────────┴────────┘
```

The drawing of the console side (encoders above the display, upper and lower buttons below it) is not yet checked
on a WING or WING Rack (console checks C10 and C11).

### WING Compact

The 16 buttons are two vertical sets of 8. In **USER** mode, the buttons of a bank are numbered left to right,
then top to bottom, so each bank fills two rows across both sets: U1 is the top two rows, U2 the next two, and so
on. Choose the Companion grid with **Button grid** (shown when **Console** is WING Compact):

```
On the console      8 wide × 2 high (default)
 left    right
 U1/1    U1/2        row 0: U1/1 U1/2 U1/3 U1/4 U2/1 U2/2 U2/3 U2/4
 U1/3    U1/4        row 1: U3/1 U3/2 U3/3 U3/4 U4/1 U4/2 U4/3 U4/4
 U2/1    U2/2
 U2/3    U2/4       4 × 4                 2 wide × 8 high
 U3/1    U3/2        row 0: U1/1 … U1/4    as on the console:
 U3/3    U3/4        row 1: U2/1 … U2/4    column 0 = left set,
 U4/1    U4/2        row 2: U3/1 … U3/4    column 1 = right set
 U4/3    U4/4        row 3: U4/1 … U4/4
```

- **DCA** mode: D1 … D4 sit where U1 … U4 sit.
- **MAIN** mode: MM uses only the top two rows (where U1 sits).

Which bank sits on which Compact button is an assumption that has not been checked on a console yet (console
check C3).

### Pages are not interchangeable between console types

The same Companion cell is a different control on a WING and on a Compact, so a page made for one type does not
fit the other:

```
 cell              WING / WING Rack   WING Compact (8 × 2)
 row 0, col 0      enc 1 (turn)       U1/1
 row 1, col 0      bu 1               U3/1
 row 2, col 0      bd 1               (none)
 row 0, cols 4–7   (none)             U2/1 … U2/4
```

## What it changes on the console

- WING and WING Rack: a control of a chosen layer is taken over only while its Companion button is used. A
  button is empty when its text is blank and its colour is black: an empty slot, a new untouched button or a
  page button. An empty button leaves the WING control alone, so it keeps the engineer's function.
  - When a button gets used, the plugin records the control's settings, then takes it over.
  - When a button is emptied (deleted, or its text cleared and colour set to black), the control gets its
    recorded settings back at once, even with **Restore when closed** off. The next takeover records the
    settings again, so the engineer's latest version is what comes back.
  - A layer is taken over once its page has been drawn, which happens when the layer is shown on the WING.

  Companion tells the plugin only the text and colour of a button, not whether it has actions. So:
  - A button with actions but blank text and a black colour counts as empty. The WING control is not taken
    over, and pressing it does not run the actions. Give the button some text or a colour.
  - The same goes for an encoder: give it text or a colour, or its rotate actions never run.
  - A Companion page button (page up, page down, page number) placed on a WING slot does nothing. It is drawn
    with blank text and black, so the control stays with the engineer. Use the WING's layer selection to
    change pages instead.

- WING Compact: every button of a used view is taken over, whether its Companion button is used or not.
- A control that is taken over is switched to **MIDI CC (push)** (buttons) or **MIDI CC** (encoders) on the
  **MIDI channel** (16 by default). This is how the WING reports a press over the network. The buttons also
  send real MIDI on that channel, so pick a channel nothing listens to.
- The names of the controls taken over, and the colour and LED of their columns, are overwritten.
- These settings are part of the WING show. A snapshot recall can undo them; the surface notices within
  10 seconds and claims the buttons again.
- With **Restore when closed** on (the default), the original modes, names and colours of the
  controls taken over are written back when the connection is removed or Companion shuts down cleanly. After a
  crash they are not.
- The WING has one colour and LED per column, not per button. The colour of the upper button is used if it is
  taken over, else that of the lower button, else that of the encoder. When none of them is taken over, the
  column keeps its own colour and LED. Black turns the LED off.

## Receiving presses

Choose with **Receive presses via** (under **Show advanced settings**).

- **OSC Subscription (exclusive)**: reliable. The WING allows only one OSC subscriber, so **disable the
  Behringer Wing module's connection to the same console**, or both will miss events.
- **Native TCP (experimental)**: uses the WING's native protocol (port 2222) and can run alongside the Wing
  module. It is not yet verified on a real console.

## Known limits

- Encoder turns are read from MIDI CC values and are unverified on hardware.
- The 12 WING colours have no published RGB values, so colour matching is approximate.
