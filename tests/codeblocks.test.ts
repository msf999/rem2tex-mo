import {
  previewRem2TexConvert,
  runParagraphToTexConversion,
  runRem2TexConversion,
  runRem2TexConvert,
  runSelectionToTexConversion,
} from '../src/lib/rem2tex';
import { code, createFakeKb, deadRef, editorCode, heading, pin, ref, suite, todo } from './fake-kb';

type Kb = ReturnType<typeof createFakeKb>;
type Body = Array<[string, unknown[], Record<string, unknown>?, string?]>;

/**
 * Code blocks made in RemNote's editor (2026-12-22). RemNote stores one as ordinary text and marks the
 * REM as code; `richText.code()`, which the other suites use, marks the text instead. Only the second
 * kind was recognised, so a block typed by hand was escaped like prose, and one starting with a `%`
 * line was commented out whole, without a warning.
 */
export async function run(): Promise<number> {
  const t = suite('code blocks made in the editor');

  /** A paper whose `Results` heading holds `body` (id, text, extra, parent), beside a small Zotero tree. */
  function paperKb(body: Body, preamble?: Body): Kb {
    const kb = createFakeKb();
    kb.mk('z', ['Zotero'], null);
    kb.mk('items', ['Items'], 'z');
    kb.mk('A', ['smith2020'], 'items');
    kb.mk('B', ['jones2019'], 'items');
    kb.mk('note', ['a note to self'], null);
    kb.mk('term', ['band_gap'], null);
    kb.mk('paper', ['A Sample Paper'], null);
    kb.mk('pre', ['Preamble'], 'paper');
    for (const [id, text, extra] of preamble ?? [['pre1', ['\\documentclass{article}\n\\begin{document}'], editorCode]]) {
      kb.mk(id, text as any[], 'pre', extra);
    }
    kb.mk('results', ['Results'], 'paper', heading);
    for (const [id, text, extra, parent] of body) kb.mk(id, text as any[], parent ?? 'results', extra);
    kb.mk('end', ['End'], 'paper');
    kb.mk('end1', ['\\end{document}'], 'end', editorCode);
    return kb;
  }

  async function exportPaper(kb: Kb): Promise<{ latex: string; body: string; log: string; warnings: number }> {
    const result = await runRem2TexConversion(kb.plugin, { parentRem: kb.rems.paper });
    const latex = kb.captured.latex;
    const start = latex.indexOf('\\section{Results}');
    const end = latex.lastIndexOf('\\end{document}');
    return {
      latex,
      body: latex.slice(start === -1 ? 0 : start, end === -1 ? undefined : end).replace('\\section{Results}', '').trim(),
      log: kb.captured.log,
      warnings: result.warningCount,
    };
  }

  const TABLE = [
    '% source: run 12',
    '{\\small',
    '\\begin{tabular}{ll}',
    'x_1 & 50\\% \\\\',
    '\\end{tabular}}',
  ].join('\n');

  // ---------------------------------------------------------------- the reported failures
  const reported = await exportPaper(
    paperKb([
      ['p1', ['Before & after.']],
      ['c1', [TABLE], editorCode],
      ['p2', ['50% done, x_1']],
      ['p3', ['% a comment written as a bullet']],
    ])
  );
  t.equal(
    'a block starting with a % line is exported as typed, and prose around it still is prose',
    reported.body,
    ['Before \\& after.', '', TABLE, '', '50\\% done, x\\_1', '', '% a comment written as a bullet'].join('\n')
  );
  t.check(
    'the Log counts it as a raw code block, not as a paragraph or a % comment',
    /Paragraphs: 2; raw code blocks: 1;/.test(reported.log) && /% comment rems: 1$/m.test(reported.log),
    reported.log
  );

  // ---------------------------------------------------------------- the same as a block a plugin wrote
  const SHAPES: Record<string, string> = {
    'a % line first': TABLE,
    'a group with a size command': '{\\small x_1 & y^2}',
    'bare special characters': 'x_1 & 50% # $5 ~ ^',
    'a figure': '\\begin{figure}\n\\caption{Gap_1 & strain}\n\\label{fig:gap}\n\\end{figure}\nSee \\ref{fig:gap}.',
    'two paragraphs that end and start with a citation': 'First \\cite{smith2020}\n\n\\cite{jones2019} second.',
    'a citation beside one that covers it': '\\citet{smith2020} \\cite{smith2020}',
    'indented lines and a tab': '\\begin{itemize}\n    \\item a_1\n\t\\item b_2\n\\end{itemize}',
    'only a % line': '% nothing but a comment',
  };
  for (const [name, text] of Object.entries(SHAPES)) {
    const typed = await exportPaper(paperKb([['c', [text], editorCode]]));
    const written = await exportPaper(paperKb([['c', [code(text)]]]));
    t.equal(`verbatim: ${name}`, typed.body, text);
    t.check(`…and exactly like a block a plugin wrote`, typed.latex === written.latex, `${typed.latex}\n--- vs ---\n${written.latex}`);
  }

  // ---------------------------------------------------------------- where the block sits
  const nested = await exportPaper(
    paperKb([
      ['p', ['The table:']],
      ['c', [TABLE], editorCode, 'p'],
      ['cc', ['A note under the block, 5%.'], undefined, 'c'],
    ])
  );
  t.equal(
    'under a prose rem it starts its own paragraph, and its own children still follow it',
    nested.body,
    ['The table:', '', TABLE, '', 'A note under the block, 5\\%.'].join('\n')
  );

  const underTodo = await exportPaper(
    paperKb([
      ['td', ['Check this table'], todo],
      ['c', [TABLE], editorCode, 'td'],
    ])
  );
  t.check(
    'under a todo it stays commented out, line by line',
    underTodo.body.split('\n').every((line) => /^\s*%/.test(line)) && /% \\begin\{tabular\}\{ll\}/.test(underTodo.body),
    underTodo.body
  );

  // ---------------------------------------------------------------- what a block can hold besides text
  const holding = await exportPaper(
    paperKb([
      ['fig', ['\\begin{figure}\n\\caption{Gap}\n\\label{fig:gap}\n\\end{figure}'], editorCode],
      [
        'c',
        [
          '% see Figure~\\ref{',
          pin('fig'),
          '}\n{\\small \\cite{',
          ref('A'),
          '} and \\cite{',
          pin('B'),
          '}, x_1',
          pin('note'),
          ', ',
          ref('term'),
          ' & ',
          { i: 'x', text: 'E_g' },
          '}\nFigure~\\ref{',
          pin('fig'),
          '}',
        ],
        editorCode,
      ],
    ])
  );
  t.check(
    'references inside it are filled in as in prose, and nothing around them is escaped or commented out',
    holding.body.endsWith(
      '% see Figure~\\ref{fig:gap}\n{\\small \\cite{smith2020} and \\cite{jones2019}, x_1, band_gap & $E_g$}\nFigure~\\ref{fig:gap}'
    ),
    holding.body
  );
  t.check('…with no warning', holding.warnings === 0, holding.log);

  const paragraphs = await exportPaper(
    paperKb([
      [
        'c',
        ['First \\cite{smith2020}\n\n\\cite{jones2019} second.\n \n\\textbf{Third} \\cite{', ref('A'), pin('B'), '} x_1.\n\n\\citet{smith2020} \\cite{smith2020}'],
        editorCode,
      ],
    ])
  );
  t.equal(
    'a reference in one paragraph leaves the citations typed in the others alone',
    paragraphs.body,
    'First \\cite{smith2020}\n\n\\cite{jones2019} second.\n \n\\textbf{Third} \\cite{smith2020, jones2019} x_1.\n\n\\citet{smith2020} \\cite{smith2020}'
  );

  const dead = await exportPaper(paperKb([['c', ['{\\small \\cite{', deadRef('Zotero | Items | lost2001'), '} x_1}'], editorCode]]));
  t.check(
    'a deleted Zotero item is still recovered inside a block, with its warning',
    dead.body === '{\\small \\cite{lost2001} x_1}' && dead.warnings === 1,
    dead.body + '\n' + dead.log
  );

  // ---------------------------------------------------------------- Preamble and End
  const mixed = await exportPaper(
    paperKb(
      [['p', ['Hello.']]],
      [
        ['pre1', ['\\documentclass{article}\n\\newcommand{\\R}{\\mathbb{R}} % ', ref('term'), '\n\\begin{document}'], editorCode],
        ['pre2', ['remember to check the margins']],
      ]
    )
  );
  t.check(
    'a note beside the Preamble block becomes a % REM2TEX comment, as beside any code block',
    mixed.latex.startsWith(
      '\\documentclass{article}\n\\newcommand{\\R}{\\mathbb{R}} % band_gap\n\\begin{document}\n% REM2TEX: plain-text rem under Preamble not exported'
    ) && mixed.warnings === 1,
    mixed.latex + '\n' + mixed.log
  );

  // ---------------------------------------------------------------- figures
  const FIGURE = '\\begin{figure}\n\\caption{From \\cite{smith2020}\\cite{jones2019}}\n\\label{fig:map}\n\\end{figure}';
  const image = await exportPaper(
    paperKb([
      ['img', [{ i: 'i', url: 'x.png' }]],
      ['imgFig', [FIGURE], editorCode, 'img'],
      ['img2', [{ i: 'i', url: 'y.png' }]],
      ['img2Fig', ['\\begin{figure}\n\\caption{Like \\ref{', pin('img'), '}, but larger_1}\n\\label{fig:map2}\n\\end{figure}'], editorCode, 'img2'],
      ['p', ['As \\ref{', pin('img'), '} and \\ref{', pin('imgFig'), '} and \\ref{', pin('img2'), '} show.']],
    ])
  );
  t.check('a figure block under an image is exported as typed', image.body.includes(FIGURE), image.body);
  t.check(
    'a pin inside one is filled in, and pins to the image or the block give its label',
    image.body.includes('Like \\ref{fig:map}, but larger_1') &&
      image.body.includes('As \\ref{fig:map} and \\ref{fig:map} and \\ref{fig:map2} show.') &&
      image.warnings === 0,
    image.body + '\n' + image.log
  );

  const unlabelled = await exportPaper(
    paperKb([
      ['fig', ['\\begin{figure}\n\\caption{A nameless figure}\n\\end{figure}'], editorCode],
      ['p', ['As \\ref{', pin('fig'), '} shows.']],
    ])
  );
  t.check(
    'a pin to a figure block without a label is warned about by its caption',
    /it points at:\s+· Figure "A nameless figure"/.test(unlabelled.log),
    unlabelled.log
  );

  // ---------------------------------------------------------------- the citekey rewrite
  const rewriteKb = paperKb([
    ['prose', ['Shown before', pin('A'), '.']],
    ['c', ['{\\small Shown before ', pin('B'), '}'], editorCode],
  ]);
  const preview = await previewRem2TexConvert(rewriteKb.plugin, { kind: 'paper', targetRemId: 'paper' });
  t.check(
    'the rewrite never touches a code block, only the prose beside it',
    preview.pinRows.map((row) => row.remId).join() === 'prose',
    JSON.stringify(preview.pinRows.map((row) => [row.remId, row.keys]))
  );
  await runRem2TexConvert(rewriteKb.plugin, { kind: 'paper', targetRemId: 'paper', pinRows: preview.pinRows });
  t.check(
    '…so its pin is exported as a citation from an unchanged rem',
    rewriteKb.captured.latex.includes('{\\small Shown before \\cite{jones2019}}') && rewriteKb.rems.c.text.length === 3,
    rewriteKb.captured.latex
  );

  // ---------------------------------------------------------------- headings, the other commands, failures
  const headings = await exportPaper(
    paperKb([
      ['h1', ['\\subsection{Further_1 results}'], { ...editorCode, ...heading }],
      ['h2', [code('\\subsection{More results}')], heading],
      ['h3', ['Plain title, 5%'], { ...editorCode, ...heading }],
    ])
  );
  t.equal(
    'a block in a heading style is still a heading, and a command typed in it is not wrapped again',
    headings.body,
    ['\\subsection{Further_1 results}', '', '\\subsection{More results}', '', '\\subsection{Plain title, 5\\%}'].join('\n')
  );

  const other = paperKb([['c', ['% numbers\n{\\small \\cite{jones2019} then \\cite{smith2020}}'], editorCode]]);
  await runParagraphToTexConversion(other.plugin, { paragraphRem: other.rems.c });
  t.equal('Convert Paragraph on the block itself', other.captured.latex, '% numbers\n{\\small \\cite{jones2019} then \\cite{smith2020}}');
  await runSelectionToTexConversion(other.plugin, { selectedRemIds: ['c'] });
  t.check(
    'Convert Selection numbers the citations in it',
    other.captured.latex.startsWith('% numbers\n{\\small [1] then [2]}\n'),
    other.captured.latex
  );

  const failing = await exportPaper(
    paperKb([
      ['c', ['x_1 & y'], { isCode: async () => { throw new Error('no such call'); } }],
      ['p', ['Still here.']],
    ])
  );
  t.equal('a RemNote that cannot say whether a rem is code does not stop the export', failing.body, 'x\\_1 \\& y\n\nStill here.');

  return t.failures();
}
