'use strict';
/**
 * Importing a finished comic (comic.import), in fake mode, and the page
 * extraction behind it (scripts/lib/comic-pages.js):
 *
 * 1. extractPages reads a PDF built by build-edition (raw Flate RGB), a
 *    PDF with a PNG predictor and an ASCII85 wrapper, a CBZ in natural
 *    order, and a single image; cropImage cuts a PNG and refuses a JPEG.
 * 2. A PDF and a CBZ upload as comics; a file that is not one is refused.
 * 3. The import of two issues: every page is a render with a record and a
 *    review by "human", the page is approved, the look master comes from
 *    the comic, the crops are identity references (not masters), issue 2
 *    opens from issue 1's final state, and the edition has no blockers.
 * 4. A second import adds the next issue after the existing ones, keeps the
 *    approved look and never overwrites a page.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { start } = require('../studio/test-support/harness');
const png = require('../scripts/lib/png');
const { buildPdf } = require('../scripts/lib/pdf');
const { createZip } = require('../scripts/lib/zip');
const { extractPages, cropImage, naturalCompare } = require('../scripts/lib/comic-pages');
const ws = require('../scripts/lib/workspace');
const yaml = require('../scripts/lib/yaml');

/** A small RGB page whose colour says which page it is. */
function pagePng(n, w = 40, h = 60) {
  const data = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    data[i * 3] = (n * 40) % 256;
    data[i * 3 + 1] = (i % w) * 4;
    data[i * 3 + 2] = 200;
  }
  return png.encode({ width: w, height: h, data, colorType: 'rgb' });
}

function firstRed(buffer) {
  return png.decode(buffer).data[0];
}

/** A one-page PDF whose image is Flate with a PNG predictor, wrapped in ASCII85. */
function predictorPdf(w, h) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    row[0] = 2; // Up filter
    for (let x = 0; x < w * 3; x++) row[1 + x] = y === 0 ? 7 : 0;
    rows.push(row);
  }
  const flate = zlib.deflateSync(Buffer.concat(rows));
  // ASCII85 encode
  let a85 = '';
  for (let i = 0; i < flate.length; i += 4) {
    const chunk = flate.subarray(i, i + 4);
    const padded = Buffer.concat([chunk, Buffer.alloc(4 - chunk.length)]);
    let v = padded.readUInt32BE(0);
    if (v === 0 && chunk.length === 4) {
      a85 += 'z';
      continue;
    }
    const digits = [];
    for (let k = 0; k < 5; k++) {
      digits.unshift(String.fromCharCode((v % 85) + 33));
      v = Math.floor(v / 85);
    }
    a85 += digits.join('').slice(0, chunk.length + 1);
  }
  a85 += '~>';
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 150] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCII85Decode /FlateDecode] /DecodeParms [null << /Predictor 15 /Colors 3 /Columns ${w} >>] /Length ${a85.length} >>\nstream\n${a85}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Length 30 >>\nstream\nq 100 0 0 150 0 0 cm /Im1 Do Q\nendstream\nendobj\n',
    'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
  ];
  return Buffer.from(parts.join(''), 'latin1');
}

function done(job, label) {
  assert.strictEqual(job.status, 'done', `${label}: ${job.status} ${JSON.stringify(job.error)}`);
  return job;
}

