---
version: alpha
name: Gavthan
description: Billing for one Maharashtrian restaurant. Staff open a table, add items and settle, on a phone or at the counter, in Marathi or English.
colors:
  ground: "#e8ebe9"
  surface: "#ffffff"
  ink: "#17201b"
  muted: "#4b5850"
  line: "#d6ddd8"
  signal: "#f59e0b"
  on-signal: "#0a0d14"
  settle: "#17703f"
  danger: "#a81c1c"
  ground-dark: "#101412"
  surface-dark: "#191f1c"
  ink-dark: "#edf2ef"
  muted-dark: "#aebab3"
typography:
  figure:
    fontFamily: Anek Devanagari
    fontSize: 56px
    fontWeight: 700
  table:
    fontFamily: Anek Devanagari
    fontSize: 24px
    fontWeight: 700
  title:
    fontFamily: Anek Devanagari
    fontSize: 18px
    fontWeight: 600
  body:
    fontFamily: Anek Devanagari
    fontSize: 15px
    lineHeight: 1.4
  small:
    fontFamily: Anek Devanagari
    fontSize: 12px
rounded:
  slip: 3px
  control: 8px
  panel: 10px
  sheet: 16px
spacing:
  sm: 8px
  md: 16px
  lg: 24px
components:
  button-primary:
    backgroundColor: "{colors.signal}"
    textColor: "{colors.on-signal}"
    rounded: "{rounded.control}"
  button-settle:
    backgroundColor: "{colors.settle}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
---

## Overview

The order slip at the pass. The app looks like the place it runs in: a steel counter, black
kadappa stone at night, and paper slips. Read it at arm's length, with one hand busy.

The slip is the one thing only this product has. It is white paper with a torn lower edge, and
it appears only where there is a bill: the running order, the kitchen ticket, the customer's
bill and the sign-in page. Never use it for an ordinary panel.

## Colors

- **Neutrals are fixed.** They live in `src/styles.css` and do not follow the accent.
- **Signal** is the pigment each person picks (Sky, Violet, Coral, Amber). It means "act here",
  "selected" or "today". Use `--primary-ink` when it has to be text; `--primary` is only a fill.
- **Green** is money settled or taken off the bill. The Settle button is the only large green.
- **Red** destroys or reports a failure.
- In a chart one mark carries the signal and the rest use `--bar`. Leave out the hours with no bills.

## Typography

One family, Anek Devanagari, drawn for Marathi and English together, so a mixed bill reads as
one voice. Its width axis does the work of a second typeface: narrow (88%) for table names and
big figures, wide (118%) for the wordmark, normal everywhere else.

- Nothing on screen is smaller than 12px. Inputs are 16px on phones so iOS does not zoom.
- Sentence case. No italics, no tracked capitals.
- Amounts go through `inr()`, so they are always written ₹1,735.
- The files are in `src/fonts`. The rupee sign has its own, so English screens skip the
  Devanagari file. Devanagari has no width axis.
- The font sits .16em high in its box. `styles.css` corrects that under "Optical centring";
  give new controls the same treatment.

## Layout

- **Phone:** one column. The order opens inside its own card. The bottom bar holds the tabs.
- **From 1024px:** a 224px rail, then tables on the left and the open order on the right.
- **From 1240px:** the open order splits into menu and slip; history becomes one line per bill.
- The table name is the largest text on an order card. Staff look for tables, not names. Beside it,
  a chef's hat and "5 new" say what the kitchen has not had, in the words of the KOT button.
- With no order open, the right side shows what is owed and what still has to go to the kitchen
  (`FloorSummary`). It has no buttons: the menu opens in that spot, so a double tap would add a dish.
- A new order puts the form first and the guest search beside it. On phones the search comes first.

## Elevation and depth

Panels are flat. Only paper, dialogs and the bottom bar cast a shadow. Blur is kept for the
header on phones and the bottom bar, because lists scroll beneath them.

## Shapes

Slips 3px, controls 8px, panels 10px, dialogs 16px.

## Components

- `.btn` is neutral. Add `.btn-a` for the one main action on a screen, `.btn-g` for Settle and
  `.btn-r` for destructive text.
- `ib(icon, label, fn)` makes an icon-only button. The label is required; it is spoken and shown
  as a tooltip.
- `.seg` picks one view. `.cats` picks one category.
- `.slip > .cur-order` is the paper slip. Add `.receipt` when it is the customer's copy, which
  stays white in the dark theme.
- `.led` is a ledger row, shared by History and Customers. In History, `.led-day` heads each day
  with its bills and total, counted over the whole filtered list and not only the page shown.
- `.mi-pick.in` is a dish on this order. Only those rows carry the signal; the other `+` buttons
  stay plain.

**Questions and messages** come from `dialogs.js`: `ask`, `askFor`, `say`, `oops`. Never
`alert`, `confirm` or `prompt`. The title is the question with the thing in it ("Settle Table 4
for ₹310?"), the button is the verb. Destructive questions start on Cancel. Windows use `Modal`,
which is a `<dialog>`.

**Nothing moves under a finger.** Staff tap fast and do not look twice. A list keeps its order
while an order is open, and leaving a field never adds or removes a line: totals follow the typing.

**Always in reach.** On phones the dish categories are one row that slides sideways and stays under
the header (`.cats-bar`), and the running total with the kitchen ticket (`.op-peek`) sits above the
bottom bar until Settle, Bill and KOT (`.op-acts`) are on the screen. Those three stick as well, so a
long order does not push them away. Messages (`.toasts`) come in at the top on phones, clear of them.

Anything sticky needs `body` to stay `overflow-x:clip`; `hidden` switches it off.

**New text** goes through `t()` or `tf()` and needs a Marathi entry. `npm test` lists what is missing.

## Do's and don'ts

- Do write an empty state that says what will appear and what makes it appear.
- Do add Marathi to the `MR` dictionary for every new string.
- Don't tint grounds or text with the accent, and don't add gradients or glows to controls.
- Don't join facts with middle dots. Use a comma, or give them their own columns.
- Don't change `buildBillHTML`, `printKOT` or the exports for looks. Customers and the kitchen
  already know those papers.

**Don't change without asking the owner:** the four pigments and the colour pipette, the day and
night theme switch, the clear glass language switch, the liquid bottom bar, the receipt on the
sign-in page, light and dark as the only themes.
