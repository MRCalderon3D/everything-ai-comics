---
name: comic-import
description: Read a finished comic's pages and write down what they show as canon, page plans and ledger, without adding to them.
origin: everything-ai-comics
category: production
---

# Comic Import

## Purpose

Turn finished, lettered pages back into the files that would have
produced them: who is in the story, what they look like, where things
happen, how the comic is drawn, and for each page the layout, the panels,
the ledger and the exact lettering. The result has to agree with the
pictures, not with what would make a better comic.

## Use When

- `/import-comic` is invoked.
- The studio's import runs its canon, scene and page steps.

## Inputs

- The page images, in reading order, with their page IDs.
- Optional source texts and the person's notes.
- The workspace, for IDs that already exist.

## Process

### Reading the pages

1. Read every page before writing anything. Note who recurs, what they
   are called (a balloon, a caption, a source text), and which places and
   objects come back.
2. A name comes from the comic itself or from a source. When nobody names
   a figure, give a descriptive ID (`CHAR_MAN_GREY_COAT`) and say so in
   the report.
3. Tell recurring characters from extras. An extra seen in one panel is
   described in that panel's `background`, not given a file.

### Canon from pictures

4. Describe a character as they are drawn: face shape, hair, build, age
   range, and the two or three features that tell them apart from the
   rest of the cast. Wardrobe is a separate outfit, one per costume seen.
5. A place gets levels and landmarks only as far as the panels show them.
   What the panels never show stays out of the map.
6. The style bible describes the drawing: line, blacks, tone or colour,
   texture, how faces are simplified, panel borders, gutters, balloon
   shapes and lettering. It quotes no character.

### Pages from pictures

7. Count panels and tiers from the borders. The reading order is the one
   the page asks for, normally left to right and top to bottom; an inset
   or a borderless panel takes the position a reader gives it.
8. `moment` is what the panel shows, in one sentence. `framing` is read
   from the panel: shot size, angle, view.
9. Copy lettering exactly: every word, accent and punctuation mark, the
   line breaks dropped. A balloon's `speaker` is the character its tail
   points to. Text you cannot read is `[illegible]`; a guess is not
   allowed.
10. The ledger follows what is visible. A figure who leaves the frame
    but is still in the room is `off_panel: true`. A prop that changes
    hands gets a `transfers` entry in the panel where it happens.
11. When the ledger and the picture disagree, the picture wins and the
    ledger is fixed to match it.

### Sheets the person supplied

12. Open every sheet and say which character it shows. The heading drawn
    on it and its file name are clues; the face, build and clothes on the
    pages decide. On a cast board, give each character's column or cell
    as a box in fractions of the sheet, heading included, with nothing of
    the next column in it.
13. One sheet per character: the fuller one when two show the same
    person. A sheet that shows nobody in the pages is left out, and the
    report says so. Where a sheet and the pages disagree, the character
    file follows the pages and the report names the difference.

### Crops

14. Crops are for the characters with no sheet. A crop marks one
    character, whole or from the waist up, with nobody else in it as far
    as possible. Give its box in fractions of the page, from the top-left
    corner, with a small margin. Prefer different views across the crops
    of one character.

## Outputs

- Canon files: story bible, series plan, character, wardrobe, location,
  map and prop files, the style bible and style block.
- Per issue: `issue.yaml`, the scene files, one `page.yaml` per page.
- Which supplied sheet shows which character (a box for a cast board),
  for the caller to approve as that character's master.
- Crop boxes per main character with no sheet, for the caller to cut and
  register.

## Quality Bar

- Every caption and balloon on the page appears in `page.yaml`, word for
  word, in reading order.
- Panel count and tiers match the drawn page.
- No event, line or character the pages do not show.
- `check-continuity.js` and `validate-workspace.js` report no errors.

## Common Failure Modes

- Rewriting dialogue to sound better, or fixing a typo in the lettering.
- Inventing a name for a figure the comic never names, without saying so.
- Describing the intended page instead of the drawn one.
- Giving every extra a character file.

## Related Agents

- character-designer, environment-designer, art-director (canon from pictures)
- layout-artist, comic-writer, letterer (pages from pictures)
- continuity-editor (the ledger)

## Related Commands

- `/import-comic` (runs this skill)
- `/ingest-references` (single reference images, not a finished comic)
- `/continuity-review` (the end-of-issue state the next issue opens from)

## Notes

- The pictures are the truth. A source text helps with names and facts
  the pages cannot show, and loses where it disagrees with a page.
- The only identity this skill approves is a sheet the person supplied,
  for the character it shows. Crops are likeness sources; any other
  identity master is a drawn turnaround the person approves.
