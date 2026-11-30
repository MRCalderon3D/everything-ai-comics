---
description: Bring a finished comic (PDF, CBZ or page images) into a workspace as canon, page plans and approved renders, so it can be changed and continued.
---

# /import-comic

## Purpose

Take a comic the person already made and finished, and rebuild the
workspace behind it: the story bible, the series plan, a character, place
and prop file for everyone and everything the pages show, the style bible,
and one `page.yaml` per page that describes exactly what is drawn. The
page images become the approved renders of those pages. From there the
comic is a workspace like any other: a page can be corrected, a cover
added, an edition built, and the next issue planned in the same style with
the same cast, starting from the state the last imported issue ends in.

The import reads pictures. It writes down what is on the page and does
not improve it: no new event, no corrected line of dialogue, no redrawn
panel.

## Use When

- The person has finished issues (a PDF, a CBZ, a folder of page images)
  and wants to keep working on them with the scaffold.
- An older production, made by hand or with an earlier version of this
  scaffold, moves into a current workspace.

## Inputs

- `pages` (required): per issue, the page images in reading order. A PDF
  or CBZ is split into its pages first (`scripts/lib/comic-pages.js`
  reads both without dependencies).
- `sources` (optional): the script, the source text, notes on the
  characters. They settle names and facts the pictures cannot show.
- `notes` (optional): what the person says about the comic.
- `character_sheets` (optional): the character sheets the person already
  has, as images: a turnaround, a full sheet, or a cast board with several
  characters side by side.
- `--sheets` (optional): also draw a turnaround candidate for each main
  character that has no sheet, from the crops, for the person to approve.

## Invokes Agents

- editor-in-chief
- art-director
- character-designer
- environment-designer
- layout-artist
- comic-writer
- letterer
- continuity-editor

## Required Skills

- comic-import
- reference-ingestion
- visual-style-development
- page-layout
- comic-scripting
- state-tracking

## Process

1. **Pages.** Split every PDF or CBZ into page images, in order. Page `n`
   of issue `ISS_00k` becomes `PG_00k_00n`, and its image is stored as
   that page's first render, `PG_00k_00n_V01`, before anything is
   written about it.
2. **Canon.** Open every page and read the sources. Write, in the
   project's language:
   - `story/story-bible.yaml`: premise, world rules, the facts the pages
     establish (provenance `source` for what a page or source text shows),
     and the arc of each character so far.
   - `story/series-plan.yaml`: one entry per imported issue with its
     title, summary and page budget, status `published`.
   - One `characters/<CHAR_ID>/character.yaml` and `wardrobe.yaml` per
     recurring character, written from how they are drawn: face, hair,
     build, the distinguishing features that tell them apart, and one
     outfit per costume the pages show. Status `draft`.
   - A location file and map for every recurring place, and a prop file
     for every object the story tracks.
   - `style/style-bible.md`, `style/color-script.md` and
     `style/style-block.txt`, from the drawing itself (follow
     `commands/style-bible.md`). The style block describes how the comic
     is drawn and names nobody.
3. **Look.** Pick the page that shows the style best. It becomes the look
   master: the imported comic is its own style reference.
4. **Character sheets.** Match each sheet the person supplied to the
   character it shows (the heading drawn on it and its file name help;
   the face, build and clothes on the pages settle it). A cast board gives
   one box per character. Each matched sheet, or its part of the board, is
   stored as that character's turnaround with a generation record that
   says the person supplied it, and approved as the identity master: the
   person made it and brought it as finished. One sheet per character; a
   sheet that shows nobody in the pages is left out and reported.
5. **Identity crops.** For each main character with no sheet, mark up to
   four panels where they are seen clearly, alone, and from different
   sides (front, three-quarter, profile, back). Each crop is filed under the character
   as an `_REF_` identity reference: a likeness source for the sheet, not
   an identity master.
6. **Scenes.** Per issue, write `issue.yaml` and the scene files with
   their beats and page IDs (`commands/issue-breakdown.md`), from what the
   pages show.
7. **Pages.** Per page, write `page.yaml` with `commands/smart-page.md`
   steps 1 to 7, describing what is drawn instead of planning it: the real
   grid and tiers, every panel in reading order, its framing, the moment,
   the cast with positions, facing, wardrobe, state and what they hold,
   and every caption, balloon and sound effect copied exactly as lettered,
   accents and punctuation included. Text that cannot be read is marked
   `[illegible]`, not guessed.
8. **Gates.** Run `check-continuity.js` and `validate-workspace.js`. Fix
   the ledger until it reports no errors. A ledger error on an imported
   page is fixed in the ledger (a missing `transfers` entry, a `moved`
   line, a state tag), never by changing what the page shows.
9. **Renders.** Each page's render gets a generation record that says a
   person supplied it, and a review by `human` with verdict `pass`: the
   person approved the page by importing it as finished. No tool judged
   the pixels, and the review says so in its evidence. The page is
   `approved`.
10. **Next issue.** The end-of-issue state (`continuity/<ISS_ID>.final-state.yaml`)
   is derived from the last page's ledger, so a new issue opens from it.

## Outputs

- The canon files of step 2, the look master, the character masters from
  the supplied sheets, the identity crops.
- Per issue: `issue.yaml`, scenes, one `page.yaml` per page, its render,
  generation record and review.
- A report: the pages imported, the characters and places found, what
  could not be read, and what the person should check.

## Notes

- The person's pages are the canon. Where a source text and a page
  disagree, the page wins for what is drawn and the disagreement goes to
  the report.
- A character gets an identity master from the import only from a sheet
  the person supplied. A crop is a likeness source. Drawing a new page
  with any other character needs their approved turnaround first, which
  `--sheets` (or `/visual-development`) draws from the crops.
- The import writes no prompt package and draws nothing, except the
  optional turnarounds.
- Related: `/ingest-references` (loose reference material, not a finished
  comic), `/continuity-review`, `/page-plan` for the next issue.
