# Behringer WING custom controls

Use the user buttons (and on the WING and WING Rack, the user encoders) of a Behringer WING as Companion buttons.
Companion's button text is shown on the WING's custom control display, and the button colour lights the column.

Needs Companion 5.1 or later.

## Setup

1. In **Surfaces → Remote**, add a Behringer WING connection with the console's IP address. Consoles on the same
   network are also listed for you to add, with the console type set and the first layer ticked.
2. Set **Console** to the type of console: WING, WING Rack or WING Compact. The grid in Companion follows this
   setting. If the console reports another type, the plugin logs an error, writes nothing to it and opens no
   surface.
3. Under **Layers to use**, tick the layers to give to Companion:
   - WING and WING Rack: **Layer 1** to **Layer 16**.
   - WING Compact: **User (U1–U4)**, **DCA (D1–D4)** and **Main/Matrix (MM)**.

   Layers that are not ticked keep their own custom controls. If nothing is ticked, the plugin logs a warning
   and claims nothing.

4. Set **Companion page of the first layer**, for example `10`. The first ticked layer goes on that page, the
   next ticked layer on the page after, and so on. Layers 1–4 and 9 ticked with page 10 put layer 1 on page 10,
   layer 4 on page 13 and layer 9 on page 14. On a Compact the order is User, DCA, Main/Matrix.
5. The console appears as one surface. In **Surfaces**, open its settings and **allow page changes**: the
   surface then follows the layer selected on the WING to its page. Without that it stays on one page and
   logs a warning.

## The grid

- **WING and WING Rack:** 4 columns × 3 rows. Row 0 is the 4 encoders, row 1 the upper buttons, row 2 the lower
  buttons.
- **WING Compact:** the 16 buttons (two vertical sets of 8). Choose the grid in the connection settings (shown when **Console** is WING Compact):
  - **8 wide × 2 high** (default): the left set of 8 is the top row, the right set the bottom row.
  - **4 × 4**: each bank of 4 is a row.
  - **2 wide × 8 high**: as on the console.
- Which tree bank drives which Compact button (U1 = top 4 of the left set, U2 = bottom 4, U3 and U4 on the right)
  is an assumption that has not been checked on a console yet.

## What it changes on the console

- Every button in a used bank is switched to **MIDI CC (push)** on the chosen MIDI channel (16 by default), and
  every encoder to **MIDI CC**. This is how the WING reports a press over the network. The buttons also send
  real MIDI on that channel, so pick a channel nothing listens to.
- Button names, the column colour and the column LED are overwritten.
- These settings are part of the WING show. A snapshot recall can undo them; the surface notices within
  10 seconds and claims the buttons again.
- With **Restore the original button settings** on (the default), the original modes, names and colours are
  written back when the connection is removed or Companion shuts down cleanly. After a crash they are not.
- The WING has one colour and LED per column, not per button: the upper button's colour is used.
  Black turns the LED off.

## Receiving presses

- **OSC Subscription (exclusive)**: reliable. The WING allows only one OSC subscriber, so **disable the
  Behringer Wing module's connection to the same console**, or both will miss events.
- **Native TCP (experimental)**: uses the WING's native protocol (port 2222) and can run alongside the Wing
  module. It is not yet verified on a real console.

## Known limits

- Encoder turns are read from MIDI CC values and are unverified on hardware.
- The 12 WING colours have no published RGB values, so colour matching is approximate.
