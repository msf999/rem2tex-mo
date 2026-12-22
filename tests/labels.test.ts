import { runParagraphToTexConversion, runRem2TexConversion, runSelectionToTexConversion } from '../src/lib/rem2tex';
import { code, createFakeKb, editorCode, heading, pin, ref, suite, todo } from './fake-kb';

/** One of RemNote's own slot rems, and the definition of a property the author gave a tag. */
const remnoteSlot = { isPowerupSlot: async () => true };
const ownProperty = { isSlot: async () => true };
/** A plugin's row under a rem is flagged; the row of an author's own property is not. */
const pluginRow = { isPowerupProperty: async () => true };

/**
 * The author's words that are also RemNote's labels (2026-12-22). A heading's `Size` (`H1`–`H6`), a
 * code block's `Language` and `BoundHeight` and a todo's `Status` once leaked into exports, so every
 * text that was exactly one of them was dropped: a bullet that said only "H2" vanished without a
 * warning, and a heading called "H2" lost its `\section`. RemNote flags its own rems, so the export
 * now goes by the flags and never by the words. The rows below have the shape measured in the app.
 */
export async function run(): Promise<number> {
  const t = suite('words that are also RemNote labels');

  const LABELS = ['H1', 'H2', 'H6', 'Size', 'Language', 'BoundHeight'];

  /** A paper with one bullet or heading per case; the notes and slots live outside it. */
  function paperKb(preamble: any[] = ['\\documentclass{article}\n\\begin{document}']) {
    const kb = createFakeKb();
    kb.mk('noteH2', ['H2'], null);
    kb.mk('noteCO', ['CO'], null);
    kb.mk('noteStatus', ['Status'], null);
    kb.mk('noteBoth', [ref('noteH2'), ' then ', ref('noteCO'), ' then ', ref('noteH2')], null);
    kb.mk('slotSize', ['Size'], null, remnoteSlot);
    kb.mk('slotStatus', ['Status'], null, remnoteSlot);
    kb.mk('slotPriority', ['Priority'], null, remnoteSlot);
    kb.mk('slotCover', ['Cover'], null, remnoteSlot);
    kb.mk('defOutcome', ['Outcome'], null, ownProperty);
    kb.mk('paper', ['A Sample Paper'], null);
    kb.mk('pre', ['Preamble'], 'paper');
    kb.mk('pre1', preamble, 'pre', editorCode);
    return kb;
  }
  type Kb = ReturnType<typeof paperKb>;
  const row = (kb: Kb, id: string, slot: string, value: any[], parent: string, flags = {}) => {
    kb.mk(id, [ref(slot)], parent, flags).backText = value;
  };
  async function exportPaper(kb: Kb, end: any[] = ['\\end{document}']) {
    kb.mk('end', ['End'], 'paper');
    kb.mk('end1', end, 'end', editorCode);
    await runRem2TexConversion(kb.plugin, { parentRem: kb.rems.paper });
    return { latex: kb.captured.latex, lines: kb.captured.latex.split('\n'), log: kb.captured.log };
  }

  // ---------------------------------------------------------------- bullets, headings, references
  const kb = paperKb();
  LABELS.forEach((label, i) => {
    kb.mk(`s${i}`, [label], 'paper', heading);
    kb.mk(`b${i}`, [label], `s${i}`);
  });
  kb.mk('refs', ['References'], 'paper', heading);
  kb.mk('r1', ['We compare ', ref('noteCO'), ' with ', ref('noteH2'), ' here.'], 'refs');
  kb.mk('r2', ['The ', ref('noteStatus'), ' of the field.'], 'refs');
  kb.mk('r3', ['Fed ', ref('noteBoth'), ' in turn.'], 'refs');
  kb.mk('r4', ['Section~\\ref{', pin('s1'), '} covers it.'], 'refs');
  kb.mk('r5', [ref('noteH2')], 'refs');
  kb.mk('r6', ['As \\ref{', pin('noteCO'), '} and ', { i: 'm', text: 'H2', b: true }, ' show.'], 'refs');
  kb.mk('r7', ['H2\n', { i: 'm', text: '\\alpha', code: true, language: 'latex' }], 'refs');
  const words = await exportPaper(kb);
  for (const [i, label] of LABELS.entries()) {
    t.check(`a heading called "${label}" keeps its section`, words.latex.includes(`\\section{${label}}`), words.latex);
    t.check(`a bullet that says only "${label}" is exported`, words.lines.includes(label), words.latex);
    if (i === 0) t.check('…and no heading is reported as untitled', !words.log.includes('has no title'), words.log);
  }
  t.check('a reference to a note called "H2" reads as its words', words.latex.includes('We compare CO with H2 here.'), words.latex);
  t.check('…and one to a note called "Status"', words.latex.includes('The Status of the field.'), words.latex);
  t.check('…also the second time inside one reference', words.latex.includes('Fed H2 then CO then H2 in turn.'), words.latex);
  t.check('a bullet that is only such a reference is exported', words.lines.filter((line) => line === 'H2').length >= 2, words.latex);
  t.check('a pin to a heading called "H2" is filled in',
    words.latex.includes('Section~\\ref{sec:h2} covers it.') && words.latex.includes('\\section{H2}\\label{sec:h2}'), words.latex);
  t.check('a warning quotes "H2" as well', /and H2 show/.test(words.log), words.log);
  t.check('a line beside inline code is not lost', words.latex.includes('H2\n\\alpha'), words.latex);

  // ---------------------------------------------------------------- the code around the paper
  const typed = paperKb(['\\documentclass{article}\n\\newcommand{\\gas}{%\nH2\nSize\n}\n\\begin{document}\nLanguage']);
  typed.mk('s', ['Results'], 'paper', heading);
  typed.mk('b', ['Body.'], 's');
  const around = await exportPaper(typed, ['\\appendix\nH2\n\\end{document}\nfalse']);
  t.check('a line "H2" or "Size" in the Preamble block stays', around.latex.includes('\\gas}{%\nH2\nSize\n}\n\\begin{document}\nLanguage\n'), around.latex);
  t.check('…and in the End block, down to its last line', around.latex.endsWith('\\appendix\nH2\n\\end{document}\nfalse'), around.latex);

  // ---------------------------------------------------------------- RemNote's own rows still never export
  const rows = paperKb();
  row(rows, 'preRow', 'defOutcome', ['Draft'], 'pre');
  row(rows, 'preCodeRow', 'slotPriority', ['50'], 'pre1', pluginRow);
  row(rows, 'preSize', 'slotSize', ['H1'], 'pre', pluginRow);
  rows.mk('s', ['Results'], 'paper', heading);
  row(rows, 'sRow', 'slotSize', ['H1'], 's', pluginRow);
  rows.mk('b', ['Body text.'], 's');
  row(rows, 'bRow', 'defOutcome', ['Draft'], 'b');
  row(rows, 'bRow2', 'slotPriority', ['50'], 'b', pluginRow);
  row(rows, 'bRow3', 'slotCover', [{ i: 'i', url: 'x' }], 'b', pluginRow);
  row(rows, 'bRow4', 'defOutcome', [{ i: 'i', url: 'x' }], 'b');
  rows.mk('inText', ['Leaves ', ref('slotStatus'), 'no gap.'], 's');
  rows.mk('fig', [{ i: 'i', url: 'x' }], 's');
  rows.mk('figCode', ['\\begin{figure}\nH2\n\\end{figure}'], 'fig', editorCode);
  row(rows, 'figRow', 'defOutcome', ['Draft'], 'fig');
  const own = await exportPaper(rows);
  t.equal('no row, slot name or value reaches the paper', own.latex,
    '\\documentclass{article}\n\\begin{document}\n\n\\section{Results}\n\nBody text.\n\nLeaves no gap.\n\n' +
    '\\begin{figure}\nH2\n\\end{figure}\n\n\\end{document}');
  t.check('…and none is reported as left out', own.log.includes('Warnings (0)'), own.log);

  const bare = paperKb();
  bare.rems.pre1.text = [];
  row(bare, 'preSize', 'slotSize', ['H1'], 'pre', pluginRow);
  row(bare, 'preOutcome', 'defOutcome', ['Draft'], 'pre');
  bare.mk('s', ['Results'], 'paper', heading);
  const empty = await exportPaper(bare);
  t.check('a Preamble that holds only such rows is still empty', empty.log.includes('EMPTY_BOUNDARY_BLOCK'), empty.log);

  const near = paperKb();
  near.mk('n1', [ref('noteCO')], 'pre');
  near.mk('n2', [ref('defOutcome'), 'was measured twice.'], 'pre');
  near.mk('s', ['Results'], 'paper', heading);
  const noted = (await exportPaper(near)).lines.filter((line) => line.startsWith('% REM2TEX')).map((line) => line.split('): ')[1]);
  t.equal('a bullet that is only a reference to a note, or starts with one to a property, is not a row', noted.join(' | '), 'CO | was measured twice.');

  // ---------------------------------------------------------------- bullets taken for the Status row
  // A todo's Status once sat under it as a bullet holding nothing but a reference, so every such bullet
  // was skipped there, the author's own included.
  const todos = paperKb();
  todos.mk('open', ['Open questions'], 'paper', { ...heading, ...todo });
  row(todos, 'openStatus', 'slotStatus', ['Unfinished'], 'open', pluginRow);
  todos.mk('o1', [ref('noteCO')], 'open');
  todos.mk('o2', [pin('noteCO')], 'open', todo);
  todos.mk('o3', [pin('noteCO')], 'open');
  todos.mk('ask', ['Ask again'], 'paper', todo);
  row(todos, 'askStatus', 'slotStatus', ['Unfinished'], 'ask', pluginRow);
  todos.mk('a1', [pin('noteH2')], 'ask', todo);
  todos.mk('a2', [pin('noteCO')], 'ask');
  todos.mk('a3', ['H2'], 'ask');
  const tasks = await exportPaper(todos);
  t.equal('under a todo or a heading that is one, only RemNote’s own row is skipped',
    tasks.latex.split('\\begin{document}\n\n')[1],
    '\\section{Open questions}\n\nCO\n\n% TODO [ ] CO\n% TODO [ ] Ask again\n % TODO [ ] H2\n %  - H2\n\n\\end{document}');

  // ---------------------------------------------------------------- the other two commands
  const single = paperKb();
  single.mk('only', ['H2'], 'paper');
  single.mk('title', ['Size'], 'paper', heading);
  const exported = async (convert: () => Promise<unknown>): Promise<string> => {
    single.captured.latex = '(nothing)';
    try {
      await convert();
    } catch (error) {
      return String((error as { code?: string }).code ?? error);
    }
    return single.captured.latex;
  };
  t.equal('Convert Paragraph on a bullet that says "H2"',
    await exported(() => runParagraphToTexConversion(single.plugin, { paragraphRem: single.rems.only })), 'H2');
  t.equal('Convert Selection with a heading called "Size"',
    await exported(() => runSelectionToTexConversion(single.plugin, { selectedRemIds: ['only', 'title'] })), 'H2\n\n\\section{Size}');

  // A code block written by a plugin is still one, whatever its lines say.
  const block = paperKb();
  block.mk('c', [code('Size\n\\alpha_1\nlatex')], 'paper');
  t.check('a plugin-written block with such lines is exported as typed', (await exportPaper(block)).latex.includes('Size\n\\alpha_1\nlatex'), block.captured.latex);

  return t.failures();
}
