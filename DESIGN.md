# Design

The visual world of the Pandabrew site (`website/`). Product truth lives in `PRODUCT.md`.

> Chosen by the agent on 2026-12-02 inside the tone the owner pinned (black and white, bamboo green accent,
> round and kawaii, light and dark). The owner did not review comps; replace this file if the direction changes.

## World

A panda's tea stall at the edge of a bamboo grove, run from a terminal. Three materials: ink (the panda's
black), rice (its white) and bamboo green. Everything is round: corners, type, the mug.

Scene that sets light or dark: a developer at a desk, the terminal beside the browser, by day or late at
night. The site follows the system setting and offers a toggle.

## Color

Restrained on the grounds, committed in one place: the closing band is a full field of bamboo green.

| Role         | Light     | Dark      | Use                                                         |
| ------------ | --------- | --------- | ----------------------------------------------------------- |
| Ground       | `#FCFDFB` | `#101412` | page                                                        |
| Ink          | `#1F2421` | `#EEF2EC` | text, primary buttons                                       |
| Surface      | `#FFFFFF` | `#171C19` | raised panels                                               |
| Muted ground | `#F1F4EE` | `#1A201C` | quiet blocks                                                |
| Muted text   | `#566258` | `#A3AEA4` | secondary text (4.5:1 or more)                              |
| Line         | `#DCE2D8` | `#2A322C` | borders                                                     |
| Bamboo       | `#6DBE5A` | `#6DBE5A` | fields, marks, the stalk; never body text on a light ground |
| Bamboo deep  | `#2F7A36` | `#8AD479` | links, focus rings, text accents                            |
| Bamboo ink   | `#12240F` | `#12240F` | text on a bamboo field                                      |
| Blush        | `#FFB3C1` | `#FFB3C1` | the panda's cheeks only                                     |
| Terminal     | `#161B18` | `#0B0E0C` | the terminal panel, in both themes                          |

Secondary text on a tinted ground is tinted from that ground, never neutral gray.

## Type

- **Zen Maru Gothic** (self-hosted through `next/font`): 900 and 700 for display and headings, 400 and 500
  for text. A rounded gothic from the panda's side of the world; it carries the round tone without a mascot font.
- **System monospace** (`ui-monospace`, SF Mono, Menlo) for commands, file names and terminal output only.
- Display tracking -0.02em, never tighter than -0.04em. Body 16–17px, measure 65–75ch. Headings balanced.

## Shape and depth

- Radius: 14px is the base (`--radius`). The terminal and the Registry tree, the two large panels, take
  20px (`rounded-2xl`), command blocks 16px (`rounded-xl`), controls 10px, and commands and small
  controls are full pills.
- One elevation: a soft offset shadow (`0 18px 40px -24px`) on the terminal and nothing else. Panels use a
  border or a tint, never both a border and a shadow.

## Signature

- **The bamboo stalk**: a horizontal stalk of three rounded segments with nodes between them. It carries the
  three steps (build, publish, install) on the landing page and is the only divider motif.
- **The mug**: the logo, large, as a sticker over the corner of the terminal.

## Motion

One authored moment: the two leaves above the mug sway like steam, slowly, forever. Nothing else animates
beyond 150 ms state transitions. `prefers-reduced-motion` stops the sway.

## Components

- Buttons and tabs are shadcn/ui on Base UI (`website/components/ui`), themed by the tokens in `app/global.css`.
- A command line is an ink pill with a copy button; it is the primary action everywhere.
- Docs use Fumadocs UI's layout with the same tokens (`fumadocs-ui/css/shadcn.css`); the reading column stays plain.

## Refused

No eyebrow labels above headings, no gradient text, no glass, no icon-card grids, no emoji as interface icons
(the terminal output keeps the CLI's own emoji, because that is what the CLI prints).
