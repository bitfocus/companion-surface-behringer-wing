# Behringer WING surface

A Companion surface that shows Companion's buttons on a Behringer WING's custom controls, and follows the console onto
the matching Companion pages.

## Console

**WING link**:
The connection to one console: it reads and writes settings, and reports the changes made on the console.
_Avoid_: client, transport, event source (for the whole connection)

**View**:
What the console's custom controls show at one time: one user layer on the WING or Rack, or the four USER banks on the
Compact.

**Layer**:
One of the WING or Rack user layers (1 to 16). A layer is a view.

**Bank**:
A group of four columns.

**Column**:
One strip of a bank, with one colour and one LED shared by its parts.

**Part**:
One control of a column: the encoder, the upper button or the lower button. The Compact has only the upper button.
_Avoid_: control (when the part is meant)

## Control ownership

**Control ownership**:
Which custom controls Companion holds right now, and keeping them that way when the WING changes them.

**Claim**:
Companion holding a control, so its presses go to Companion. A control is claimed while it is used.
_Avoid_: take over (outside control ownership)

**Give back**:
Ending a claim, so the control is the engineer's own again with its originals.

**Originals**:
The engineer's settings of a control, as they were before Companion claimed it.

**Used**:
A control that Companion draws something on: text or a colour other than black.

**Take-back**:
The engineer or a snapshot recall changing a claimed control. Its new settings become the originals, and Companion
claims the control again.

**Warning**:
A red column with a blinking LED, shown for a few seconds after a take-back or for a setup problem.

**Setup hold**:
A column-1 control claimed only to show a setup warning. Its presses do not reach Companion.
_Avoid_: borrowed

## Navigation

**Navigator**:
Where the surface is: the current set, each view's page, the set menu, home and the WING page.
_Avoid_: page follower (for the whole concept)

**Set**:
A named block of Companion pages for one part of a show.
_Avoid_: act

**Set menu**:
One button per set, drawn by the plugin itself, to enter a set.

**Home**:
Where the set menu is shown: the Home layer on the WING or Rack, or the Compact's home.

**WING page**:
A Compact page before the first Companion page, where every button keeps its own WING function except the page
buttons.

**Page buttons**:
The two Compact buttons the plugin keeps to step through pages.
