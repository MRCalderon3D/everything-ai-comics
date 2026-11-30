'use strict';
/**
 * comic.import: bring a comic the person already finished into the project
 * (commands/import-comic.md). Each issue comes as files the person uploaded:
 * a PDF, a CBZ or ZIP of images, or the page images in order.
 *
 * Steps:
 *   pages       split the files into page images and file each one as the
 *               first render of its page (PG_00k_00n_V01)
 *   canon       the AI reads every page (and any source text) and writes the
 *               story bible, the series plan, the characters, places and
 *               props and, when the project has no approved look yet, the
 *               style; it marks identity crops and the page that shows the
 *               style best
 *   look        that page becomes the look master: the comic is its own
 *               style reference
 *   masters     the character sheets the person already has (a turnaround,
 *               a full sheet, a column of a cast board) that the reading
 *               matched to a character become that character's approved
 *               turnaround master, supplied by the person
 *   crops       for the characters with no sheet, the marked crops are
 *               filed as _REF_ identity references (likeness sources, not
 *               masters)
 *   per issue   scenes, page files in batches, the mechanical gates and one
 *               fix pass when they report errors
 *   renders     each render gets a generation record (supplied by a person)
 *               and a review by "human" with verdict pass, and its page is
 *               approved: the person approved the page by importing it as
 *               finished. No tool judged the pixels; the review says so.
 *   sheets      (optional) a turnaround candidate per main character with
 *               no sheet yet, drawn from the crops, for the person to approve
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('../scaffold');
const pipeline = require('../pipeline');
const prompts = require('../prompts');
const issues = require('../issues');
const looks = require('../looks');
const identity = require('../identity');
const sheets = require('./sheets');
const { msg, t } = require('../i18n');
const { runAi } = require('../ai');
const { OpError } = require('../jobs');
const { HttpError, today, nowIso } = require('../util');
const { str, bool, bad, uploadIds, registerAsset, nextReferenceId, lookState, uploadProvider, CHAR_RE } = require('./shared');

const MAX_ISSUES = 12;
const MAX_PAGES = 200;
const MAX_SHEETS = 40;
const BATCH = 4;
const CHECK_KEYS = ['identity', 'cast_count', 'position', 'movement', 'role_causality', 'object_identity',
  'object_custody', 'physical_state', 'wardrobe', 'spatial_logic', 'drawing_clarity', 'lettering',
  'page_structure', 'style_fidelity'];

function comicPages() {
  return require(path.join(S.ROOT, 'scripts', 'lib', 'comic-pages.js'));
}

const pad = (n, w) => String(n).padStart(w, '0');
const issueIdOf = (n) => `ISS_${pad(n, 3)}`;
const pageIdOf = (issueN, pageN) => `PG_${pad(issueN, 3)}_${pad(pageN, 3)}`;
const extOf = (format) => ({ png: '.png', jpeg: '.jpg', webp: '.webp' }[format] || '.png');

/** The first issue number free for an import: after the last issue that has pages. */
function firstFreeIssue(root) {
  let last = 0;
  for (const id of S.ws.listIssues(root)) {
    if (S.ws.listPageIds(root, id).length) last = Math.max(last, parseInt(id.slice(4), 10));
  }
  return last + 1;
}

/**
 * Where an imported issue starts: the final state of the issue before it,
 * derived from that issue's last page. (issues.openingState only does this
 * for an issue with no pages yet, and an import files its renders first.)
 */
function openingOf(root, number, issue) {
  if (number <= 1) return { opens_from: null, file: null, previous: null };
  const previous = issueIdOf(number - 1);
  if (!S.ws.listPageIds(root, previous).length) return { opens_from: null, file: null, previous };
  const state = issues.ensureFinalState(root, previous, { forIssue: issue });
  const file = state.rel ? S.ws.abs(root, state.rel) : null;
  return { opens_from: state.rel, file: file && fs.existsSync(file) ? file : null, previous };
}

