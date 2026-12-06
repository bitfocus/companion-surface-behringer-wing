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
     (`17`, `abc`, `4-1`) are skipped, with a warning for each (see "When the layers, acts or home page are set up wrong").
   - WING Compact: under **Modes to use**, tick **Use User mode** (on by default), **Use DCA mode** and **Use
     Main/Matrix mode**. Every button of a used mode belongs to Companion.

   Other layers and modes keep their own custom controls. If none is chosen, the plugin logs a warning and claims
   nothing.

4. Choose the Companion pages:
   - WING and WING Rack: set **First page**, the Companion page of the first layer, for example `10`. The layers
     are sorted by number: the lowest goes on that page, the next on the page after, and so on. `9, 1-4` with
     page 10 puts layer 1 on page 10, layer 4 on page 13 and layer 9 on page 14. To change the layers' pages
     during a show, type **Acts** instead (see "Acts on the WING and WING Rack" below); **First page** is then
     hidden.
   - WING Compact: each used mode has its own **First page** and **Last page** (`0` = up to page 99). See "Pages on
     the WING Compact" below. To start on the console's own buttons, see "The WING page on the WING Compact".
     **Acts** gives User mode a different block of pages for each part of a show; see "Acts and the home page on
     the WING Compact".
   - Optional: a **Home page** to go home to, and on the WING and WING Rack a **Home layer** that shows it. See
     "The home page on the WING and WING Rack" and "Acts and the home page on the WING Compact" below.
5. The console appears as one surface. In **Surfaces**, open its settings and **allow page changes**: the
   surface then follows the layer or mode selected on the WING to its page. Without that it stays on one page
   and logs a warning, and the console shows **PAGE LOCK?** on column 1 of the layer shown (button 1 on the WING
   Compact) in red with its LED blinking for 6 seconds, once per connection start or **Save**, like **SETUP?**
   (see "When the layers, acts or home page are set up wrong").

Each setting has a **?** hint that explains it. The settings you rarely need are hidden: tick **Show advanced
settings** to see **Receive presses via**, **MIDI channel**, **Restore when closed**, **Take over only used
buttons** (WING Compact only), **OSC port** and **Native port** (Native port only when presses are received via
Native TCP).

If **Save** does nothing, the connection was added with an earlier version of the plugin and has no value for a
setting added since (Companion does not fill those in). Those settings stay at their defaults, and the plugin
logs a warning that names them. Remove the connection in **Surfaces → Remote** and add it again.

## Pages

### WING and WING Rack

Each chosen layer has its own Companion page: the n-th layer, in number order, is on page (first page + n − 1).
The surface is locked to that page: if the page is changed in Companion, the surface goes back to it.

### Acts on the WING and WING Rack

**Acts** gives the layers a different set of pages for each part of a show. Type one block of Companion pages
per act, for example `11-15, 21-25, 31-35`. The chosen layers show the pages of the current act: the n-th layer,
in number order, shows the act's n-th page. With layers `1-4, 9` and the act `21-25`, layer 1 shows page 21,
layer 4 page 24 and layer 9 page 25.

