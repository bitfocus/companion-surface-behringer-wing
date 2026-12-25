# Behringer WING custom controls

Use the user buttons (and on the WING and WING Rack, the user encoders) of a Behringer WING as Companion buttons.
Companion's button text is shown on the WING's custom control display, and the button colour lights the column.

Needs Companion 5.1 or later.

## Setup

1. In **Surfaces → Remote**, add a Behringer WING connection with the console's IP address. Consoles on the same
   network are also listed for you to add, with the console type filled in and the first layer chosen.
2. Choose the type of console in **Console**: WING, WING Rack or WING Compact. The grid in Companion follows this
   setting. If the console reports another type, the plugin logs an error, writes nothing to it, opens no
   surface and does not hold its OSC subscription (or native connection), so the Wing module can still use it.
3. Choose the layers to give to Companion:
   - WING and WING Rack: type them in **Layers**. Use layer numbers 1–16 and ranges such as `1-4`, separated
     by commas or spaces, for example `1-4, 9`. A range may also be typed with an en or em dash (`1–4`). The
     default is `1`. Parts that are not a layer or a range (`17`, `abc`, `4-1`) are skipped, with a warning for
     each (see "When the layers or sets are wrong"). Other layers keep their own custom controls. If none is
     chosen, the plugin logs a warning and claims nothing.
   - WING Compact: there is nothing to choose. Companion uses the 16 buttons in **USER** mode only (banks U1 to
     U4), on their Companion pages (see "The WING page on the WING Compact" and **Take over only used buttons**).
     In **DCA** and **MAIN** mode the buttons keep their own console functions, and Companion does nothing.

4. Choose the Companion pages:
   - WING and WING Rack: type **First page**, the Companion page of the first layer, for example `10`. The layers
     are sorted by number: the lowest goes on that page, the next on the page after, and so on. `9, 1-4` with
     page 10 puts layer 1 on page 10, layer 4 on page 13 and layer 9 on page 14. To change the layers' pages
     during a show, type **Sets** instead (see "Sets on the WING and WING Rack" below); **First page** is then
     hidden.
   - WING Compact: User mode has a **First page** and a **Last page** (`0` = up to page 99). See "Pages on
     the WING Compact" below. To start on the console's own buttons, see "The WING page on the WING Compact".
     **Sets** gives User mode a different block of pages for each part of a show; see "Sets and the set menu on
     the WING Compact".
   - Companion has pages 1–99, so every page setting is a page from 1 to 99.
   - On the WING Compact, Sets give a set menu to go home to, drawn on the console. See "Sets and the set menu
     on the WING Compact" below. On the WING and WING Rack, the **Home layer** is the layer for the set menu; see
     "The Home layer on the WING and WING Rack".
5. The console appears as one surface. In **Surfaces**, open its settings and tick **Follows the layer selected
   on the WING**: the surface then follows the layer selected on the WING (WING Compact: USER mode) to its page. Without that it
   stays on one page and logs a warning, and the console shows **PAGE LOCK?** on column 1 of the layer shown (on
   the WING Compact the top left button, which is the left page button with **Page buttons** Top) in red with its
   LED blinking for 6 seconds, once per connection start or **Save** that changes a setting, like **SETUP?** (see
   "When the layers or sets are wrong").

Most settings have a **?** hint that explains them. The settings you rarely need are hidden: tick **Show advanced
settings** to see **Receive presses via**, **MIDI channel**, **Restore when closed**, **Take over only used
buttons** (WING Compact only), **OSC port** and **Native port** (Native port only when presses are received via
Native TCP).

If **Save** does nothing, the connection was added with an earlier version of the plugin and has no value for a
setting added since (Companion does not fill those in). Those settings stay at their defaults, and the plugin
logs a warning that names them. Remove the connection in **Surfaces → Remote** and add it again.

### Saving changes

A **Save** applies these settings at once, without a reconnect: **First page**, **Last page**, **Sets**,
**Wrap around**, **Hold a page button**, **Pages per jump**, **Start on the WING's own buttons**, **Take
over only used buttons** and **Restore when closed**. The surface stays where it is, apart from what the change
itself does (a change to **Sets** starts again from the first set).

