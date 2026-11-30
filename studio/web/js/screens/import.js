// Import a comic the person already finished: per issue, a PDF, a CBZ or the
// page images in order; optionally the character sheets the person already
// has, the script or source text, a few words about the comic, and a
// turnaround drawn from the crops for each main character with no sheet.
// The import runs as one job (comic.import).

import { h, mount } from '/js/dom.js';
import { t } from '/js/i18n.js';
import { screenHead } from '/js/components/bench.js';
import { textField, checkField, actionButton, notice, button } from '/js/components/ui.js';
import { uploader } from '/js/components/uploader.js';
import { queueOp } from '/js/components/ask.js';
import { toast } from '/js/components/toast.js';

export async function load() {
  return {};
}

export function view(ctx) {
  ctx.title = t('import.title');
  const base = `/p/${encodeURIComponent(ctx.projectId)}`;
  if (!ctx.ui.issueCount) ctx.ui.issueCount = 1;

  const issuesBox = h('div', { class: 'stack' });
  const uploaders = [];
  const paintIssues = () => {
    uploaders.splice(0);
    const blocks = [];
    for (let i = 0; i < ctx.ui.issueCount; i++) {
      const up = uploader(ctx, {
        kind: 'comic', key: `import-issue-${i}`,
        label: t('import.issue_pick', { n: i + 1 }),
        hint: i === 0 ? t('import.issue_hint') : null,
      });
      uploaders.push(up);
      blocks.push(h('section', { class: 'stack-s' }, h('h2', { class: 'panel-title' }, t('import.issue_title', { n: i + 1 })), up.el));
    }
    mount(issuesBox, blocks);
  };
  paintIssues();
  const addIssue = button(t('import.add_issue'), {
    icon: 'plus',
    onclick: () => {
      ctx.ui.issueCount = Math.min(12, ctx.ui.issueCount + 1);
      paintIssues();
    },
  });

  const charSheets = uploader(ctx, { kind: 'image', key: 'import-character-sheets', label: t('import.character_sheets_pick'), hint: t('import.character_sheets_hint') });
  const sources = uploader(ctx, { kind: 'text', key: 'import-sources', label: t('import.sources_pick'), hint: t('import.sources_hint') });
  const notes = textField({ label: t('import.notes_label'), multiline: true, rows: 3, optional: true, draft: ctx.draft('notes'), hint: t('import.notes_hint') });
  const sheets = checkField({ label: t('import.sheets_label'), hint: t('import.sheets_hint'), draft: ctx.draft('sheets') });
  const problem = h('div');

  const go = async () => {
    problem.replaceChildren();
    if (uploaders.some((u) => u.busy()) || sources.busy() || charSheets.busy()) {
      toast(t('import.wait_uploads'), { kind: 'warn' });
      return;
    }
    const issues = uploaders.map((u) => ({ files: u.ids() })).filter((x) => x.files.length);
    if (!issues.length) {
      problem.append(notice('bad', t('import.need_pages')));
      return;
    }
    const params = { issues };
    if (charSheets.ids().length) params.character_sheets = charSheets.ids();
    if (sources.ids().length) params.sources = sources.ids();
    if (notes.value.trim()) params.notes = notes.value.trim();
    if (sheets.value) params.sheets = true;
    await queueOp('comic.import', params);
    for (const u of uploaders) u.clear();
    sources.clear();
    charSheets.clear();
    notes.clear();
    ctx.ui.issueCount = 1;
    ctx.navigate(`${base}/pages`);
  };

  return h('div', { class: 'screen narrow' },
    screenHead({ title: t('import.title'), lede: t('import.lede'), back: { href: `${base}/pages`, label: t('screen.pages') } }),
    h('form', { class: 'stack', onsubmit: (e) => e.preventDefault() },
      issuesBox,
      h('div', { class: 'row' }, addIssue),
      h('section', { class: 'stack-s' }, h('h2', { class: 'panel-title' }, t('import.extra_title')), charSheets.el, sources.el, notes.el, sheets.el),
      notice('info', t('import.what_happens')),
      problem,
      h('div', { class: 'row' }, actionButton(t('import.go'), go, { kind: 'primary', large: true }))));
}