- **Entering an act:** when Companion moves the surface to a page of an act (a button with "Surface: Set to
  page" for this surface, a trigger, or another surface), that act becomes current, and the plugin selects the
  layer that shows that page on the WING. Page 23 in the act `21-25` selects the third chosen layer.
- **Other pages:** a page outside every act is pulled back to the selected layer's page in the current act.
- **At start:** the first act is current.
- **Short and long acts:** in an act with fewer pages than chosen layers, the extra layers are not taken over:
  they keep the engineer's own custom controls until an act gives them a page. In an act with more pages than
  layers, the extra pages cannot be reached from the WING.
- A part that is not a page or a range (`abc`, `25-21`), and an act that overlaps an earlier one, is skipped,
  with a warning (see "When the layers, acts or home page are set up wrong").
- A change to **Acts** applies at once, without a reconnect, and starts again from the first act.
- With **Acts** empty, **First page** is used as before. Any text in **Acts** hides **First page**, even text
  that is not an act: then **First page** is still used, with a warning. Clear **Acts** to see it again.
- Companion has pages 1–99. Pages past 99 cannot be used: such an act is skipped, and a layer whose page
  would be past 99 gets no page, with a warning.

Example: layers `1-3`, Acts `11-13, 21-23`. In Companion, a button on page 13 with "Surface: Set to page" →
this surface → page 21 goes to the second act: the WING switches to layer 1, and the surface shows page 21.
Selecting layer 2 on the WING then shows page 22.

### The home page on the WING and WING Rack

The **Home page** is a normal Companion page that you design: typically one button per act, each with
"Surface: Set to page" → this surface → the act's first page. The **Home layer** is the WING layer that shows
it, for example `16`.

- **Selecting the Home layer** on the WING shows the home page. The other chosen layers show the current act (or
  their page from **First page**, without acts).
- **At start** the surface goes to the home page, and the WING is switched to the Home layer. After a network
  drop it stays where it was.
- **Going home from Companion:** when Companion moves the surface to the home page, the plugin selects the Home
  layer. Going from home into an act selects the act's matching layer, as above. The act you came from stays
  current, so selecting one of the other layers on the WING goes back into it.
- The Home layer must not be one of the **Layers**. If it is, it is used as the Home layer only, with a warning.
- Without a Home layer, the home page has no layer to show it on the WING or WING Rack: it is pulled back like
  any other page outside the acts.
- Home page and Acts work on their own: a home page without acts gives a page to go home to, and acts without a
  home page can be switched by buttons or triggers.

Example: layers `1-3`, Acts `21-23, 31-33`, **Home page** `10`, **Home layer** `16`. Make page 10 in Companion
with a button `ACT 1` (Surface: Set to page → this surface → page 21) and a button `ACT 2` (→ page 31). The
connection starts with layer 16 selected and page 10 on it. Press `ACT 2` on the WING: the WING switches to
layer 1, which shows page 31. A Companion button on page 31 that sets the surface to page 10 goes home again.

### Pages on the WING Compact

Each used mode has a range of Companion pages, from its **First page** to its **Last page**. The defaults are
User on pages 11–15, DCA from page 2 and Main/Matrix from page 3, these two up to page 99, Companion's last.

- When the mode is switched on the WING, the surface goes to the page last used in that mode. After a start,
  that is the mode's first page.
- A page change made in Companion (an action, a trigger or a click) stays while it is inside the range. Past
  the last page, the surface goes back to the last page; before the first page, to the first page. With
  **Wrap around** ticked, it goes round instead: past the last page to the first, before the first to the last.
- With **Last page** `0` there is no limit: you can page forward freely, but not before the first page.
- Ranges may overlap. The page decides what is drawn; the WING's mode decides which banks (U, D or MM) the
  buttons drive.

Example: User on pages 1–3, DCA from page 10 with no limit. Switch to USER: page 1. Go to the next page in
Companion: page 2. Switch to DCA: page 10. Switch back to USER: page 2.

### Holding a page button on the WING Compact

**Hold a page button** (next to **Wrap around**) sets what happens when a page button is held for 0.6 s:

- **Jump to the first / last page** (default): holding the left button goes to the mode's first page, or to the
  WING page if **Start on the WING's own buttons** is ticked. Holding the right button goes to the last page;
  without a **Last page** it does nothing.
- **Jump by N pages**: goes **Pages per jump** pages back or forward (5 by default). It stops at the first page
  (or the WING page) and at the last page, even with **Wrap around**. Without a last page, it goes the full N
  pages forward.
- **Nothing**: a held button steps one page, as a short press does.

A short press steps one page at once. A hold replaces that step when 0.6 s is reached, without waiting for the
release, and counts from the page the press started on. The label does not change during the hold, and the
button's light is on while it is held. A page button with no label ignores holds too. A change to the setting
applies at once, without a reconnect.

### The WING page on the WING Compact

Tick **Start on the WING's own buttons** (shown when **Console** is WING Compact, on by default) to give each
used mode a **WING page** before its first Companion page. On the WING page every button keeps the engineer's
own function. Only the two page buttons are taken over, so you can go on to the Companion pages.

- The connection starts on the WING page. The first visit to a mode also lands on its WING page; after that,
  switching the mode goes to the page last used in it, which may be the WING page.
- On the WING page the right page button shows `PAGE 1 >`. The left one is empty, unless **Wrap around** is
  ticked and the mode has a **Last page**: then it shows `< PAGE n` and goes to the last page. On the first
  Companion page the left page button shows `< WING`. Companion's page numbers stay as they are; the WING page
  has no number.
- With **Wrap around**, the WING page is part of the round: past the last page is the WING page, and before the
  WING page is the last page. Without a last page, the left button goes nowhere on the WING page. Without
  **Wrap around**, the WING page is where paging back stops.
- While a mode is on its WING page, Companion stays on the mode's first page. Its drawing is not shown on the
  WING, presses go to the WING's own functions, and the plugin does not take changed buttons back. A page change
  made in Companion always goes to a Companion page, so it leaves the WING page.
- Going to the WING page gives every taken-over button its own settings back, except the page buttons. Going
  on to a Companion page takes them over again: all of them, or only the used ones with **Take over only used
  buttons**.
- With **Page buttons** None there is no way on or off the WING page from the console, so the setting does
  nothing.
- Ticking or unticking it applies at once, without a reconnect.

### Acts and the home page on the WING Compact

On the WING Compact, **Acts** and **Home page** apply to **User mode** only. DCA and Main/Matrix keep their own
**First page** and **Last page** in every act. Acts need **Use User mode** ticked.

- **Acts:** type one block of Companion pages per act, for example `21-23, 31-33`. User mode pages through the
  current act: the act's pages replace User mode's **First page** and **Last page**, which are hidden while
  **Acts** is set. Everything else works as before: the page buttons, **Wrap around**, **Hold a page button**,
  **Take over only used buttons** and the WING page. With **Start on the WING's own buttons**, each act has its
  own WING page before its first page.
- **Entering an act:** when Companion moves the surface to a page of an act while User mode is shown, that act
  becomes current and the surface stays on that page. A page outside every act is pulled back into the current
  act, as with **Wrap around** above. At start the first act is current.
- **The home page** comes before the act's first page (and before its WING page). The connection starts there,
  in User mode. After a network drop it stays where it was. The home page is never pulled back.
- **Page buttons in an act:** the page numbers count within the act: `PAGE 1` is the act's first page. A short
  press never goes home, so a show cannot end up there by accident. Back from the act's first page goes to its WING
  page. Back on the WING page does nothing, or goes to the act's last page with **Wrap around** ticked.
- **Going home from the console:** hold the left button for 0.6 s on the act's WING page. This is the only way home
  from the console, whatever **Hold a page button** is set to. There the left button is labelled `HOLD HOME`; its
  light comes on only while it is held. Without **Start on the WING's own buttons**, hold the left button on the
  act's first page instead.
- **Page buttons on the home page:** the right button goes back to the act you came from, on the page you left,
  labelled `ACT n >` (n is the act's place in **Acts**, from 1). The left button goes nowhere: no label, no
  light.
- **Holding a page button:** everywhere except where it goes home, holding the left button works as without a
  home page: to the first page (or the WING page), or N pages back. Holding the right button works as before.
- **A home page without acts:** the same, with User mode's pages as the act. On the home page the right button,
  labelled `USER >`, goes back to the page you left.
- **Acts without a home page:** User mode pages through the current act; switch acts with Companion buttons or
  triggers that set the surface's page.

Example: **Acts** `21-23, 31-33`, **Home page** `10`, **Start on the WING's own buttons** ticked. The connection
starts on page 10, and the page buttons show nothing and `ACT 1 >`. The right button goes to act 1's WING page
(`HOLD HOME`, `PAGE 1 >`), then to page 21. A Companion button on page 10 that sets the surface to page 31 goes
into act 2; paging back from page 31 goes to act 2's WING page. Holding the left button there goes home, where
the right button shows `ACT 2 >`.

### When the layers, acts or home page are set up wrong

The plugin checks the settings for these problems:

- an act that overlaps another act (the later one is ignored)
- an act that contains the home page (that page is the home page, not a page of the act)
- a part of **Acts** that is not a page or a range, such as `abc` or `25-21` (it is ignored)
- a **Home layer** that is also in **Layers** (it is used as the Home layer only)
- a **Home layer** without a **Home page** (the layer keeps its own custom controls)
- a **Home page** without a **Home layer** on a WING or WING Rack (it is pulled back like any page outside the
  acts)
- **Acts** on a WING Compact with **Use User mode** off (the acts are ignored)
- a part of **Layers** that is not a layer 1–16 or a range, such as `17` or `1000` (it is skipped)

Each problem gets one line in Companion's log, saying what is wrong and what the plugin does instead, for
example `Act "21-25" overlaps act 11-25, so it is ignored.` The console shows it too: for 6 seconds, column 1 of
the layer the WING shows (button 1 on the WING Compact) shows **SETUP?** in red with its LED blinking, then the
normal labels come back. If Companion does not use that control (on the WING page, or with **Take over only
used buttons**), it is taken over for the 6 seconds and given back afterwards. **Write button text as WING
labels** and **Write button colours to the WING** work as for the take-back warning (see "What it changes on the
console").

The check runs when the connection starts and after each **Save** that changes these settings, not after a
network drop.

## The grid

The grid on each page depends on **Console**.

### Where the grid sits on a page: Offset in grid

Companion has two settings for every surface: **Horizontal Offset in grid** and **Vertical Offset in grid**
(**Surfaces**, then the settings of the WING surface). They move the WING's grid on the Companion page. The
offset applies to every page the surface shows.

Example: your pages are 8 × 8 and the Compact uses the 2 wide grid. To put the WING's buttons in
columns 1–2 (counting from 0), set **Horizontal Offset in grid** to `1`.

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
on.

Two of the buttons can flip pages (see "Page buttons on the WING Compact" below). They are not on the Companion
grid. Choose them with **Page buttons**, and the grid with **Button grid** (both shown when **Console** is WING
Compact). With **Page buttons** Top (the default), the grid has 14 buttons:

```
On the console      2 wide × 7 high (default)    7 wide × 2 high: each set is a row
 left    right
 < PAGE  PAGE >      (page buttons, not on the grid)
 U1/3    U1/4        row 0: U1/3 U1/4              row 0: U1/3 U2/1 U2/3 U3/1 U3/3 U4/1 U4/3
 U2/1    U2/2        row 1: U2/1 U2/2              row 1: U1/4 U2/2 U2/4 U3/2 U3/4 U4/2 U4/4
 U2/3    U2/4        row 2: U2/3 U2/4
 U3/1    U3/2        row 3: U3/1 U3/2
 U3/3    U3/4        row 4: U3/3 U3/4
 U4/1    U4/2        row 5: U4/1 U4/2
 U4/3    U4/4        row 6: U4/3 U4/4
```

With **Page buttons** Bottom, the bottom row of the console (U4/3, U4/4) holds the page buttons instead, and the
grid starts with U1/1 U1/2 (2 wide) or U1/1 U1/3 … (7 wide) and ends with U4/1 U4/2. There are no gaps either way.

With **Page buttons** None, all 16 buttons are on the grid:

```
2 wide × 8 high                  8 wide × 2 high
 as on the console:               row 0: U1/1 U1/2 U1/3 U1/4 U2/1 U2/2 U2/3 U2/4
 column 0 = left set,             row 1: U3/1 U3/2 U3/3 U3/4 U4/1 U4/2 U4/3 U4/4
 column 1 = right set
```

The 2 wide grid is the default because a Companion page then looks like the buttons in front of the engineer.

- **DCA** mode: D1 … D4 sit where U1 … U4 sit.
- **MAIN** mode: MM uses only the top two rows (where U1 sits).

Which bank sits on which Compact button is an assumption that has not been checked on a console yet (console
check C3).

### Page buttons on the WING Compact

With **Page buttons** Top or Bottom, the plugin uses the top or the bottom button of each set to flip pages
itself, without any setup in Companion:

- The left button goes to the previous page, the right button to the next page, within the pages of the shown
  mode (see "Pages on the WING Compact"). They stop at the first and last page: on the mode's first page the
  previous button goes nowhere, and on its last page (if one is set) the next button goes nowhere. A page change
  made in Companion past the first or last page is not wrapped either: the surface goes back to that page.
- To go round instead, tick **Wrap around** (shown when **Console** is WING Compact, off by default): past the
  last page is the first, before the first page is the last. Without a last page, the previous button still
  stops at the first page. The setting applies at once, without a reconnect.
- Presses on them are not passed to Companion.
- Their WING labels show the page each button goes to, counted from the mode's first page (page 1). On the
  mode's page 3, they show `< PAGE 2` and `PAGE 4 >`. With a last page they wrap: on page 1 of 5 the left button
  shows `< PAGE 5`, and on page 5 the right button shows `PAGE 1 >`. A button that goes nowhere (the left button
  on the first page without a last page, or a button at the first or last page with **Wrap around** unticked)
  has an empty label. Pressing it does nothing. The labels change on every page change, also one made in
  Companion. A button that goes to a page has light grey (WING colour 18).
- Their LEDs are off. A page button's LED lights only while you hold it down, and goes off when you let go. A
  button that goes nowhere stays off, even while pressed.
- In **MAIN** mode only the top two rows exist. With Top (the default), MM/1 and MM/2 are the page buttons too,
  so every mode can flip its pages from the WING, and MM/3 and MM/4 are Companion's. With Bottom there are no
  page buttons in MAIN mode: all four MM buttons are Companion's, and the page changes only from Companion.
- Page changes must be allowed for the surface (Setup, step 5).

### Pages are not interchangeable between console types

The same Companion cell is a different control on a WING and on a Compact, so a page made for one type does not
fit the other:

```
 cell              WING / WING Rack   WING Compact (2 × 7, the default)
 row 0, col 0      enc 1 (turn)       U1/1
 row 1, col 0      bu 1               U1/3
 row 2, col 0      bd 1               U2/1
 row 0, col 3      enc 4 (turn)       (none)
```

## What it changes on the console

- WING and WING Rack: a control of a chosen layer is taken over only while its Companion button is used. A
  button is empty when its text is blank and its colour is black: an empty slot, a new untouched button or a
  page button. An empty button leaves the WING control alone, so it keeps the engineer's function.
  - When a button gets used, the plugin records the control's settings, then takes it over.
  - When a button is emptied (deleted, or its text cleared and colour set to black), the control gets its
    recorded settings back at once, even with **Restore when closed** off. The next takeover records the
    settings again, so the engineer's latest version is what comes back.
  - When the surface starts, it goes through every chosen layer's page once, so Companion draws them all, and
    takes over their used controls. A layer does not have to be shown on the WING first.

  Companion tells the plugin only the text and colour of a button, not whether it has actions. So:
  - A button with actions but blank text and a black colour counts as empty. The WING control is not taken
    over, and pressing it does not run the actions. Give the button some text or a colour.
  - The same goes for an encoder: give it text or a colour, or its rotate actions never run.
  - A Companion page button (page up, page down, page number) placed on a WING slot does nothing. It is drawn
    with blank text and black, so the control stays with the engineer. Use the WING's layer selection to
    change pages instead.

- WING Compact: every button of a used mode is taken over, whether its Companion button is used or not.
  To take over only the buttons Companion uses, tick **Take over only used buttons** (under **Show advanced
  settings**, off by default). It applies to all used modes (User, DCA, Main/Matrix), and then the Compact works
  like the WING above:
  - An empty Companion button leaves its WING button alone, so it keeps the engineer's function, and its presses
    do not reach Companion.
  - Adding a button takes it over at once; emptying one gives back its recorded settings at once.
  - Used and empty go by the page shown: when the page changes, the buttons empty on the new page get their own
    function back, and the used ones are taken over.
  - The page buttons (with **Page buttons** Top or Bottom) are always taken over and labelled by the plugin,
    even on a page where Companion has nothing in those places. With None, no button is reserved.
  - A mode not shown on the WING is taken over when it is shown, not before.
  - Ticking or unticking it applies at once, without a reconnect.
- A control that is taken over is switched to **MIDI CC (push)** (buttons) or **MIDI CC** (encoders) on the
  **MIDI channel** (16 by default). This is how the WING reports a press over the network. The buttons also
  send real MIDI on that channel, so pick a channel nothing listens to.
- The names of the controls taken over, and the colour and LED of their columns, are overwritten, unless you turn off **Write button text as WING labels** or **Write button colours to the WING** in the surface settings.
- These settings are part of the WING show. A snapshot recall can undo them; the surface takes the buttons
  back at once (see below). It also checks every 10 seconds, in case the WING did not report a change.
- When a control taken over is changed on the WING (by an engineer or a snapshot recall), Companion takes it
  back at once and shows why on the console: for 6 seconds the control's name is **COMPANION**, its column is
  red and the column's LED blinks. The WING has no blink setting, so the plugin switches the LED on and off
  itself, twice a second. Then Companion's label and colour come back. With **Write button text as WING labels**
  or **Write button colours to the WING** off, the warning still shows, but afterwards the label or colour goes
  back to what the WING showed before it, not to Companion's. The change is kept as the control's
  original, so it comes back when the button is emptied or the connection closes; the warning itself is never
  kept. If the control is emptied or the connection closes during the warning, the blinking stops at once.
- Companion's log gets one line per control taken back, for example "Layer 3, column 1, upper button was changed
  on the WING; Companion took it back". A snapshot recall that changes many controls at once logs one summary
  line instead. Companion's own buttons show no warning.
- With **Restore when closed** on (the default), the original modes, names and colours of the
  controls taken over are written back when the connection is removed or Companion shuts down cleanly. After a
  crash they are not.
- The WING has one colour and LED per column, not per button. The colour of the upper button is used if it is
  taken over, else that of the lower button, else that of the encoder. When none of them is taken over, the
  column keeps its own colour and LED. Black turns the LED off and sets the column to light grey (WING colour
  18), which looks neutral on the display.

## Receiving presses

Choose with **Receive presses via** (under **Show advanced settings**).

- **OSC Subscription (exclusive)**: reliable. The WING allows only one OSC subscriber, so **disable the
  Behringer Wing module's connection to the same console**, or both will miss events.
- **Native TCP (experimental)**: uses the WING's native protocol (port 2222) and can run alongside the Wing
  module. It is not yet verified on a real console.

## Known limits

- Encoder turns are read from MIDI CC values and are unverified on hardware.
- The WING has 18 custom control colours. Their RGB values are not published, so the plugin uses values
  sampled from the WING Edit colour picker and picks the nearest colour by hue. White and near-white become
  light grey (18), and greys and other pale colours become grey (17) or light grey. The display shows a column's
  colour next to its names whether the LED is on or off, so a black button cannot hide the colour: it gets light
  grey, which looks neutral.