async function main() {
  const started = Date.now();

  // --- 1. extraction ------------------------------------------------------------------------
  const pngs = [1, 2, 3].map((n) => pagePng(n));
  const pdf = buildPdf(pngs.map((data) => ({ data })));
  let pages = extractPages(pdf, 'issue.pdf');
  assert.deepStrictEqual(pages.map((p) => [p.format, p.width, p.height]), [['png', 40, 60], ['png', 40, 60], ['png', 40, 60]]);
  assert.deepStrictEqual(pages.map((p) => firstRed(p.data)), [40, 80, 120], 'the PDF pages keep their order and pixels');

  pages = extractPages(predictorPdf(8, 4), 'predicted.pdf');
  assert.strictEqual(pages.length, 1);
  const decoded = png.decode(pages[0].data);
  assert.deepStrictEqual([decoded.width, decoded.height, decoded.data[0], decoded.data[decoded.data.length - 1]], [8, 4, 7, 7],
    'a predicted stream is wrapped as a PNG without decoding');

  const cbz = createZip([
    { name: 'pages/10.png', data: pngs[2] },
    { name: 'pages/2.png', data: pngs[1] },
    { name: '__MACOSX/._2.png', data: Buffer.from('x') },
    { name: 'pages/1.png', data: pngs[0] },
    { name: 'ComicInfo.xml', data: '<ComicInfo/>' },
  ]);
  pages = extractPages(cbz, 'issue.cbz');
  assert.deepStrictEqual(pages.map((p) => firstRed(p.data)), [40, 80, 120], 'a CBZ is read in natural name order');
  assert.ok(naturalCompare('2.png', '10.png') < 0);
  assert.strictEqual(extractPages(pngs[0], 'page.png').length, 1);
  assert.throws(() => extractPages(Buffer.from('hello'), 'notes.docx'), /PDF, a CBZ/);
  assert.throws(() => extractPages(createZip([{ name: 'a.txt', data: 'x' }]), 'empty.cbz'), (e) => e.code === 'no_pages_found');

  const crop = cropImage({ format: 'png', data: pngs[0] }, { x: 0.5, y: 0, w: 0.5, h: 0.5 });
  const cut = png.decode(crop);
  assert.deepStrictEqual([cut.width, cut.height, cut.data[1]], [20, 30, 80], 'the crop starts at the box, not at the corner');
  assert.strictEqual(cropImage({ format: 'jpeg', data: Buffer.alloc(10) }, { x: 0, y: 0, w: 1, h: 1 }), null);

  // --- 2-4. the studio --------------------------------------------------------------------------
  const s = await start();
  try {
    const created = await s.api('POST', '/api/projects', { title: 'Imported Story' });
    assert.strictEqual(created.status, 201, JSON.stringify(created.body));
    const id = created.body.project.id;
    const P = `/api/projects/${id}`;
    const root = path.join(s.home, id, 'production');

    // --- 2. uploads ----------------------------------------------------------------------------
    const pdfUp = await s.upload(id, 'issue-1.pdf', pdf, 'application/pdf');
    assert.strictEqual(pdfUp.kind, 'comic');
    const cbzUp = await s.upload(id, 'issue-2.cbz', cbz, 'application/zip');
    assert.strictEqual(cbzUp.kind, 'comic');
    const notes = await s.upload(id, 'script.txt', Buffer.from('Lead and Friend cross the city.'), 'text/plain');
    let r = await s.raw('POST', `${P}/uploads?name=fake.pdf`, Buffer.from('not a pdf at all'));
    assert.strictEqual(r.status, 415);

    r = await s.api('POST', `${P}/ops`, { op: 'comic.import', params: { issues: [] } });
    assert.deepStrictEqual([r.status, r.body.error.code], [400, 'bad_params']);
    r = await s.api('POST', `${P}/ops`, { op: 'comic.import', params: { issues: [{ files: [notes.id] }] } });
    assert.strictEqual(r.status, 400, 'a text file is not a page');

    // --- 3. two issues -------------------------------------------------------------------------
    const job = done(await s.runOp(id, 'comic.import', {
      issues: [{ files: [pdfUp.id] }, { files: [cbzUp.id] }],
      sources: [notes.id],
      notes: 'Lead is the tall one.',
    }), 'comic.import');
    const steps = job.steps.map((x) => x.id);
    for (const step of ['pages', 'canon', 'look', 'crops', 'scenes-1', 'plans-1', 'gates-1', 'scenes-2', 'plans-2', 'renders', 'check']) {
      assert.ok(steps.includes(step), `step ${step}`);
    }
    assert.deepStrictEqual(job.result.issues.map((x) => [x.issue, x.pages.length]), [['ISS_001', 3], ['ISS_002', 3]]);
    assert.strictEqual(job.steps.find((x) => x.id === 'fix-1').status, 'skipped',
      'a first appearance in issue 2 is not an error of issue 1 while issue 2 is still to be written');
    assert.strictEqual(ws.loadCharacter(root, 'CHAR_FRIEND').first_appearance, 'PG_002_001', 'and nothing removes it');
    assert.strictEqual(job.result.pages, 6);
    assert.deepStrictEqual(job.result.problems, [], JSON.stringify(job.result.problems));

    for (const pageId of ['PG_001_001', 'PG_001_003', 'PG_002_001', 'PG_002_003']) {
      const page = ws.loadPage(root, pageId);
      assert.deepStrictEqual([page.status, page.current_render], ['approved', `${pageId}_V01`], pageId);
      const review = ws.loadReview(root, `${pageId}_V01`);
      assert.deepStrictEqual([review.reviewer, review.verdict, review.human_approval.status], ['human', 'pass', 'approved']);
      assert.ok(Object.values(review.checks).every((c) => c.result === 'not_applicable' && /No tool checked it/.test(c.evidence)),
        'an imported page is not certified by a tool');
      const record = yaml.parse(fs.readFileSync(path.join(root, 'generations', pageId, `GEN_${pageId}_01.yaml`), 'utf8'));
      assert.deepStrictEqual([record.provider, record.status, record.model], ['manual', 'succeeded', 'unreported']);
    }
    assert.strictEqual(firstRed(fs.readFileSync(ws.renderFile(root, 'PG_002_003_V01'))), 120, 'CBZ page 10.png is page 3');

    // The look master is a page of the comic.
    const projectDoc = ws.loadProject(root);
    const lookMaster = projectDoc.style.look_refs[0];
    assert.ok(/_MASTER_V01$/.test(lookMaster), lookMaster);
    const assets = ws.loadReferenceAssets(root);
    assert.strictEqual(assets.get(lookMaster).status, 'approved');
    assert.ok(fs.readFileSync(path.join(root, assets.get(lookMaster).path)).equals(fs.readFileSync(ws.renderFile(root, 'PG_001_001_V01'))), 'the look master is page 1');

    // The crops are identity references of the characters, not masters.
    assert.deepStrictEqual(job.result.references.map((x) => x.id), ['CHAR_LEAD_REF_V01', 'CHAR_FRIEND_REF_V01']);
    assert.strictEqual(assets.get('CHAR_LEAD_REF_V01').default_role, 'identity');
    r = await s.api('GET', `${P}/characters/CHAR_LEAD`);
    assert.strictEqual(r.body.has_identity, false, 'a crop is a likeness source, not an identity');

    // The screens count an imported page apart from a page a tool checked.
    r = await s.api('GET', `${P}/issues/ISS_001`);
    assert.ok(r.body.pages.every((p) => p.imported === true && p.passes === true), JSON.stringify(r.body.pages.map((p) => [p.id, p.imported])));

    // Everything the import wrote is in the project's history.
    if (fs.existsSync(path.join(s.home, id, '.git'))) {
      const status = require('child_process').execFileSync('git', ['status', '--porcelain', '--', 'production'], { cwd: path.join(s.home, id), encoding: 'utf8' });
      assert.strictEqual(status.trim(), '', `files left out of the history:
${status}`);
    }

    // Issue 2 continues issue 1.
    assert.strictEqual(ws.loadIssue(root, 'ISS_002').opens_from, 'continuity/ISS_001.final-state.yaml');
    const plan = ws.loadYaml(path.join(root, 'story/series-plan.yaml'));
    assert.deepStrictEqual(plan.issues.map((x) => [x.id, x.page_budget, x.status]), [['ISS_001', 3, 'published'], ['ISS_002', 3, 'published']]);

    // Every page is ready for an edition.
    r = await s.api('GET', `${P}/publish`);
    if (r.status === 200 && r.body && Array.isArray(r.body.issues)) {
      const first = r.body.issues.find((x) => x.id === 'ISS_001' || x.issue === 'ISS_001');
      if (first && first.draft) assert.deepStrictEqual(first.draft.blockers || [], []);
    }
    const { draftEdition } = require('../scripts/build-edition');
    const draft = draftEdition({ root, issue: 'ISS_001' });
    assert.deepStrictEqual(draft.blockers, [], JSON.stringify(draft.blockers));

    // --- 3b. a tool that gives up after writing, and a retry after a real failure ----------------
    const gaveUp = await s.upload(id, 'giveup.png', pagePng(7), 'image/png');
    let other = done(await s.runOp(id, 'comic.import', { issues: [{ files: [gaveUp.id] }], notes: 'GIVEUP' }), 'import that gives up');
    assert.strictEqual(ws.loadPage(root, 'PG_003_001').status, 'approved', 'the files the tool wrote are judged by the checks');
    const once = await s.upload(id, 'once.png', pagePng(8), 'image/png');
    r = await s.api('POST', `${P}/ops`, { op: 'comic.import', params: { issues: [{ files: [once.id] }], notes: 'IMPORTFAILONCE' } });
    other = await s.waitJob(id, r.body.job.id);
    assert.strictEqual(other.status, 'failed');
    assert.strictEqual(other.retryable, true, 'a failed import can be retried');
    assert.strictEqual(other.steps.find((x) => x.id === 'plans-4').status, 'failed');
    r = await s.api('POST', `${P}/jobs/${other.id}/resume`, {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    other = done(await s.waitJob(id, other.id), 'retried import');
    assert.strictEqual(other.steps.find((x) => x.id === 'pages').status, 'done');
    assert.strictEqual(ws.loadPage(root, 'PG_004_001').status, 'approved', 'the retry finished the import');
    assert.strictEqual(ws.listRenders(root, 'PG_004_001').length, 1, 'the pages were filed once');
    r = await s.api('GET', `${P}/jobs/${job.id}`);
    assert.strictEqual((r.body.job || r.body).retryable, false, 'a finished import is not retryable');

    // --- 4. a later import -----------------------------------------------------------------------
    const more = await s.upload(id, 'issue-3.png', pagePng(5), 'image/png');
    const again = done(await s.runOp(id, 'comic.import', { issues: [{ files: [more.id] }] }), 'second import');
    assert.deepStrictEqual(again.result.issues.map((x) => x.issue), ['ISS_005']);
    assert.ok(again.steps.find((x) => x.id === 'look').note.includes(lookMaster), 'the approved look stays');
    assert.deepStrictEqual(ws.loadProject(root).style.look_refs, [lookMaster]);
    assert.strictEqual(ws.loadPage(root, 'PG_005_001').status, 'approved');

    // --- 5. the character sheets the person already has ---------------------------------------
    const leadSheet = pagePng(2, 60, 40);
    const sheetLead = await s.upload(id, 'lead-turnaround.png', leadSheet, 'image/png');
    const board = await s.upload(id, 'cast-board.png', pagePng(3, 80, 40), 'image/png');
    const stranger = await s.upload(id, 'someone-else.png', pagePng(4, 30, 30), 'image/png');
    r = await s.api('POST', `${P}/ops`, { op: 'comic.import', params: { issues: [{ files: [more.id] }], character_sheets: [notes.id] } });
    assert.strictEqual(r.status, 400, 'a text file is not a character sheet');
    const page6 = await s.upload(id, 'issue-6.png', pagePng(6), 'image/png');
    const withSheets = done(await s.runOp(id, 'comic.import', {
      issues: [{ files: [page6.id] }],
      character_sheets: [sheetLead.id, board.id, stranger.id],
    }), 'import with character sheets');
    assert.strictEqual(withSheets.steps.find((x) => x.id === 'masters').status, 'done');
    assert.deepStrictEqual(withSheets.result.masters.map((m) => [m.character, m.sheet, m.part]),
      [['CHAR_LEAD', 'S1', false], ['CHAR_FRIEND', 'S2', true]]);
    assert.deepStrictEqual(withSheets.result.sheets_left.map((x) => [x.sheet, x.reason]), [['S3', 'no_match']]);
    const after = ws.loadReferenceAssets(root);
    for (const m of withSheets.result.masters) {
      const master = after.get(m.master);
      assert.deepStrictEqual([master.status, master.kind, master.entity], ['approved', 'turnaround', m.character], m.master);
      r = await s.api('GET', `${P}/characters/${m.character}`);
      assert.deepStrictEqual([r.body.has_master, r.body.identity.master.id], [true, m.master], `${m.character} has its sheet as master`);
    }
    const leadMaster = fs.readFileSync(path.join(root, after.get(withSheets.result.masters[0].master).path));
    assert.ok(leadMaster.equals(leadSheet), 'a whole sheet is filed as it came');
    const friendMaster = png.decode(fs.readFileSync(path.join(root, after.get(withSheets.result.masters[1].master).path)));
    assert.deepStrictEqual([friendMaster.width, friendMaster.height], [40, 40], 'a board is cut to the part that shows the character');
    assert.deepStrictEqual(withSheets.result.references, [], 'a character with a sheet gets no crops');

    // --- 6. correcting an imported page --------------------------------------------------------
    const planFile = path.join(ws.pageDir(root, 'PG_006_001'), 'reference-plan.yaml');
    assert.ok(!fs.existsSync(planFile), 'the import writes no reference plan');
    const fix = done(await s.runOp(id, 'page.correct', {
      page: 'PG_006_001', render: 'PG_006_001_V01', text: 'The lamp should be lit.', path: 'edit',
    }), 'touch-up of an imported page');
    assert.strictEqual(fix.steps.find((x) => x.id === 'compile').status, 'done');
    assert.ok(fs.existsSync(planFile), 'the touch-up builds the missing reference plan first');
    if (fs.existsSync(path.join(s.home, id, '.git'))) {
      const status = require('child_process').execFileSync('git', ['status', '--porcelain', '--', 'production'], { cwd: path.join(s.home, id), encoding: 'utf8' });
      assert.strictEqual(status.trim(), '', `files left out of the history:\n${status}`);
    }
  } finally {
    await s.close();
  }
  console.log(`studio-import: ok (${Date.now() - started} ms)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