/** Split an issue's uploads into its pages, in order. */
function pagesOfIssue(project, entry) {
  const pages = [];
  for (const id of entry.files) {
    const upload = project.upload(id);
    if (!upload) throw new OpError('upload_missing', `An uploaded file of this import is gone (${id}). Upload it again.`);
    let found;
    try {
      found = comicPages().extractPages(fs.readFileSync(project.uploadFile(upload)), upload.name);
    } catch (err) {
      throw new OpError(err.code || 'pages_unreadable', err.message);
    }
    pages.push(...found.map((p, i) => Object.assign(p, { source: found.length > 1 ? `${upload.name}, page ${i + 1}` : upload.name })));
  }
  return pages;
}

function writeYamlFile(root, rel, doc, schema) {
  const file = S.ws.abs(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# Schema: schemas/${schema}.schema.json\n\n${S.yaml.stringify(doc)}`);
}

/** The generation record of an imported render: a person supplied it. */
function writeRecord(project, pageId, renderRel, source) {
  const root = project.root;
  const lang = project.settings().language;
  const id = `GEN_${pageId}_01`;
  const rel = `generations/${pageId}/${id}.yaml`;
  writeYamlFile(root, rel, {
    id,
    page: pageId,
    asset: null,
    provider: 'manual',
    model: 'unreported',
    kind: 'image',
    prompt_package: `PP_${pageId}_MANUAL`,
    output_render: `${pageId}_V01`,
    request: { summary: t(lang, 'record.imported.request', { source }), endpoint: null },
    response: { summary: t(lang, 'record.imported.summary', { source }), provider_job_id: null, error: null },
    media_files: [renderRel],
    cost: { currency: 'USD', amount: null, estimated: false, reported: false },
    seed: null,
    metadata_unavailable: ['model', 'cost', 'seed'],
    status: 'succeeded',
    notes: t(lang, 'record.imported.notes'),
    created_at: nowIso().replace(/\.\d{3}Z$/, 'Z'),
  }, 'generation-record');
  return rel;
}

/** The review of an imported render: the person's approval, with no check run by a tool. */
function writeReview(project, pageId, source) {
  const root = project.root;
  const lang = project.settings().language;
  const renderId = `${pageId}_V01`;
  const evidence = t(lang, 'review.imported.evidence', { source });
  const review = {
    page: pageId,
    render: renderId,
    supersedes: null,
    reviewer: 'human',
    independent: false,
    compared_against: { references: [], neighbors: [] },
    checks: Object.fromEntries(CHECK_KEYS.map((k) => [k, { result: 'not_applicable', evidence }])),
    findings: [],
    gates: { style_fidelity: 'pass', narrative_continuity: 'pass' },
    verdict: 'pass',
    repair_cycle: 0,
    reviewed_at: today(),
    human_approval: { status: 'approved', by: 'person', at: today() },
    notes: `[imported ${today()}: ${source}] ${t(lang, 'review.imported.note')}`,
  };
  const problems = S.schemaFindings('visual-review', review);
  if (problems.length) throw new OpError('review_invalid', `The review of ${renderId} is not valid: ${problems[0].path} ${problems[0].message}`);
  const file = S.ws.reviewFile(root, renderId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `# Schema: schemas/visual-review.schema.json\n\n${S.yaml.stringify(review)}`);
}

/** File a buffer as the next "<ENTITY>_REF_V##" reference of an entity. */
function fileReference(root, entityId, buffer, ext, { role, kind, notes }) {
  const assetId = nextReferenceId(root, entityId);
  const rel = `${S.assetPaths.refsDir(entityId)}/${assetId}${ext}`;
  const file = S.ws.abs(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer, { flag: 'wx' });
  registerAsset(root, {
    id: assetId,
    entity: entityId,
    kind,
    path: rel,
    status: 'approved',
    default_role: role,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    approved_by: 'person',
    approved_at: today(),
    notes,
  });
  return { id: assetId, path: rel };
}

/** The approved turnaround or full sheet of a character, or null. */
function masterOf(root, charId) {
  return identity.identityState(root, charId).master;
}

/** A crop box, padded by `m` (a little, by default) and kept inside the image; null when it is not a box. */
function cleanBox(box, m = 0.02) {
  if (!box || typeof box !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
  let { x, y, w, h } = { x: n(box.x), y: n(box.y), w: n(box.w), h: n(box.h) };
  if ([x, y, w, h].some(Number.isNaN) || w <= 0.02 || h <= 0.02) return null;
  x = Math.max(0, x - m);
  y = Math.max(0, y - m);
  w = Math.min(1 - x, w + 2 * m);
  h = Math.min(1 - y, h + 2 * m);
  return { x, y, w, h };
}

module.exports = {
  name: 'comic.import',
  params: [
    { name: 'issues', type: 'object[]', required: true, description: `The issues to import, in order, at most ${MAX_ISSUES}: [{ "files": [upload ids: a PDF, a CBZ or ZIP, or page images in order] }].` },
    { name: 'sources', type: 'string[]', required: false, description: 'Ids of uploaded text files: the script, the source text, notes on the cast.' },
    { name: 'notes', type: 'string', required: false, description: 'What the person says about the comic: who is who, what to keep in mind.' },
    { name: 'character_sheets', type: 'string[]', required: false, description: `Ids of uploaded images, at most ${MAX_SHEETS}: the character sheets the person already has (a turnaround, a full sheet, a cast board with several characters). Each one the reading matches to a character becomes its approved turnaround master.` },
    { name: 'sheets', type: 'boolean', required: false, description: 'Also draw a turnaround candidate of each main character that has no sheet, from the crops (needs a drawing tool). Default false.' },
  ],

  validate(params, { project }) {
    const list = params.issues;
    if (!Array.isArray(list) || !list.length || list.length > MAX_ISSUES) {
      throw bad(`"issues" must be a list of 1 to ${MAX_ISSUES} issues.`);
    }
    const out = [];
    for (const [i, entry] of list.entries()) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.files) || !entry.files.length) {
        throw bad(`Issue ${i + 1} needs "files": the uploaded PDF, CBZ or page images.`);
      }
      if (entry.files.length > MAX_PAGES) throw bad(`Issue ${i + 1} has more than ${MAX_PAGES} files.`);
      for (const id of entry.files) {
        const upload = typeof id === 'string' ? project.upload(id) : null;
        if (!upload) throw bad(`Issue ${i + 1} names an upload that does not exist: ${String(id).slice(0, 60)}.`);
        if (!['image', 'comic'].includes(upload.kind)) throw bad(`${upload.name} is not a comic file or an image.`);
      }
      out.push({ files: entry.files.slice() });
    }
    const first = firstFreeIssue(project.root);
    if (first + out.length - 1 > 999) throw new HttpError(409, 'too_many_issues', 'A project holds at most 999 issues.');
    return {
      issues: out,
      first_issue: first,
      sources: uploadIds(params, 'sources', project, 'source'),
      notes: str(params, 'notes', { max: 20000 }),
      character_sheets: uploadIds(params, 'character_sheets', project, 'image', MAX_SHEETS),
      sheets: bool(params, 'sheets', false),
    };
  },

  steps(params) {
    const list = [
      { id: 'pages', label: msg('step.import.pages') },
      { id: 'canon', label: msg('step.import.canon') },
      { id: 'look', label: msg('step.import.look') },
      ...((params.character_sheets || []).length ? [{ id: 'masters', label: msg('step.import.masters') }] : []),
      { id: 'crops', label: msg('step.import.crops') },
    ];
    params.issues.forEach((_, i) => {
      const n = params.first_issue + i;
      list.push(
        { id: `scenes-${n}`, label: msg('step.import.scenes', { n }) },
        { id: `plans-${n}`, label: msg('step.import.plans', { n }) },
        { id: `gates-${n}`, label: msg('step.import.gates', { n }) },
        { id: `fix-${n}`, label: msg('step.import.fix', { n }) },
      );
    });
    list.push({ id: 'renders', label: msg('step.import.renders') });
    list.push({ id: 'check', label: msg('step.check.files') });
    return list;
  },

  async run(ctx) {
    const { project, params } = ctx;
    const root = project.root;
    const lang = project.settings().language;
    const provider = pipeline.compileProvider(project, ctx.services.drivers);

    // 1. Pages: every page image filed as the first render of its page.
    const filed = await ctx.step('pages', (h) => {
      const out = [];
      params.issues.forEach((entry, i) => {
        const n = params.first_issue + i;
        const pages = pagesOfIssue(project, entry);
        if (!pages.length) throw new OpError('no_pages_found', `Issue ${n} has no pages.`);
        if (pages.length > 999) throw new OpError('too_many_pages', `Issue ${n} has more than 999 pages.`);
        const issue = issueIdOf(n);
        const list = pages.map((page, k) => {
          const pageId = pageIdOf(n, k + 1);
          if (S.ws.listRenders(root, pageId).length || S.ws.loadPage(root, pageId)) {
            throw new OpError('page_exists', `${pageId} already exists in this project.`);
          }
          const rel = `issues/${issue}/pages/${pageId}/renders/${pageId}_V01${extOf(page.format)}`;
          const file = S.ws.abs(root, rel);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, page.data, { flag: 'wx' });
          return { page: pageId, render: `${pageId}_V01`, file: rel, format: page.format, source: page.source, width: page.width, height: page.height };
        });
        h.log(`${issue}: ${list.length} page(s)`);
        out.push({ issue, number: n, pages: list });
      });
      h.note(msg('note.import.pages', { pages: out.reduce((s, x) => s + x.pages.length, 0), issues: out.length }));
      return out;
    });
    const pageList = (pages) => prompts.fileList(pages.map((p) => ({ path: S.ws.abs(root, p.file), note: `${p.page}, from ${p.source}` })));
    const allPages = filed.flatMap((x) => x.pages);

    // 2. Canon.
    const look = lookState(project);
    const projectDoc = S.ws.loadProject(root) || {};
    const lookId = look.lookId || looks.lookIdFor(projectDoc.title || 'imported');
    const sources = params.sources.map((id) => project.upload(id)).filter(Boolean);
    // The sheets the person already has, labelled S1, S2... for the reading to name them.
    const given = (params.character_sheets || []).map((id) => project.upload(id)).filter(Boolean)
      .map((upload, i) => ({ label: `S${i + 1}`, upload }));
    const canon = await ctx.step('canon', (h) => runAi(ctx, h, {
      verb: 'plan',
      kind: 'import.canon',
      vars: {
        pages: filed.map((x) => `${x.issue}:\n${pageList(x.pages)}`).join('\n'),
        sources: prompts.fileList(sources.map((u) => ({ path: project.uploadFile(u), note: u.name }))),
        character_sheets: prompts.fileList(given.map((s) => ({ path: project.uploadFile(s.upload), note: `${s.label}: ${s.upload.name}` }))),
        notes: params.notes,
        issue_list: filed.map((x) => `${x.issue} (${x.pages.length} pages)`).join(', '),
        write_style: !look.master,
        style_defined: !!look.master,
        look_id: lookId,
      },
      images: [...allPages.map((p) => S.ws.abs(root, p.file)), ...given.map((s) => project.uploadFile(s.upload))],
      fakeText: params.notes,
      pages: allPages.length,
    }), { verb: 'plan' });
    if (!look.master) project.saveState({ look_id: lookId });

    // 3. Look: the page that shows the style best becomes the look master.
    await ctx.step('look', (h) => {
      if (look.master) {
        h.note(msg('note.import.look_kept', { id: look.master.id }));
        return { kept: look.master.id };
      }
      const wanted = canon.data && typeof canon.data.look_page === 'string' ? canon.data.look_page : null;
      const page = allPages.find((p) => p.page === wanted) || allPages[0];
      const candidate = S.assetPaths.nextCandidate(root, lookId, 'LOOK', extOf(page.format));
      const buffer = fs.readFileSync(S.ws.abs(root, page.file));
      fs.mkdirSync(path.dirname(S.ws.abs(root, candidate.rel)), { recursive: true });
      fs.writeFileSync(S.ws.abs(root, candidate.rel), buffer, { flag: 'wx' });
      registerAsset(root, {
        id: candidate.id,
        entity: lookId,
        kind: 'look',
        path: candidate.rel,
        status: 'draft',
        default_role: 'style',
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        approved_by: null,
        approved_at: null,
        notes: t(lang, 'asset.note.import_look', { page: page.page, source: page.source }),
      });
      let approved;
      try {
        approved = S.approveAsset({ root, candidate: candidate.rel, by: 'person', note: t(lang, 'asset.note.import_look', { page: page.page, source: page.source }) });
      } catch (err) {
        throw new OpError(err.code || 'look_not_approved', err.message);
      }
      h.note(msg('note.import.look', { page: page.page }));
      return { page: page.page, candidate: candidate.id, master: approved.asset_id };
    });

    // 4. The sheets the person already has: each one the reading matched becomes that character's master.
    const masters = given.length ? await ctx.step('masters', async (h) => {
      h.setTool('person');
      const matched = canon.data && Array.isArray(canon.data.sheets) ? canon.data.sheets : [];
      const out = [];
      const left = [];
      for (const entry of matched) {
        const id = entry && typeof entry.id === 'string' ? entry.id : '';
        const label = entry && typeof entry.sheet === 'string' ? entry.sheet.trim().toUpperCase() : '';
        const sheet = given.find((s) => s.label === label);
        if (!sheet || !CHAR_RE.test(id) || !S.ws.loadCharacter(root, id)) continue;
        if (masterOf(root, id)) {
          left.push({ sheet: sheet.label, name: sheet.upload.name, character: id, reason: 'has_master' });
          h.log(`${id} already has an approved sheet: ${sheet.label} (${sheet.upload.name}) left out`);
          continue;
        }
        let buffer = fs.readFileSync(project.uploadFile(sheet.upload));
        let format = S.imageInfo(buffer).format;
        // A cast board shows several characters: the reading gives the part that shows this one.
        if (entry.box) {
          const box = cleanBox(entry.box, 0);
          const cut = box && format === 'png' ? comicPages().cropImage({ format, data: buffer }, box) : null;
          if (!cut) {
            left.push({ sheet: sheet.label, name: sheet.upload.name, character: id, reason: format === 'png' ? 'bad_box' : 'not_png' });
            h.log(`${sheet.label} (${sheet.upload.name}): the part that shows ${id} could not be cut out`);
            continue;
          }
          buffer = cut;
          format = 'png';
        }
        const note = t(lang, entry.box ? 'asset.note.import_sheet_part' : 'asset.note.import_sheet', { name: sheet.upload.name });
        const compiled = pipeline.compileSheet(root, id, 'manual', { sheet: 'turnaround' });
        const stored = await pipeline.draw(ctx, h, compiled.file, { providerModule: uploadProvider(buffer, format, sheet.upload.name, lang) });
        let approved;
        try {
          approved = S.approveAsset({ root, candidate: stored.file, by: 'person', note });
        } catch (err) {
          throw new OpError(err.code || 'sheet_not_approved', err.message);
        }
        out.push({ character: id, sheet: sheet.label, name: sheet.upload.name, candidate: stored.file, master: approved.asset_id, part: !!entry.box });
      }
      const used = new Set(out.map((m) => m.sheet));
      for (const s of given) {
        if (!used.has(s.label) && !left.some((l) => l.sheet === s.label)) left.push({ sheet: s.label, name: s.upload.name, character: null, reason: 'no_match' });
      }
      h.note(msg('note.import.masters', { n: out.length, given: given.length }));
      return { masters: out, left };
    }) : { masters: [], left: [] };

    // 5. Identity crops, for the characters with no sheet.
    const crops = await ctx.step('crops', (h) => {
      const marked = canon.data && Array.isArray(canon.data.characters) ? canon.data.characters : [];
      const out = [];
      const skipped = [];
      const byPage = new Map(allPages.map((p) => [p.page, p]));
      for (const entry of marked) {
        const id = entry && typeof entry.id === 'string' ? entry.id : '';
        if (!CHAR_RE.test(id) || !S.ws.loadCharacter(root, id)) continue;
        if (masterOf(root, id)) continue;
        for (const crop of (Array.isArray(entry.crops) ? entry.crops : []).slice(0, 4)) {
          const page = crop && byPage.get(crop.page);
          const box = cleanBox(crop && crop.box);
          if (!page || !box) continue;
          const image = { format: page.format, data: fs.readFileSync(S.ws.abs(root, page.file)) };
          const cut = comicPages().cropImage(image, box);
          if (!cut) {
            skipped.push({ character: id, page: page.page, reason: 'not_png' });
            continue;
          }
          const view = typeof crop.view === 'string' ? crop.view.replace(/[^a-z_]/g, '').slice(0, 20) : '';
          const ref = fileReference(root, id, cut, '.png', {
            role: 'identity',
            kind: 'detail',
            notes: t(lang, 'asset.note.import_crop', { page: page.page, view: view || '-' }),
          });
          out.push(Object.assign({ character: id, page: page.page, view: view || null }, ref));
        }
      }
      h.note(msg('note.import.crops', { n: out.length, characters: new Set(out.map((c) => c.character)).size }));
      if (skipped.length) h.log(`${skipped.length} crop(s) skipped: their page is not a PNG`);
      return { references: out, skipped };
    });

    // 6. Per issue: scenes, page files, gates.
    const results = [];
    for (const entry of filed) {
      const { issue, number, pages } = entry;
      const ids = pages.map((p) => p.page);
      // Inside the step, so the derived state of the issue before and issue.yaml are committed with it.
      const opening = await ctx.step(`scenes-${number}`, async (h) => {
        const o = openingOf(root, number, issue);
        if (o.file) h.log(`${issue} opens from ${o.opens_from}`);
        await runAi(ctx, h, {
          verb: 'plan',
          kind: 'import.breakdown',
          vars: {
            issue,
            pages: pageList(pages),
            page_list: ids,
            notes: params.notes,
            page_count: ids.length,
            first_page: ids[0],
            last_page: ids[ids.length - 1],
            opens_from: o.file ? o.opens_from : '',
            opens_from_file: o.file || '',
            previous_issue: o.previous || '',
            text: params.notes || `${issue}, imported`,
          },
          images: pages.map((p) => S.ws.abs(root, p.file)),
          fakeText: params.notes,
          pages: ids.length,
        });
        if (issues.keepOpensFrom(project, issue, o.file ? o.opens_from : null)) {
          h.log(`issue.yaml lost its opens_from: it was put back to ${o.opens_from}`);
        }
        return o;
      }, { verb: 'plan' });

      await ctx.step(`plans-${number}`, async (h) => {
        for (let k = 0; k < pages.length; k += BATCH) {
          const batch = pages.slice(k, k + BATCH);
          const batchIds = batch.map((p) => p.page);
          const chain = batchIds.map((id, j) => `${id}: enters_from ${j + k === 0 ? 'null' : ids[j + k - 1]}, exits_to ${ids[j + k + 1] || 'null'}`).join('; ');
          const written = () => batchIds.every((id) => {
            const doc = S.ws.loadPage(root, id);
            return doc && Array.isArray(doc.panels) && doc.panels.length;
          });
          // A retry carries on from the first batch that has no page files yet.
          if (written()) {
            h.log(`pages ${batchIds[0]} to ${batchIds[batchIds.length - 1]} are already written`);
            continue;
          }
          h.log(`pages ${batchIds[0]} to ${batchIds[batchIds.length - 1]}`);
          const call = () => runAi(ctx, h, {
            verb: 'plan',
            kind: 'import.pages',
            vars: {
              issue,
              page_ids: batchIds.join(', '),
              page_list: batchIds,
              pages: pageList(batch),
              previous_page: k ? ids[k - 1] : '',
              opens_from_file: k === 0 && opening.file ? opening.file : '',
              provider,
              chain,
              text: params.notes || `${issue}, imported`,
            },
            images: batch.map((p) => S.ws.abs(root, p.file)),
            fakeText: params.notes,
            pages: batch.length,
          });
          try {
            await call();
          } catch (err) {
            // The tool may give up after it wrote the files (it could not run something it wanted to).
            // The gates judge the files; only a batch with nothing written stops the import.
            if (err.code !== 'ai_reported_failure' || !written()) throw err;
            h.log(`the tool reported a failure but wrote the page files: the checks decide (${String(err.message).slice(0, 200)})`);
          }
        }
        const missing = ids.filter((id) => !S.ws.loadPage(root, id));
        if (missing.length) throw new OpError('pages_missing', `The page file was not written for ${missing.join(', ')}.`, undefined, { pages: missing });
        h.note(msg('note.import.plans', { n: ids.length }));
        return { pages: ids };
      }, { verb: 'plan' });

      const report = (h, result) => {
        for (const f of result.continuity.filter((x) => x.severity === 'error').slice(0, 30)) h.log(`continuity ${f.code} ${f.panel || f.page || ''}: ${f.message}`);
        for (const e of result.validation.errors.slice(0, 30)) h.log(`structure ${e.code} ${e.file}: ${e.message}`);
        h.note(result.errors ? msg('note.errors', { n: result.errors }) : msg('note.no_errors'));
      };
      // A canon file may already point at a page of an issue this import writes later (a
      // character's first appearance): that is not an error yet.
      const later = filed.filter((x) => x.number > number).flatMap((x) => x.pages.map((p) => p.page));
      const mechanical = () => {
        const result = pipeline.mechanical(root, issue, { provider });
        const pending = (e) => later.some((id) => String(e.message || '').includes(id) && !S.ws.loadPage(root, id));
        const kept = result.validation.errors.filter((e) => !pending(e));
        const dropped = result.validation.errors.length - kept.length;
        if (dropped) {
          result.validation = Object.assign({}, result.validation, { errors: kept });
          result.errors -= dropped;
          result.deferred = dropped;
        }
        return result;
      };
      let gates = await ctx.step(`gates-${number}`, (h) => {
        const result = mechanical();
        if (result.deferred) h.log(`${result.deferred} error(s) name pages of a later issue of this import: checked once those are written`);
        report(h, result);
        return result;
      });
      if (gates.errors) {
        const errors = [
          ...gates.continuity.filter((f) => f.severity === 'error').map((f) => `- ${f.code} at ${f.panel || f.page || f.issue}: ${f.message}${f.hint ? ` Fix: ${f.hint}` : ''}`),
          ...gates.validation.errors.map((e) => `- ${e.code} in ${e.file}: ${e.message}`),
        ].slice(0, 60).join('\n');
        await ctx.step(`fix-${number}`, async (h) => {
          await runAi(ctx, h, { verb: 'plan', kind: 'import.fix', vars: { issue, errors }, fakeText: params.notes });
          gates = mechanical();
          report(h, gates);
          return { errors: gates.errors };
        }, { verb: 'plan' });
      } else {
        ctx.skipStep(`fix-${number}`, msg('skip.no_errors'));
      }
      results.push({ issue, pages: ids, mechanical_errors: gates.errors });
    }

    // 7. Renders: record, review, approved page.
    const rendered = await ctx.step('renders', (h) => {
      const approvals = Object.assign({}, project.state().plan_approvals);
      let count = 0;
      for (const page of allPages) {
        const doc = S.ws.loadPage(root, page.page);
        if (!doc) continue;
        writeRecord(project, page.page, page.file, page.source);
        writeReview(project, page.page, page.source);
        pipeline.setPageState(root, page.page, { status: 'approved', current_render: page.render });
        approvals[page.page] = { hash: S.pipeline.hashPage(S.ws.loadPage(root, page.page)), at: nowIso() };
        count++;
      }
      project.saveState({ plan_approvals: approvals });
      h.note(msg('note.import.renders', { n: count }));
      return { pages: count };
    });

    // 8. Optional turnarounds from the crops, for the characters that still have no sheet.
    const drawn = [];
    if (params.sheets) {
      const characters = [...new Set(crops.references.map((c) => c.character))].filter((id) => !masterOf(root, id));
      let after = 'renders';
      for (const [i, id] of characters.entries()) {
        const prefix = `c${i + 1}-`;
        for (const step of sheets.steps('turnaround', prefix, id)) {
          ctx.addStep(step, { after });
          after = step.id;
        }
        drawn.push(Object.assign({ character: id }, await sheets.draw(ctx, id, 'turnaround', { prefix })));
      }
    }

    const check = await ctx.step('check', (h) => {
      const result = pipeline.mechanical(root, null, { provider });
      for (const e of result.validation.errors.slice(0, 20)) h.log(`error ${e.file}: ${e.message}`);
      h.note(result.errors ? msg('note.problems', { n: result.errors }) : msg('note.no_problems'));
      return { errors: result.validation.errors, continuity: result.continuity.filter((f) => f.severity === 'error') };
    });

    return {
      summary: canon.summary,
      decisions: canon.decisions,
      tool: canon.tool,
      issues: results,
      pages: rendered.pages,
      look_id: lookId,
      characters: S.ws.listEntityIds(root, 'characters').filter((id) => S.ws.loadCharacter(root, id)),
      masters: masters.masters,
      sheets_left: masters.left,
      references: crops.references,
      crops_skipped: crops.skipped,
      sheets: drawn,
      problems: check.errors,
      continuity: check.continuity,
    };
  },
};