A Save that changes any other setting (**Console**, **IP address**, **Layers**, **Home layer**, **Button grid**,
**Page buttons**, **Receive presses via**, **MIDI channel**, **OSC port** or **Native port**) restarts the
connection. With **Restore when closed** on, the original settings are written back;
then the controls are taken over again, the setup check runs again, and the surface starts again as after a
start: on the layer selected on the WING, or on the WING page.

Disabling or removing the connection takes about 1 second: the plugin first waits to see whether it is a Save.

After a network drop, the plugin connects again by itself, and the surface stays where it was. The setup check
does not run again.

## Pages

### WING and WING Rack

Each chosen layer has its own Companion page: the n-th layer, in number order, is on page (first page + n − 1).
The surface is locked to that page: if the page is changed in Companion, the surface goes back to it.

### Sets on the WING and WING Rack

**Sets** gives the layers a different block of pages for each part of a show. Type one block of Companion pages
per set, separated by commas, for example `Opener 11-15, Headliner 21-25, 31-35`. Each set may start with a name:
the last page or range of the set is its pages, and everything before it is its name, so `Part 2 41-45` is named
`Part 2` and `Encore 50` is a set of one page. A name cannot contain a comma. The name is for you, and for the
WING Compact, whose page buttons show it (cut to fit the label); a set without a name is shown as `SET 1`,
`SET 2` and so on, by its place among the sets that can be read. The chosen layers show the pages of the current
set: the n-th layer, in number order, shows the set's n-th page. With layers `1-4, 9` and the set `21-25`, layer 1 shows page 21,
layer 4 page 24 and layer 9 page 25.

- **Entering a set:** when Companion moves the surface to a page of a set (a button that jumps to a page on this
  surface, a trigger, or another surface), that set becomes current, and the plugin selects the
  layer that shows that page on the WING. Page 23 in the set `21-25` selects the third chosen layer.
- **Other pages:** a page outside every set is pulled back to the selected layer's page in the current set.
- **At start:** the first set is current.
- **Short and long sets:** in a set with fewer pages than chosen layers, the extra layers are not taken over:
  they keep the engineer's own custom controls until a set gives them a page. In a set with more pages than
  layers, the extra pages cannot be reached from the WING.
- A set whose pages are not a page or a range (`abc`, `Opener 25-21`, `Encore`), a set whose name is only
  numbers or holds another page range (a missing comma, as in `11-15 21-25` or `11-15; 21-25`), and a set that
  overlaps an earlier one, are
  skipped, with a warning (see "When the layers or sets are wrong").
- A change to **Sets** applies at once, without a reconnect, and starts again from the first set.
- With **Sets** empty, **First page** is used as before. Any text in **Sets** hides **First page**, even text
  that is not a set. Then the layers start on page 1, whatever **First page** was, with a warning. Clear
  **Sets** to see **First page** again.
- Companion has pages 1–99. Pages past 99 cannot be used: such a set is skipped, and a layer whose page
  would be past 99 gets no page, with a warning.

Example: layers `1-3`, Sets `Opener 11-13, Headliner 21-23`. In Companion, a button on page 13 that jumps to page 21 on
this surface goes to the set Headliner: the WING switches to layer 1, and the surface shows page 21.
Selecting layer 2 on the WING then shows page 22.

### The Home layer on the WING and WING Rack

The **Home layer** is the WING layer for the set menu, for example `16`. It needs **Sets**: without them the
layer keeps its own custom controls. The other chosen layers show the current set (or their page from **First
page**, without sets).

- **The set menu:** selecting the Home layer on the WING shows a menu the plugin draws on the layer itself; no
  Companion page is involved. It shows one button per set, the 4 upper buttons first, then the 4 lower ones,
  labelled with the set's name or `SET n`, in light grey. All lights on the menu are off, because the WING
  has one light per column, which would also light the set above or below. Only while you hold a button down does
  the WING itself light it. The current set's label is shown
  inverted instead; when the current set changes, its old label goes back to normal. One press enters that set at its first page and selects the first chosen layer.
  Selecting any other layer leaves the menu.
- Everything else on the Home layer is blank: the spare buttons and the 4 encoders have no label, neutral grey
  and no light, and presses and turns on them do nothing. The menu writes its labels and grey even with **Write
  button colours to the WING** off, and stays on the Home layer while another layer is selected. It gives every
  control back when **Sets** is emptied and when the connection stops.
- A Companion jump to a page of a set enters that set and selects its layer, as on any layer; a jump to any
  other page while the Home layer is selected is pulled back to the menu. While the menu is shown, Companion is
  kept on the current set's first page, so a jump to that page is no change and does not leave the menu.
- The menu has room for 8 sets; further sets are left off it, with a warning, and Companion jumps still reach
  them.
- The connection starts on the layer selected on the WING: the set menu, if that is the Home layer.
- The Home layer must not be one of the **Layers**. If it is, it is used as the Home layer only, with a warning.
- **Sets** without a **Home layer** warn that there is no set menu; Companion jumps to set pages still work.

Example: layers `1-3`, Sets `Opener 21-23, Headliner 31-33`, Home layer `16`. Selecting layer 16 shows `Opener`
(inverted) and `Headliner` on the upper buttons; pressing `Headliner` selects layer 1 and the surface shows page 31.

### Pages on the WING Compact

User mode has a range of Companion pages, from its **First page** to its **Last page**. The default is pages
11–15.

- When USER mode is switched on at the WING, the surface goes to the page last used in it. After a start, that
  is the WING page (with **Start on the WING's own buttons**, the default), or the first page. With Sets and
  without the WING page it starts on the set menu.
- In DCA, MAIN and BUS mode the buttons keep their own console functions. Companion draws nothing on them, their
  presses do not reach Companion, and the surface does not change page.
- A page change made in Companion (an action, a trigger or a click) stays while it is inside the range. Past
  the last page, the surface goes back to the last page; before the first page, to the first page. With
  **Wrap around** ticked, it goes round instead: past the last page to the first, before the first to the last.
- With **Last page** `0` the range goes up to page 99, Companion's last: you can page forward up to there, but
  not before the first page (except to the WING page, see "The WING page on the WING Compact").

Example, with **Start on the WING's own buttons** unticked: User on pages 1–3. Switch to USER: page 1. Go to the
next page in Companion: page 2. Switch to DCA: the buttons are the console's, the surface stays on page 2. Switch
back to USER: page 2.

### Holding a page button on the WING Compact

**Hold a page button** (next to **Wrap around**) chooses what happens when a page button is held for 0.6 s:

- **Jump to the first / last page** (default): holding the left button goes to the first page, or to the
  WING page if **Start on the WING's own buttons** is ticked. Holding the right button goes to the last page;
  without a **Last page** it does nothing.
- **Jump by N pages**: goes **Pages per jump** pages back or forward (5 by default). It stops at the first page
  (or the WING page) and at the last page, even with **Wrap around**. Without a last page, it goes the full N
  pages forward, up to page 99.
- **Nothing**: a held button steps one page, as a short press does.

A short press steps one page at once. A hold replaces that step when 0.6 s is reached, without waiting for the
release, and counts from the page the press started on. The labels change with the step at the press, and again
when the hold takes effect; there is no countdown while you hold. The button's light is on while it is held. A
page button with no label ignores holds too. A change to the setting applies at once, without a reconnect.

### The WING page on the WING Compact

Tick **Start on the WING's own buttons** (shown when **Console** is WING Compact, on by default) to give User
mode a **WING page** before its first Companion page. On the WING page every button keeps the engineer's
own function. Only the two page buttons are taken over, so you can go on to the Companion pages.

- The connection starts on the WING page. After that, switching back to USER mode goes to the page last used in
  it, which may be the WING page.
- On the WING page the right page button shows `PAGE 1 >`. The left one is empty, unless **Wrap around** is
  ticked and there is a **Last page**: then it shows `< PAGE n` and goes to the last page. On the first
  Companion page the left page button shows `< WING`. With **Wrap around** and a **Last page**, the right button
  on the last page shows `WING >`. Companion's page numbers stay as they are; the WING page has no number.
- With **Wrap around**, the WING page is part of the round: past the last page is the WING page, and before the
  WING page is the last page. Without a last page, the left button goes nowhere on the WING page. Without
  **Wrap around**, the WING page is where paging back stops.
- While the WING page is shown, Companion stays on the first page. Its drawing is not shown on the
  WING, presses go to the WING's own functions, and the plugin does not take changed buttons back. A page change
  made in Companion always goes to a Companion page, so it leaves the WING page.
- Going to the WING page gives every taken-over button its own settings back, except the page buttons. Going
  on to a Companion page takes them over again: all of them, or only the used ones with **Take over only used
  buttons**.
- With **Page buttons** None there is no way on or off the WING page from the console, so the setting does
  nothing.
- Ticking or unticking it applies at once, without a reconnect.

### Sets and the set menu on the WING Compact

On the WING Compact, **Sets** and the set menu apply to the buttons in USER mode.

- **Sets:** type one block of Companion pages per set, each with an optional name, for example
  `Opener 21-23, Headliner 31-33` (see "Sets on the WING and WING Rack" for how they are read). User mode pages through the
  current set: the set's pages replace User mode's **First page** and **Last page**, which are hidden while
  **Sets** has text. Everything else works as before: the page buttons, **Wrap around**, **Hold a page button**,
  **Take over only used buttons** and the WING page. With **Start on the WING's own buttons**, each set has its
  own WING page before its first page.
- **Entering a set:** when Companion moves the surface to a page of a set while User mode is shown, that set
  becomes current and the surface stays on that page. A page outside every set is pulled back into the current
  set, as described under "Pages on the WING Compact" (round with **Wrap around**, else to the nearest end). At
  start the first set is current.
- **Home** comes before the set's first page (and before its WING page). It is the set menu (below). Without
  Sets there is no home. The plugin does not change the Compact's mode. After a network drop the surface stays
  where it was.
- **Page buttons in a set:** the page numbers count within the set: `PAGE 1` is the set's first page. A short
  press never goes home, so a show cannot end up there by accident. Back from the set's first page goes to its WING
  page. Back on the WING page does nothing, or goes to the set's last page with **Wrap around** ticked.
- **Going home from the console:** hold the left button for 0.6 s on the set's WING page. This is the only way home
  from the console, whatever **Hold a page button** says. There the left button is labelled `HOLD HOME`; its
  light comes on only while it is held. Without **Start on the WING's own buttons**, hold the left button on the
  set's first page instead.
- **Holding a page button:** everywhere except where it goes home, holding the left button works as without
  Sets: to the first page (or the WING page), or N pages back. Holding the right button works as before.
- **The set menu:** home is a menu the plugin draws on the Compact itself; no Companion page is involved. It is
  reached as home is: hold the left button on the set's WING page (or its first page). The menu shows one button per
  set in reading order (left to right, then top to bottom), skipping the page buttons, labelled with the set's name
  or `SET n`, in light grey, with the current set's light on. Choosing a set, also the current one, opens its WING
  page when you let go of the button, so you are back on your own buttons; the right page button (`Headliner >`)
  then goes to the set's first page. Without **Start on the WING's own buttons**, one press enters the set at its
  first page at once. On the menu, the right page button shows the current set's name (`Opener >`) and goes back
  to it; the left one has no label and does nothing. The menu writes its labels and grey even with **Write button colours to the WING** off. Every other
  button except the page buttons is blank on the menu: no label, neutral grey, light off, and a press on it does
  nothing, so nothing of the WING's own shows through. Only while you hold it down does the WING itself light it.
  The menu gives all its buttons back when it is left and when the connection stops. A Companion jump to a page of a set enters that set; a jump to any other page is pulled back
  to the menu. While the menu is shown, Companion is kept on the current set's first page, so a jump to that page is
  no change and does not leave the menu; a jump to any other page of a set does. Without **Start on the WING's own
  buttons**, the connection starts on the menu. The menu has room for 14 sets (16 with **Page buttons** None);
  further sets are left off it, with a warning, and Companion jumps still reach them.

Example: **Sets** `Opener 11-15, Headliner 21-25, Encore 40`, **Start on the WING's own buttons** ticked. The
connection starts on Opener's WING page (`HOLD HOME`, `Opener >`). Holding the left button shows the set menu:
`Opener` (lit), `Headliner` and `Encore`. Pressing `Headliner` and letting go opens Headliner's WING page
(`HOLD HOME`, `Headliner >`); the right button there goes to page 21.

### When the layers or sets are wrong

The plugin checks the settings for these problems:

- a set that overlaps another set (the later one is ignored)
- a set in **Sets** whose pages are not a page 1–99 or a range, such as `abc`, `Opener 25-21` or `95-105`, or
  whose name is only numbers or holds another page range, such as `11-15; 21-25` (it is ignored)
- text in **Sets** with no set that can be read (the default pages are used: from page 1 on a WING or WING Rack,
  pages 11–15 on a WING Compact. Pages you typed before are not used, as they are hidden while **Sets** has text)
- a **Home layer** that is not a layer 1–16 (there is no Home layer)
- a **Home layer** that is also in **Layers** (it is used as the Home layer only)
- more sets than the set menu has buttons for (the extra sets are left off the menu)
- on a WING or WING Rack, **Sets** without a **Home layer** (there is no set menu)
- on a WING Compact, **Sets** with **Page buttons** None (the set menu can only be reached at start)
- a part of **Layers** that is not a layer 1–16 or a range, such as `17` or `1000` (it is skipped)
- a **Home layer**, but no other layer chosen (no layer shows Companion pages)
- layers whose page would be past page 99, such as layers `1-4` with **First page** `98` (they have no page)
- a page setting stored past page 99, for example by an earlier version of the plugin (page 99 is used)

Each problem gets one line in Companion's log, saying what is wrong and what the plugin does instead, for
example `Set "Headliner 21-25" overlaps set Opener 11-25, so it is ignored.` The console shows it too: for 6 seconds, column 1 of
the layer the WING shows (on the WING Compact the top left button, which is the left page button with **Page
buttons** Top) shows **SETUP?** in red with its LED blinking, then the normal labels come back. If the WING
shows a layer Companion does not use (on the WING Compact: DCA, MAIN or BUS mode), the warning goes to the first
chosen one (USER), where it is not seen; the log line still is. If Companion does not use that control (on a WING or WING Rack with an empty Companion button,
on the WING Compact's WING page, or with **Take over only used buttons**), it is taken over for the 6 seconds and
given back afterwards; its presses do not reach Companion. **Write button colours to the WING** works as for the
take-back warning (see "What it changes on the console").

The check runs when the connection starts (also when a **Save** restarts it, see "Saving changes") and after
each **Save** that changes the layers, sets or Home layer, not after a network drop.

## The grid

The grid on each page depends on **Console**.

### Where the grid sits on a page: Offset in grid

Companion has two settings for every surface: **Horizontal Offset in grid** and **Vertical Offset in grid**
(**Surfaces**, then the settings of the WING surface). They move the WING's grid on the Companion page. The
offset applies to every page the surface shows.

Example: your pages are 8 × 8 and the Compact uses the 2 wide grid. To put the WING's buttons in
columns 1–2 (counting from 0), change **Horizontal Offset in grid** to `1`.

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

The 16 buttons are two columns of 8. In **USER** mode, the buttons of a bank are numbered left to right,
then top to bottom, so each bank fills two rows across both columns: U1 is the top two rows, U2 the next two, and so
on.

Two of the buttons can flip pages (see "Page buttons on the WING Compact" below). They are not on the Companion
grid. Choose them with **Page buttons**, and the grid with **Button grid** (both shown when **Console** is WING
Compact). With **Page buttons** Top (the default), the grid has 14 buttons:

```
On the console      2 wide × 7 high (default)    7 wide × 2 high: each column is a row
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
 column 0 = left column,             row 1: U3/1 U3/2 U3/3 U3/4 U4/1 U4/2 U4/3 U4/4
 column 1 = right column
```

The 2 wide grid is the default because a Companion page then looks like the buttons in front of the engineer.

This layout was checked on a WING Compact. In **DCA** and **MAIN** mode the buttons keep their own console
functions: Companion does not draw on them, and their presses do not reach Companion.

### Page buttons on the WING Compact

With **Page buttons** Top or Bottom, the plugin uses the top or the bottom button of each column to flip pages
itself, without any setup in Companion:

- The left button goes to the previous page, the right button to the next page, within the pages of User mode
  (see "Pages on the WING Compact"). They stop at the first and last page: on the first page the
  previous button goes nowhere, and on its last page (if there is one) the next button goes nowhere. A page change
  made in Companion past the first or last page is not wrapped either: the surface goes back to that page.
- With **Start on the WING's own buttons** ticked (the default), the WING page comes before the first page: back
  from the first page goes there, and back stops on the WING page instead (see "The WING page on the WING
  Compact").
- To go round instead, tick **Wrap around** (shown when **Console** is WING Compact, off by default): past the
  last page is the first (or the WING page), before the first page (or the WING page) is the last. Without a last
  page, the previous button still stops at the first page (or the WING page). The setting applies at once,
  without a reconnect.
- Presses on them are not passed to Companion.
- Their WING labels show the page each button goes to, counted from the first page (page 1). On the
  third page, they show `< PAGE 2` and `PAGE 4 >`. With **Start on the WING's own buttons** ticked (the
  default), the left button on the first page shows `< WING`. With **Wrap around** ticked and a last page, they
  go round: on page 1 of 5 the left button shows `< PAGE 5`, and on page 5 the right button shows `PAGE 1 >`
  (`WING >` with **Start on the WING's own buttons**; then `< PAGE 5` is on the WING page instead). A button that
  goes nowhere has an empty label: the left button where paging back stops (the first page, or the WING page),
  unless **Wrap around** is ticked and there is a last page, and the right button on the last page with **Wrap
  around** unticked. Pressing it does nothing. The labels change on every page change, also one made in
  Companion. A button that goes to a page has light grey (WING colour 18).
- Their LEDs are off. A page button's LED lights only while you hold it down, and goes off when you let go. A
  button that goes nowhere does the same: the WING itself lights a button while it is held, and the plugin
  cannot stop that.
- **Follows the layer selected on the WING** must be ticked in the surface settings (Setup, step 5).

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
  - When a button is emptied (deleted, or its text cleared and colour changed to black), the control gets its
    recorded settings back at once, even with **Restore when closed** off. The next takeover records the
    settings again, so the engineer's latest version is what comes back.
  - When the surface starts, it goes through every chosen layer's page once, so Companion draws them all, and
    takes over their used controls. A layer does not have to be shown on the WING first. Until it is done, presses
    and turns on the WING do nothing in Companion.

  Companion tells the plugin only the text and colour of a button, not whether it has actions. So:
  - A button with actions but blank text and a black colour counts as empty. The WING control is not taken
    over, and pressing it does not run the actions. Give the button some text or a colour.
  - The same goes for an encoder: give it text or a colour, or its rotate actions never run.
  - A Companion page button (page up, page down, page number) placed on a WING slot does nothing. It is drawn
    with blank text and black, so the control stays with the engineer. Use the WING's layer selection to
    change pages instead.

- WING Compact: on a Companion page, every button of USER mode is taken over, whether its Companion button
  is used or not. On the WING page only the page buttons are (see "The WING page on the WING Compact"). To take
  over only the buttons Companion uses, tick **Take over only used buttons** (under **Show advanced
  settings**, off by default). Then the Compact works like the WING above:
  - An empty Companion button leaves its WING button alone, so it keeps the engineer's function, and its presses
    do not reach Companion.
  - Adding a button takes it over at once; emptying one gives back its recorded settings at once.
  - Used and empty go by the page shown: when the page changes, the buttons empty on the new page get their own
    function back, and the used ones are taken over.
  - The page buttons (with **Page buttons** Top or Bottom) are always taken over and labelled by the plugin,
    even on a page where Companion has nothing in those places. With None, no button is reserved.
  - While the WING is in another mode, the USER buttons are taken over when USER mode is shown again, not before.
  - Ticking or unticking it applies at once, without a reconnect.
- A control that is taken over is switched to **MIDI CC (push)** (buttons) or **MIDI CC** (encoders) on the
  **MIDI channel** (16 by default). This is how the WING reports a press over the network. The buttons also
  send real MIDI on that channel, so pick a channel nothing listens to.
- The names of the controls taken over are overwritten with Companion's button text. The colour and LED of their
  columns are overwritten too, unless you turn off **Write button colours to the WING** in the surface settings.
  While it is off, Companion never writes, defends or restores the colour and LED setting of a column: it does
  not write them, does not take back a change to them, and does not write the originals back when a control is
  given back or the connection closes. The WING keeps whatever it shows, so the engineer can change them freely.
  The light of a button taken over is separate: it still follows Companion (see "Each button taken over has its
  own LED" below). Turning the setting off does not undo what Companion wrote before.
- These settings are part of the WING show. A snapshot recall can undo them; the surface takes the buttons
  back at once (see below). It also checks every 10 seconds, in case the WING did not report a change.
- When a control taken over is changed on the WING (by an engineer or a snapshot recall), Companion takes it
  back at once and shows why on the console: for 6 seconds the control's name is **IN USE**, its column is
  red and the column's LED blinks. The WING has no blink setting, so the plugin switches the LED on and off
  itself, twice a second. Then Companion's label and colour come back. With **Write button colours to the WING**
  off, a change to the colour or LED alone is not taken back. A change that is taken back (such as the mode)
  still shows the warning, but afterwards the colour goes back to what the WING showed before it, not to
  Companion's. The change is kept as the control's original, so it comes back when the button is emptied or the
  connection closes (colours only while their setting is on); the warning itself is never kept. If the control is emptied or the connection closes during the warning, the
  blinking stops at once.
- Companion's log gets one line per control taken back, for example "Layer 3, column 1, upper button was changed
  on the WING; Companion took it back". A snapshot recall that changes many controls at once logs one summary
  line instead. Companion's own buttons show no warning.
- With **Restore when closed** on (the default), the original functions, names and colours of the controls taken
  over are written back when the connection stops: when it is removed or disabled, when a **Save** restarts it
  (see "Saving changes"), or when Companion shuts down cleanly. Colours are written back only while
  their surface setting is on. After a crash nothing is written back.
- The function of a control is its mode and every setting of that mode, such as the channel and page of a CH PAGE
  button or the target of a FADER SPILL button. All of it is recorded before a control is taken over. If the WING does
  not answer for one of these settings, the control stays with the engineer, and the surface tries again within 10
  seconds.
- The WING has one colour per column, not per button. The colour of the upper button is used if it is
  taken over, else that of the lower button, else that of the encoder. When none of them is taken over, the
  column keeps its own colour. Black turns the column light grey (WING colour 18), which looks neutral on the
  display.
- Each button taken over has its own LED. It lights while the button is pressed, or when the button's background
  colour is not black. A black button that is not pressed has its LED off. To light the LED from a feedback,
  leave the button's background black and let the feedback set a colour. (In the MIDI mode that the plugin
  uses, the WING shows a button's MIDI value on its LED, so the plugin lights the LED through that value.)

## Receiving presses

Choose with **Receive presses via** (under **Show advanced settings**).

- **Native TCP** (the default): uses the WING's native protocol (port 2222) and works alongside the Behringer
  Wing module connection to the same console.
- **OSC Subscription (exclusive)**: a fallback. The WING allows only one OSC subscriber, so **disable the
  Behringer Wing module's connection to the same console**, or both will miss events.

## Known limits

- Encoder turns are read from MIDI CC values and are unverified on hardware.
- The WING has 18 custom control colours. Their RGB values are not published, so the plugin uses values
  sampled from the WING Edit colour picker and picks the nearest colour by hue. White and near-white become
  light grey (18), and greys and other pale colours become grey (17) or light grey. The display shows a column's
  colour next to its names whether the LED is on or off, so a black button cannot hide the colour: it gets light
  grey, which looks neutral.
- The WING's displays show plain ASCII only, at most 16 characters. The plugin spells out other letters on the WING
  (`Gäste` as `Gaeste`, `Café` as `Cafe`) and leaves out emoji and symbols. The text in Companion does not change.
