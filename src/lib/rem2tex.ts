import type { RNPlugin, PluginRem as Rem } from '@remnote/plugin-sdk';

const REQUIRED_PREAMBLE_NAME = 'Preamble';
const REQUIRED_END_NAME = 'End';
const HEADING_COMMANDS = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];

/**
 * The sectioning command a heading's title ALREADY is, when the author typed the whole thing
 * themselves (`\subsection{Further Results}`), or undefined when it is ordinary prose.
 *
 * Wrapping such a title again produced `\subsection{\subsection{…}}`, which LaTeX cannot typeset
 * (seen in a real export, 2026-10-12). The whole title must be the one command, so prose that
 * merely mentions a command, or text after the closing brace, is NOT treated as one.
 */
function typedSectioningCommand(title: string): { command: string; level: number } | undefined {
  const trimmed = title.trim();
  const match = /^\\(section|subsection|subsubsection|paragraph|subparagraph)\*?\s*\{/.exec(trimmed);
  if (!match) return undefined;
  const open = trimmed.indexOf('{', match[0].length - 1);
  if (open === -1) return undefined;
  // `findMatchingGroup` returns the index JUST PAST the closing brace, and is escape-aware.
  const close = findMatchingGroup(trimmed, open, '{', '}');
  if (close === -1 || close !== trimmed.length) return undefined;
  const command = match[1];
  return { command, level: HEADING_COMMANDS.indexOf(command) + 1 };
}
export type Rem2TexTodoExportMode = 'all' | 'unfinished' | 'none';
export type Rem2TexConversionContext = {
  hierarchyRemIds: Set<string>;
  /** Root rem where /rem2tex was launched; used for relative error hierarchy paths. */
  rootRemId?: string;
  /** Controls whether todos are emitted as `% TODO ...` comments. */
  todoExportMode?: Rem2TexTodoExportMode;
  /**
   * Rem IDs whose subtrees are skipped during serialization (e.g. prior “paragraph export”
   * nodes stored under the source rem so they are not re-emitted as body text).
   */
  skipRemSubtreeIds?: Set<string>;
  /** Paper conversions record what happened here; the paragraph command has no log. */
  log?: Rem2TexLog;
  /** Rems tagged `Rem2Tex-ignore` (see `loadIgnoredRemIds`); undefined = no tag rem exists. */
  ignoredRemIds?: Set<string>;
  /**
   * Citekey -> the `Zotero/Items` doc the citation came from, filled by the flattener as it emits
   * `\cite{key}`. Set only by the numbered-selection export, which needs the doc to read Remzot's
   * metadata slots for the bibliography. A lookup map, NOT the numbering: numbers are assigned
   * later, from the assembled document (see `renumberCitations`).
   */
  citationItemDocs?: Map<string, Rem>;
  /**
   * Cross-reference state: label pins and generated heading labels (every export), and — when
   * `check` is set, i.e. for a paper — the labels and references the `\ref` check reads.
   */
  crossRefs?: Rem2TexCrossRefs;
};

/** Best-effort `\title`, `\author`, `\documentclass{…}` from raw preamble text (for the log). */
export function parsePreambleLatexMetadata(preamble: string): {
  title: string;
  author: string;
  documentClass: string;
} {
  const documentClass =
    preamble.match(/\\documentclass(?:\[[^\]]*\])?\s*\{([^}]+)\}/)?.[1]?.trim() ?? '';
  const titleM = preamble.match(/\\title\s*\{([^}]*)\}/);
  const authorM = preamble.match(/\\author\s*\{([^}]*)\}/);
  return {
    title: titleM?.[1]?.trim() ?? '',
    author: authorM?.[1]?.trim() ?? '',
    documentClass,
  };
}

/** Enclosing `\section` / `\subsection` titles of the rem being converted (for error reports). */
export type Rem2TexOutlineLocation = {
  section?: string;
  subsection?: string;
};

export type Rem2TexConversionErrorOptions = {
  code: string;
  headline: string;
  whatHappened: string;
  technicalDetail?: string;
  location?: Rem2TexOutlineLocation;
  sourceRemId?: string;
  sourceRemTextPreview?: string;
  /** Display title of the rem being converted (may differ from preview text). */
  sourceRemTitle?: string;
  /** Hierarchy path from paper root to source rem (excluding root). */
  sourceRemHierarchy?: string[];
  hints?: string[];
};

/**
 * Structured export failure. Phase A errors (no focused rem, not a paper) are thrown to the command
 * and toasted; phase B errors (boundary blocks, body conversion) are written into the Log block of
 * the export rem. `REM_CONVERSION_FAILED` wraps unexpected errors with the failing rem's context
 * (`enrichConversionErrorWithSourceRem`).
 */
export class Rem2TexConversionError extends Error {
  readonly code: string;
  readonly headline: string;
  readonly whatHappened: string;
  readonly technicalDetail?: string;
  readonly location?: Rem2TexOutlineLocation;
  readonly sourceRemId?: string;
  readonly sourceRemTextPreview?: string;
  readonly sourceRemTitle?: string;
  readonly sourceRemHierarchy?: string[];
  readonly hints: string[];

  constructor(opts: Rem2TexConversionErrorOptions) {
    const parts = [opts.whatHappened, opts.technicalDetail].filter(
      (p): p is string => typeof p === 'string' && p.length > 0
    );
    super(parts.join(' ') || opts.headline);
    this.name = 'Rem2TexConversionError';
    this.code = opts.code;
    this.headline = opts.headline;
    this.whatHappened = opts.whatHappened;
    this.technicalDetail = opts.technicalDetail;
    this.location = opts.location;
    this.sourceRemId = opts.sourceRemId;
    this.sourceRemTextPreview = opts.sourceRemTextPreview;
    this.sourceRemTitle = opts.sourceRemTitle;
    this.sourceRemHierarchy = opts.sourceRemHierarchy;
    this.hints = opts.hints ?? [];
  }
}

export function isRem2TexConversionError(e: unknown): e is Rem2TexConversionError {
  return e instanceof Rem2TexConversionError;
}

/** Hints for failures that are not one of the typed, user-fixable conversion errors. */
const GENERIC_ERROR_HINTS = [
  'This is not one of the known authoring problems. Copy this log and share it when asking for help.',
  'Retry once; if it stops at the same place again, run `/rem2tex-paragraph` on the section named above to narrow it down.',
];

/**
 * Human-readable record of one paper conversion. Written as a `text` code block next to the Paper
 * block under the export rem, so the outline itself is the audit trail (there is no popup).
 */
/**
 * One warning, with the REASON separated from the quoted content and the outline path.
 *
 * These used to be one flat sentence per warning, which put the reason in the middle of a wall of
 * quoted titles and a long path, and was hard to read (2026-10-09). Both renderers — the Log code
 * block and the popup callout — lay the parts out themselves, so the split has to live here.
 */
/**
 * A reference whose target rem no longer exists, recorded by the flattener and drained by
 * `serializeNode` — which is the only place that knows WHICH rem the reference sat in, and so the
 * only place that can name a location in the warning.
 */
export type Rem2TexDanglingReference = {
  /** What RemNote still remembers the deleted rem was called (`textOfDeletedRem`). */
  remembered: string;
  /** The citation emitted in its place, when the breadcrumb identified a `Zotero/Items` entry. */
  recoveredCitation?: string;
};

export type Rem2TexWarning = {
  /** Why this is a warning: one sentence, with no quoted content and no path in it. */
  reason: string;
  /** What it happened to, already quoted — e.g. `Todo "Todo1"`. */
  subject?: string;
  /** Outline path to that rem, each segment shortened for reading. */
  path?: string;
  /** A short label introducing `quotes` — e.g. `now missing from the paper`. */
  quotesLabel?: string;
  /** The quoted content itself: dropped rem titles, a dropped caption, a dropped line. */
  quotes?: string[];
};

/** Longest a single outline-path segment may be in a warning before it is elided. */
const WARNING_PATH_SEGMENT_MAX = 42;
/** Longest a quoted excerpt may be in a warning. */
const WARNING_QUOTE_MAX = 160;
/** Longest the named rem may be — shorter than a quote, because it is a label, not content. */
const WARNING_SUBJECT_MAX = 90;

export class Rem2TexLog {
  readonly startedAt = new Date();
  readonly warnings: Rem2TexWarning[] = [];
  /** Dangling references seen since the last drain; see `Rem2TexDanglingReference`. */
  private pendingDangling: Rem2TexDanglingReference[] = [];
  readonly counts = {
    headings: 0,
    paragraphs: 0,
    codeBlocks: 0,
    mediaBlocks: 0,
    todoComments: 0,
    todosSkipped: 0,
    commentRems: 0,
    citations: 0,
    pinsDropped: 0,
    /** Rem2Tex's own export rems / folder found inside the body and skipped. */
    outputRemsSkipped: 0,
  };
  readonly citationKeys = new Set<string>();
  /** Rems (title + path) skipped because they carry the `Rem2Tex-ignore` tag. */
  readonly ignoredRems: string[] = [];
  private readonly sections: Array<{ title: string; lines: string[] }> = [];

  section(title: string): void {
    this.sections.push({ title, lines: [] });
  }

  ignored(description: string): void {
    this.ignoredRems.push(description);
  }

  info(line: string): void {
    if (this.sections.length === 0) this.section('General');
    this.sections[this.sections.length - 1].lines.push(line);
  }

  warn(warning: Rem2TexWarning): void {
    this.warnings.push(warning);
  }

  danglingReference(entry: Rem2TexDanglingReference): void {
    this.pendingDangling.push(entry);
  }

  /** Hand over everything recorded since the last call, so the caller can warn with its own path. */
  takeDanglingReferences(): Rem2TexDanglingReference[] {
    const taken = this.pendingDangling;
    this.pendingDangling = [];
    return taken;
  }

  citation(citeCommand: string): void {
    this.counts.citations += 1;
    const key = citeCommand.match(/\\cite\{([^}]*)\}/)?.[1]?.trim();
    if (key) this.citationKeys.add(key);
  }

  pinDropped(): void {
    this.counts.pinsDropped += 1;
  }

  toText(result: { status: 'success'; latexLineCount: number } | { status: 'failed'; error: unknown }): string {
    const out: string[] = ['Rem2Tex conversion log', '======================'];
    out.push(`Started:  ${toOutputTimestamp(this.startedAt)}`);
    out.push(`Duration: ${((Date.now() - this.startedAt.getTime()) / 1000).toFixed(1)} s`);
    for (const s of this.sections) {
      out.push('', s.title, '-'.repeat(s.title.length));
      for (const line of s.lines) out.push(`- ${line}`);
    }
    const c = this.counts;
    out.push('', 'Conversion summary', '------------------');
    out.push(`- Headings: ${c.headings}`);
    out.push(`- Paragraphs: ${c.paragraphs}; raw code blocks: ${c.codeBlocks}; figure/table blocks: ${c.mediaBlocks}`);
    out.push(
      `- Citations: ${c.citations}${this.citationKeys.size > 0 ? ` (keys: ${[...this.citationKeys].join(', ')})` : ''}`
    );
    out.push(`- Pins dropped from prose (not Zotero items): ${c.pinsDropped}`);
    out.push(`- Todo comments: ${c.todoComments} exported, ${c.todosSkipped} skipped by the todo mode`);
    out.push(`- % comment rems: ${c.commentRems}`);
    out.push(`- Rems skipped by the ${REM2TEX_IGNORE_TAG} tag (with their subtrees): ${this.ignoredRems.length}`);
    if (c.outputRemsSkipped > 0) {
      out.push(`- Earlier Rem2Tex export rems found inside the body and skipped: ${c.outputRemsSkipped}`);
    }
    if (this.ignoredRems.length > 0) {
      const ignoredTitle = `Skipped by ${REM2TEX_IGNORE_TAG} (${this.ignoredRems.length})`;
      out.push('', ignoredTitle, '-'.repeat(ignoredTitle.length));
      for (const r of this.ignoredRems) out.push(`- ${r}`);
    }
    const warningsTitle = `Warnings (${this.warnings.length})`;
    out.push('', warningsTitle, '-'.repeat(warningsTitle.length));
    if (this.warnings.length === 0) out.push('- none');
    for (const w of this.warnings) {
      out.push(`- ${w.reason}`);
      if (w.subject) out.push(`    rem:  ${w.subject}`);
      if (w.path) out.push(`    at:   ${w.path}`);
      if (w.quotes && w.quotes.length > 0) {
        out.push(`    ${w.quotesLabel ?? 'affected'}:`);
        for (const q of w.quotes) out.push(`      · ${q}`);
      }
    }
    out.push('', 'Result', '------');
    if (result.status === 'success') {
      out.push(
        `- SUCCESS${this.warnings.length > 0 ? ` with ${this.warnings.length} warning(s)` : ''}: ${result.latexLineCount} line(s) of LaTeX in the code block above.`
      );
    } else {
      out.push(...formatFailureForLog(result.error));
      out.push('- No LaTeX code block was written.');
    }
    return out.join('\n');
  }
}

function formatFailureForLog(error: unknown): string[] {
  const lines: string[] = [];
  if (!isRem2TexConversionError(error)) {
    lines.push(`- FAILED: ${normalizeUnknownError(error)}`);
    lines.push('  Suggestions:');
    for (const h of GENERIC_ERROR_HINTS) lines.push(`    • ${h}`);
    return lines;
  }
  lines.push(`- FAILED — ${error.code}: ${error.headline}`);
  lines.push(`  ${error.whatHappened}`);
  if (error.location?.section || error.location?.subsection) {
    lines.push('  Where in the outline:');
    if (error.location.section) lines.push(`    Section: ${error.location.section}`);
    if (error.location.subsection) lines.push(`    Subsection: ${error.location.subsection}`);
  }
  if (error.sourceRemTitle || error.sourceRemId || error.sourceRemTextPreview) {
    lines.push('  Rem being converted when it failed:');
    if (error.sourceRemTitle) lines.push(`    Title: ${error.sourceRemTitle}`);
    if (error.sourceRemHierarchy && error.sourceRemHierarchy.length > 0) {
      lines.push(`    Path: ${error.sourceRemHierarchy.join(' > ')}`);
    }
    if (error.sourceRemId) lines.push(`    Rem id: ${error.sourceRemId}`);
    if (error.sourceRemTextPreview) {
      lines.push(`    Text (pins shown as ⟨pin⟩): ${error.sourceRemTextPreview.replace(/\n/g, ' ')}`);
    }
  }
  if (error.technicalDetail) {
    lines.push('  Technical detail:');
    for (const t of error.technicalDetail.split('\n')) lines.push(`    ${t}`);
  }
  const hints = error.hints.length > 0 ? error.hints : GENERIC_ERROR_HINTS;
  lines.push('  Suggestions:');
  for (const h of hints) lines.push(`    • ${h}`);
  return lines;
}

export type Rem2TexRunOptions = {
  /** The paper rem, or any of its children (e.g. its `Preamble`); defaults to the focused rem. */
  parentRem?: Rem;
  todoExportMode?: Rem2TexTodoExportMode;
  /** Command name, recorded in the log. */
  commandLabel?: string;
};

export type Rem2TexRunResult = {
  status: 'success' | 'failed';
  /** Title of the export rem (`Rem2Tex HH:MM AM/PM DD-MM-YYYY`) holding the Paper and Log code blocks. */
  outputTitle: string;
  warningCount: number;
  /** Set when `status` is 'failed'. */
  errorCode?: string;
  errorHeadline?: string;
};

export type Rem2TexParagraphRunOptions = {
  /** Rem to convert; defaults to the focused / selected rem. */
  paragraphRem?: Rem;
};

function isFormattingMetadataLabel(value: string): boolean {
  const normalized = value.trim();
  if (normalized === 'Size' || /^H[1-6]$/.test(normalized)) return true;

  // Common RemNote code block UI metadata keys that should never
  // appear in exported TeX output.
  return normalized === 'BoundHeight' || normalized === 'Language';
}

function isCodeMetadataArtifactLine(value: string): boolean {
  const normalized = value.trim();
  if (!normalized) return false;

  if (isFormattingMetadataLabel(normalized)) return true;

  const lower = normalized.toLowerCase();
  // Common trailing artifacts seen in RemNote code rich-text payloads.
  return lower === 'true' || lower === 'false' || lower === 'latex' || lower === 'language';
}

function stripTrailingCodeMetadataArtifacts(text: string): string {
  const lines = text.split('\n');
  while (lines.length > 0 && isCodeMetadataArtifactLine(lines[lines.length - 1])) {
    lines.pop();
  }
  return lines.join('\n').trim();
}

function wrapRemnoteMath(text: string, preferDisplay = false): string {
  const trimmed = text.trim();
  if (!trimmed) return '';

  // Preserve already-delimited math snippets.
  if (
    (trimmed.startsWith('$$') && trimmed.endsWith('$$')) ||
    (trimmed.startsWith('$') && trimmed.endsWith('$')) ||
    (trimmed.startsWith('\\(') && trimmed.endsWith('\\)')) ||
    (trimmed.startsWith('\\[') && trimmed.endsWith('\\]'))
  ) {
    return trimmed;
  }

  return preferDisplay ? `$$${trimmed}$$` : `$${trimmed}$`;
}

export function normalizeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) return maybeMessage;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function toOutputTimestamp(now: Date = new Date()): string {
  const day = String(now.getDate()).padStart(2, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = String(now.getFullYear());
  const hours24 = now.getHours();
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const meridiem = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  const hours = String(hours12).padStart(2, '0');
  return `${hours}:${minutes} ${meridiem} ${day}-${month}-${year}`;
}

/** Direct child rems created by “Paragraph to TeX” (title + code subtree). */
function isParagraphExportRootRem(rem: Rem): boolean {
  const t = flattenRawTitleText(rem.text).trim();
  return /^Rem2Tex paragraph\b/i.test(t);
}

/**
 * Rem2Tex's own output — the `Rem2Tex` folder and any `Rem2Tex <timestamp>` /
 * `Rem2Tex paragraph <timestamp>` export rem — is never input: such rems are skipped with their
 * subtrees wherever an export finds them (an old paragraph export left under a section, the folder
 * itself when a paragraph export is run on a paper rem).
 */
function isRem2TexOutputRem(rem: Rem): boolean {
  const t = flattenRawTitleText(rem.text).trim();
  return (
    t === 'Rem2Tex' ||
    /^Rem2Tex( paragraph| selection| rewrite)? \d\d:\d\d [AP]M \d\d-\d\d-\d{4}$/.test(t)
  );
}

async function collectParagraphExportSkipRemIds(paragraphRem: Rem): Promise<Set<string>> {
  const skip = new Set<string>();
  const children = await paragraphRem.getChildrenRem();
  for (const child of children) {
    if (!isParagraphExportRootRem(child)) continue;
    skip.add(child._id);
    for (const d of await child.getDescendants()) {
      skip.add(d._id);
    }
  }
  return skip;
}

/** Same shape as full-paper export: titled rem + LaTeX code child. */
async function createParagraphLatexExport(
  plugin: RNPlugin,
  paragraphRem: Rem,
  latex: string
): Promise<string> {
  const outputTitle = `Rem2Tex paragraph ${toOutputTimestamp()}`;
  const outputRem = await plugin.rem.createRem();
  if (!outputRem) {
    throw new Error('Failed to create paragraph export rem.');
  }
  await outputRem.setText([outputTitle]);
  await outputRem.setParent(paragraphRem);

  const codeRem = await plugin.rem.createRem();
  if (!codeRem) {
    throw new Error('Failed to create paragraph export code rem.');
  }
  await codeRem.setParent(outputRem);
  await codeRem.setText(await plugin.richText.code(latex, 'latex').value());

  return outputTitle;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  let cursor = index - 1;
  while (cursor >= 0 && text[cursor] === '\\') {
    backslashes += 1;
    cursor -= 1;
  }
  return backslashes % 2 === 1;
}

function findMatchingGroup(text: string, start: number, open: string, close: string): number {
  if (text[start] !== open) return -1;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === open && !isEscaped(text, i)) {
      depth += 1;
    } else if (char === close && !isEscaped(text, i)) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function findInlineMathEnd(text: string, start: number, delimiter: '$' | '$$'): number {
  let cursor = start + delimiter.length;
  while (cursor < text.length) {
    if (text.startsWith(delimiter, cursor) && !isEscaped(text, cursor)) {
      return cursor + delimiter.length;
    }
    cursor += 1;
  }
  return -1;
}

type LatexEnvironmentToken = {
  kind: 'begin' | 'end';
  name: string;
  tokenEnd: number;
};

function parseLatexEnvironmentToken(text: string, start: number): LatexEnvironmentToken | undefined {
  const match = text.slice(start).match(/^\\(begin|end)\s*\{\s*([^\}\s]+)\s*\}/);
  if (!match) return undefined;
  return {
    kind: match[1] as 'begin' | 'end',
    name: match[2],
    tokenEnd: start + match[0].length,
  };
}

function findLatexEnvironmentEnd(text: string, start: number): number {
  const startToken = parseLatexEnvironmentToken(text, start);
  if (!startToken || startToken.kind !== 'begin') return -1;

  const envName = startToken.name;
  let depth = 1;
  let cursor = startToken.tokenEnd;

  while (cursor < text.length) {
    const nextSlash = text.indexOf('\\', cursor);
    if (nextSlash === -1) break;

    const token = parseLatexEnvironmentToken(text, nextSlash);
    if (token && token.name === envName) {
      if (token.kind === 'begin') depth += 1;
      if (token.kind === 'end') depth -= 1;
      if (depth === 0) return token.tokenEnd;
      cursor = token.tokenEnd;
      continue;
    }

    cursor = nextSlash + 1;
  }

  return -1;
}

/** Control-symbol accents (`\"{o}`, `\'{e}`, `\~{n}`, …): their argument group is part of them. */
const ACCENT_CONTROL_SYMBOLS = new Set(['"', "'", '`', '^', '~', '=', '.']);

function consumeLatexCommand(text: string, start: number): number {
  if (text[start] !== '\\') return start;
  const nextChar = text[start + 1];
  if (!nextChar) return start + 1;

  // Keep escaped literal symbols untouched (e.g., \%, \_, \\).
  if (!/[A-Za-z]/.test(nextChar)) {
    // An accent takes the group that follows it; leaving the group to the plain-text escaper turned
    // `Schr\"{o}dinger` into `Schr\"\{o\}dinger` (2026-11-24).
    if (ACCENT_CONTROL_SYMBOLS.has(nextChar) && text[start + 2] === '{') {
      const end = findMatchingGroup(text, start + 2, '{', '}');
      if (end !== -1) return end;
    }
    return start + 2;
  }

  let cursor = start + 1;
  while (cursor < text.length && /[A-Za-z]/.test(text[cursor])) {
    cursor += 1;
  }
  // `\verb|…|` (and `\verb*`): everything up to the matching delimiter is verbatim, never escaped.
  if (text.slice(start + 1, cursor) === 'verb') {
    let open = cursor;
    if (text[open] === '*') open += 1;
    const delimiter = text[open];
    if (delimiter && !/[A-Za-z\s*]/.test(delimiter)) {
      const close = text.indexOf(delimiter, open + 1);
      const newline = text.indexOf('\n', open + 1);
      if (close !== -1 && (newline === -1 || close < newline)) return close + 1;
    }
    return cursor;
  }
  if (text[cursor] === '*') cursor += 1;

  // Consume attached [] and {} argument groups.
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) {
      cursor += 1;
    }
    if (text[cursor] === '[') {
      const end = findMatchingGroup(text, cursor, '[', ']');
      if (end === -1) break;
      cursor = end;
      continue;
    }
    if (text[cursor] === '{') {
      const end = findMatchingGroup(text, cursor, '{', '}');
      if (end === -1) break;
      cursor = end;
      continue;
    }
    break;
  }

  return cursor;
}

function escapePlainTextSegment(segment: string): string {
  const map: Record<string, string> = {
    '{': '\\{',
    '}': '\\}',
    '$': '\\$',
    '&': '\\&',
    '#': '\\#',
    '%': '\\%',
    '_': '\\_',
    '^': '\\textasciicircum{}',
  };

  let result = '';
  for (let i = 0; i < segment.length; i += 1) {
    const char = segment[i];
    const next = segment[i + 1];

    // Preserve already escaped literals in plain text.
    if (char === '\\' && next && /[\\{}$&#%_^]/.test(next)) {
      result += `${char}${next}`;
      i += 1;
      continue;
    }

    if (char === '\\') {
      result += '\\textbackslash{}';
      continue;
    }

    result += map[char] ?? char;
  }
  return result;
}

function normalizeMathEnvironmentSpacing(text: string): string {
  const mathEnvironments = new Set([
    'equation',
    'equation*',
    'align',
    'align*',
    'gather',
    'gather*',
    'multline',
    'multline*',
  ]);

  return text.replace(
    /\\begin\{([A-Za-z*]+)\}([\s\S]*?)\\end\{\1\}/g,
    (match: string, envName: string, body: string) => {
      if (!mathEnvironments.has(envName)) return match;

      let normalizedBody = body
        // RemNote can introduce extra blank lines before labels in math envs.
        .replace(/\n[ \t]*\n([ \t]*\\label\{)/g, '\n$1')
        // Avoid runaway blank lines in math blocks.
        .replace(/\n{3,}/g, '\n\n');

      // If lines inside a math environment are individually wrapped with
      // $...$ or $$...$$, unwrap them to avoid nested math delimiters.
      normalizedBody = normalizedBody
        .split('\n')
        .map((line) => {
          const inlineWrapped = line.match(/^(\s*)\$(?!\$)(.+?)\$(\s*)$/);
          if (inlineWrapped) return `${inlineWrapped[1]}${inlineWrapped[2]}${inlineWrapped[3]}`;

          const displayWrapped = line.match(/^(\s*)\$\$(.+?)\$\$(\s*)$/);
          if (displayWrapped) return `${displayWrapped[1]}${displayWrapped[2]}${displayWrapped[3]}`;

          return line;
        })
        .join('\n');

      return `\\begin{${envName}}${normalizedBody}\\end{${envName}}`;
    }
  );
}

function escapeLatex(text: string): string {
  const normalizedText = normalizeMathEnvironmentSpacing(text);
  let result = '';
  let cursor = 0;
  let plainStart = 0;

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      result += escapePlainTextSegment(normalizedText.slice(plainStart, end));
    }
  };

  while (cursor < normalizedText.length) {
    let protectedEnd = -1;

    if (normalizedText.startsWith('\\begin', cursor)) {
      protectedEnd = findLatexEnvironmentEnd(normalizedText, cursor);
    } else if (normalizedText.startsWith('\\[', cursor)) {
      const end = normalizedText.indexOf('\\]', cursor + 2);
      if (end !== -1) protectedEnd = end + 2;
    } else if (normalizedText.startsWith('\\(', cursor)) {
      const end = normalizedText.indexOf('\\)', cursor + 2);
      if (end !== -1) protectedEnd = end + 2;
    } else if (normalizedText.startsWith('$$', cursor) && !isEscaped(normalizedText, cursor)) {
      protectedEnd = findInlineMathEnd(normalizedText, cursor, '$$');
    } else if (normalizedText[cursor] === '$' && !isEscaped(normalizedText, cursor)) {
      protectedEnd = findInlineMathEnd(normalizedText, cursor, '$');
    } else if (normalizedText[cursor] === '\\') {
      protectedEnd = consumeLatexCommand(normalizedText, cursor);
    }
    // An environment or display that does not close in THIS text — one opened in a rem of its own,
    // closed in a later sibling — is still a command: escaping it as prose left a literal
    // `\textbackslash{}begin\{…\}` beside a real `\end{…}`, which does not compile (2026-11-24).
    if (protectedEnd <= cursor && normalizedText[cursor] === '\\') {
      protectedEnd = consumeLatexCommand(normalizedText, cursor);
    }

    if (protectedEnd > cursor) {
      flushPlain(cursor);
      result += normalizedText.slice(cursor, protectedEnd);
      cursor = protectedEnd;
      plainStart = cursor;
      continue;
    }

    cursor += 1;
  }

  flushPlain(normalizedText.length);
  return result;
}

type FlattenOptions = {
  codeOnly?: boolean;
  /** Ids of the rem being exported and all its descendants; references into it are never citations. */
  hierarchyRemIds?: Set<string>;
  /**
   * Set while flattening a *linked* rem's text (nested resolution): references inside it resolve to
   * plain text instead of `\cite{}`, so citations never nest.
   */
  suppressExternalCitationWrap?: boolean;
  /**
   * Set by `todoComment` and `commentRemLines` (and when resolving a Zotero item title): inside a
   * `%` comment line, non-Zotero pins show the pinned rem's text (a comment never reaches the
   * compiled document) instead of being dropped as in body prose.
   */
  todoContentResolvePinsAsText?: boolean;
  /** Counts citations / dropped pins for the conversion log. */
  log?: Rem2TexLog;
  /** Citekey -> `Zotero/Items` doc, recorded as citations are emitted (see the context field). */
  citationItemDocs?: Map<string, Rem>;
  /**
   * The rem whose own text is being flattened. A reference back to it is a cycle from the start, so
   * an inline self-reference reads as nothing instead of a copy of the rem (2026-11-25).
   */
  selfRemId?: string;
  /** Internal: the targets already spelled out in the current reference's expansion (step 4). */
  expansion?: { expanded: Set<string> };
};

const DIAGNOSTIC_PREVIEW_MAX = 1400;

/** Truncate for UI / clipboard; full structure preserved up to max chars. */
function truncateDiagnosticPreview(s: string, max = DIAGNOSTIC_PREVIEW_MAX): string {
  const normalized = s.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1)}…`;
}

/** Strip RemNote-injected `query:` snippets from diagnostic previews (same noise as export). */
function sanitizeDiagnosticExcerpt(s: string): string {
  return s
    .replace(/^query:\s*/i, '')
    .replace(/\s+query:\s+/gi, ' ')
    .trim();
}

/**
 * Builds a readable preview of rem rich text without resolving pins (shows ⟨pin⟩).
 * Used when reporting which paragraph triggered a pin validation error.
 */
function buildDiagnosticRemTextPreview(element: unknown, depth = 0): string {
  if (depth > 12) return '';
  if (typeof element === 'string') return element;
  if (element === null || element === undefined) return '';
  if (Array.isArray(element)) {
    return element.map((c) => buildDiagnosticRemTextPreview(c, depth + 1)).join('');
  }
  if (typeof element !== 'object') return '';
  const entry = element as Record<string, unknown>;

  if (entry.i === 'x' && typeof entry.text === 'string') {
    const isDisplay = entry.block === true;
    return wrapRemnoteMath(entry.text, isDisplay);
  }
  if (entry.i === 'q') {
    return '⟨pin⟩';
  }
  if (entry.i === 'i') {
    return '⟨image⟩';
  }
  if (typeof entry.text === 'string') {
    const isPlainTextNode = entry.i === 'm' || entry.i === undefined;
    if (!isPlainTextNode) return '';
    if (isFormattingMetadataLabel(entry.text)) return '';
    return entry.text;
  }
  if (entry.textOfDeletedRem !== undefined) {
    return buildDiagnosticRemTextPreview(entry.textOfDeletedRem, depth + 1);
  }
  return '';
}

function isPinOnlyDiagnosticPreview(value: string): boolean {
  const normalized = value.trim();
  return /^(\u27e8pin\u27e9|<pin>|\u2039pin\u203a)$/i.test(normalized);
}

async function isTodoHeadingMetadataChild(plugin: RNPlugin, rem: Rem): Promise<boolean> {
  const childHeadingStyle = await rem.getFontSize();
  if (childHeadingStyle !== undefined) return false;
  const children = await rem.getChildrenRem();
  if (children.length > 0) return false;
  const preview = sanitizeDiagnosticExcerpt(buildDiagnosticRemTextPreview(rem.text));
  if (!isPinOnlyDiagnosticPreview(preview)) return false;
  // A pin to a Zotero item — live, or deleted with its breadcrumb — is a CITATION the author put
  // there, not the Status child. Mistaken for it, the citation was dropped from the export, and the
  // citekey rewrite then made it reappear (2026-11-25, r2-01).
  for (const element of Array.isArray(rem.text) ? rem.text : []) {
    const entry = (element ?? {}) as Record<string, unknown>;
    if (entry.i !== 'q' || typeof entry._id !== 'string') continue;
    const target = await plugin.rem.findOne(entry._id);
    if (target ? await findZoteroItemDoc(plugin, target) : deletedReferenceTarget(entry).citekey) return false;
  }
  return true;
}

function isCodeTextElement(entry: Record<string, unknown>): boolean {
  return entry.code === true || typeof entry.language === 'string';
}

/**
 * A code block made in RemNote's EDITOR. RemNote marks the REM as code and keeps its text ordinary, so
 * there is no code element to find; a block written by `richText.code()` is the reverse, a code element
 * in a rem that is not marked (both measured live, 2026-12-22). Until then only the second kind was
 * recognised: a block typed by hand was escaped like prose, and one starting with a `%` line was
 * commented out whole.
 */
async function isEditorCodeBlock(rem: Rem): Promise<boolean> {
  try {
    return await rem.isCode();
  } catch {
    return false;
  }
}

/** Text of a reference that is RemNote bookkeeping (powerup slot names), never author content. */
function isBookkeepingReferenceText(text: string): boolean {
  return isFormattingMetadataLabel(text) || text.trim() === 'Status';
}

function toLatexCitation(referenceText: string): string {
  const trimmed = referenceText.trim();
  if (!trimmed) return '';
  if (/^\\cite\{.+\}$/.test(trimmed)) return trimmed;

  // A DENYLIST, not an allowlist: strip only what genuinely breaks a `\cite{}` argument, and keep
  // everything else. The old allowlist (`[A-Za-z0-9:_-]`) silently mangled real citekeys — ones
  // containing `$` (`doeExample$x$Study2023`, from maths in a title) or a `.`
  // (`j.doeSampleStudy2017`). Those cite fine in LaTeX, because `\cite` does not typeset its
  // argument — it writes the key to the `.aux` for biber. What is removed would really break
  // things: `,` splits one key into two bogus ones, `{}` unbalance the argument, `\` starts a
  // command, `%` comments out the rest of the line, and `#`, `&`, `~`, `^` are special wherever the
  // key does get typeset (a failed citation prints it).
  const citationKey = trimmed
    .replace(/\s+/g, '')
    .replace(/[\\{},%#&~^]/g, '');
  if (!citationKey) return '';
  return `\\cite{${citationKey}}`;
}

function normalizeAdjacentCitations(text: string): string {
  if (!text.includes('\\cite{')) return text;

  const citationPattern = /\\cite\{([^}]*)\}/g;
  const matches: Array<{ start: number; end: number; keys: string[] }> = [];
  let match: RegExpExecArray | null;

  while ((match = citationPattern.exec(text)) !== null) {
    const keys = match[1]
      .split(',')
      .map((key) => key.trim())
      .filter((key) => key.length > 0);
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      keys,
    });
  }

  if (matches.length < 2) return text;

  let output = '';
  let cursor = 0;
  let i = 0;

  while (i < matches.length) {
    const groupStart = matches[i].start;
    output += text.slice(cursor, groupStart);

    const aggregatedKeys: string[] = [];
    const seenKeys = new Set<string>();
    let groupEnd = matches[i].end;

    const addKeys = (keys: string[]) => {
      for (const key of keys) {
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          aggregatedKeys.push(key);
        }
      }
    };

    addKeys(matches[i].keys);

    let j = i + 1;
    while (j < matches.length) {
      const between = text.slice(groupEnd, matches[j].start);
      if (!/^\s*$/.test(between)) break;
      addKeys(matches[j].keys);
      groupEnd = matches[j].end;
      j += 1;
    }

    // The merged citations were separated by whitespace only; drop it (the text after the group
    // still starts with its own spacing), so no stray double/trailing spaces are emitted.
    output += `\\cite{${aggregatedKeys.join(', ')}}`;
    cursor = groupEnd;
    i = j;
  }

  output += text.slice(cursor);
  return output;
}

/** Citation commands an author may type around a pin; the pin itself resolves to `\cite{key}`. */
const CITATION_WRAPPER_COMMANDS = new Set([
  'cite',
  'citep',
  'citet',
  'citealp',
  'citealt',
  'citeauthor',
  'citeyear',
  'citeyearpar',
  'citenum',
  'parencite',
  'textcite',
  'autocite',
  'footcite',
  'footcitetext',
  'supercite',
  'smartcite',
  'nocite',
  'Cite',
  'Parencite',
  'Textcite',
  'Citet',
  // Capitalised natbib and biblatex forms, and the full-entry commands (2026-11-25, r2-09): a pin
  // inside one exported `\\Citep{\\cite{key}}`, which does not compile.
  'Citep',
  'Citealp',
  'Citealt',
  'Smartcite',
  'Footcite',
  'fullcite',
  'footfullcite',
  'Autocite',
  // Print a name / year / title rather than a label. Recognised here so a pin typed inside one is
  // unwrapped like any other, and so the numbered export registers the work they name; what they
  // PRINT is protected by NON_NUMERIC_CITE_COMMANDS.
  'citedate',
  'citetitle',
  'Citeauthor',
  'Citeyear',
]);

/**
 * Reference commands. A pin alone inside one is filled in with its target's label
 * (`substituteLabelPins`, 2026-11-24); the cross-reference check reads their keys; the citekey
 * rewrite keeps out of their braces; and a typed `\eqref{\ref{x}}`-style nesting is normalised.
 */
const REFERENCE_WRAPPER_COMMANDS = new Set([
  'ref',
  'eqref',
  'pageref',
  'autoref',
  'Autoref',
  'nameref',
  'Nameref',
  'subref',
  'vref',
  'Vref',
  'vpageref',
  'fullref',
  'vrefrange',
  'vpagerefrange',
  'cref',
  'Cref',
  'cpageref',
  'Cpageref',
  'labelcref',
  'labelcpageref',
  'namecref',
  'nameCref',
  'lcnamecref',
  'crefrange',
  'Crefrange',
  'cpagerefrange',
  'Cpagerefrange',
]);

/**
 * Authors write `\cite{` + pin-to-Zotero-item + `}` so the pin is a real link in RemNote. The pin
 * alone already exports as `\cite{key}`, which would yield `\cite{\cite{key}}`. Inside the argument
 * of a typed citation (or reference) command, unwrap the inner command(s) so only the key(s) remain
 * (`\cite{a, \cite{b}}` → `\cite{a, b}`).
 */
export function unwrapNestedCitationCommands(text: string): string {
  if (!text.includes('\\cite{') && !text.includes('\\ref{')) return text;

  let result = '';
  let cursor = 0;

  while (cursor < text.length) {
    const slash = text.indexOf('\\', cursor);
    if (slash === -1) break;

    let nameEnd = slash + 1;
    while (nameEnd < text.length && /[A-Za-z]/.test(text[nameEnd])) nameEnd += 1;
    const name = text.slice(slash + 1, nameEnd);
    const family = CITATION_WRAPPER_COMMANDS.has(name)
      ? 'cite'
      : REFERENCE_WRAPPER_COMMANDS.has(name)
        ? 'ref'
        : undefined;

    if (!family || isEscaped(text, slash)) {
      result += text.slice(cursor, slash + 1);
      cursor = slash + 1;
      continue;
    }

    let argStart = nameEnd;
    if (text[argStart] === '*') argStart += 1;
    while (text[argStart] === '[') {
      const optEnd = findMatchingGroup(text, argStart, '[', ']');
      if (optEnd === -1) break;
      argStart = optEnd;
    }
    if (text[argStart] !== '{') {
      result += text.slice(cursor, argStart);
      cursor = argStart;
      continue;
    }

    const argEnd = findMatchingGroup(text, argStart, '{', '}');
    if (argEnd === -1) {
      result += text.slice(cursor, argStart + 1);
      cursor = argStart + 1;
      continue;
    }

    const inner = text.slice(argStart + 1, argEnd - 1);
    const innerCommand = family === 'cite' ? 'cite' : 'ref';
    const adjacentInner = new RegExp(`\\}\\s*\\\\${innerCommand}\\{`, 'g');
    const singleInner = new RegExp(`\\\\${innerCommand}\\{([^{}]*)\\}`, 'g');
    let unwrapped = inner
      // `\cite{a} \cite{b}` inside the argument → one key list, then strip the wrappers.
      .replace(adjacentInner, ', ')
      .replace(singleInner, '$1');

    // When the argument is now a plain key list, dedupe it (the same pin twice → one key).
    if (unwrapped !== inner && /^[^{}\\]*$/.test(unwrapped)) {
      const seen = new Set<string>();
      const keys = unwrapped
        .split(',')
        .map((key) => key.trim())
        .filter((key) => key.length > 0 && !seen.has(key) && (seen.add(key), true));
      unwrapped = keys.join(', ');
    }

    result += text.slice(cursor, argStart + 1) + unwrapped + '}';
    cursor = argEnd;
  }

  result += text.slice(cursor);
  return result;
}

/** Remzot keeps the library under a `Zotero` root with an `Items` child holding one doc per item. */
const ZOTERO_ROOT_TITLE = 'Zotero';
const ZOTERO_ITEMS_TITLE = 'Items';
const ZOTERO_ANCESTOR_WALK_MAX = 64;

function rawTitleEquals(rem: Rem, expected: string): boolean {
  return flattenRawTitleText(rem.text).trim() === expected;
}

/**
 * The only references Rem2Tex turns into citations are those pointing at (or inside) an item doc
 * under `Zotero/Items` — the tree Remzot maintains, which you may also add to by hand before a sync
 * (so no powerup tag is required). Walks up from `rem`; returns the item doc (the direct child of
 * `Items` on the path, possibly `rem` itself) or undefined.
 */
async function findZoteroItemDoc(plugin: RNPlugin, rem: Rem): Promise<Rem | undefined> {
  let candidate: Rem = rem;
  let parent: Rem | undefined = rem.parent ? await plugin.rem.findOne(rem.parent) : undefined;
  let hops = 0;
  while (parent && hops < ZOTERO_ANCESTOR_WALK_MAX) {
    if (rawTitleEquals(parent, ZOTERO_ITEMS_TITLE)) {
      const grandparent = parent.parent ? await plugin.rem.findOne(parent.parent) : undefined;
      if (grandparent && rawTitleEquals(grandparent, ZOTERO_ROOT_TITLE)) {
        return candidate;
      }
    }
    candidate = parent;
    parent = parent.parent ? await plugin.rem.findOne(parent.parent) : undefined;
    hops += 1;
  }
  return undefined;
}

/** RemNote bookkeeping rems (powerup properties / slots, e.g. a todo's `Status`) never export. */
async function isBookkeepingRem(rem: Rem): Promise<boolean> {
  try {
    const flags = await Promise.all([
      rem.isPowerupProperty(),
      rem.isPowerupPropertyListItem(),
      rem.isPowerupSlot(),
      rem.isSlot(),
    ]);
    return flags.some((flag) => flag === true);
  } catch {
    return false;
  }
}

function flattenRawTitleText(element: unknown, depth = 0): string {
  if (depth > 8 || element === null || element === undefined) return '';
  if (typeof element === 'string') return element;
  if (Array.isArray(element)) return element.map((item) => flattenRawTitleText(item, depth + 1)).join('');
  if (typeof element !== 'object') return '';

  const entry = element as Record<string, unknown>;
  if ((entry.i === 'm' || entry.i === undefined) && typeof entry.text === 'string') {
    return entry.text;
  }
  return '';
}

/** `\cite{key}` for a Zotero item doc — its title is the citekey (Remzot names item docs that way). */
async function zoteroCitationForItem(
  plugin: RNPlugin,
  itemDoc: Rem,
  options: FlattenOptions,
  seenRemIds: Set<string>,
  depth: number
): Promise<string> {
  const rawTitle = flattenRawTitleText(itemDoc.text).trim();
  const title =
    rawTitle ||
    (
      await flattenRichTextElement(
        plugin,
        itemDoc.text,
        { ...options, suppressExternalCitationWrap: true, todoContentResolvePinsAsText: true },
        new Set(seenRemIds),
        depth + 1
      )
    ).trim();
  return toLatexCitation(title) || `\\cite{rem_${itemDoc._id}}`;
}

async function flattenRichTextElement(
  plugin: RNPlugin,
  element: unknown,
  options: FlattenOptions = {},
  seenRemIds: Set<string> = new Set(),
  depth = 0
): Promise<string> {
  if (depth > 12) return '';
  // Bare strings are plain text (SDK: `string & { i?: undefined }`); code is only ever a text
  // element carrying `code: true`, so in code-only mode a bare string contributes nothing.
  if (typeof element === 'string') return options.codeOnly ? '' : element;
  if (element === null || element === undefined) return '';

  if (Array.isArray(element)) {
    let flattened = '';
    for (const child of element) {
      flattened += await flattenRichTextElement(plugin, child, options, seenRemIds, depth + 1);
    }
    return flattened;
  }

  if (typeof element !== 'object') return '';
  const entry = element as Record<string, unknown>;

  // RemNote LaTeX rich-text elements.
  if (entry.i === 'x' && typeof entry.text === 'string') {
    if (options.codeOnly) return '';
    const isDisplay = entry.block === true;
    return wrapRemnoteMath(entry.text, isDisplay);
  }

  // Rem reference / pin elements.
  if (entry.i === 'q' && typeof entry._id === 'string') {
    // In code-only mode, rem references are usually formatting metadata
    // (e.g. heading size controls) rather than code content.
    if (options.codeOnly) {
      return '';
    }
    if (seenRemIds.has(entry._id)) {
      return '';
    }
    const linkedRem = await plugin.rem.findOne(entry._id);
    if (!linkedRem) {
      // The target was deleted (or never arrived — an import that left its Zotero items behind).
      // RemNote still keeps the rem's breadcrumb in `textOfDeletedRem`, so a citation is often
      // recoverable; before 2026-10-12 this returned '' and a typed `\cite{` + ref + `}` collapsed
      // to a silent, bibliography-breaking `\cite{}`.
      return resolveDeletedReference(entry, options);
    }
    const nextSeen = new Set(seenRemIds);
    nextSeen.add(entry._id);

    // 1. A reference (pin or inline) to an item under `Zotero/Items` is a citation. References
    //    into the export hierarchy itself never are, and nested resolution never cites.
    const isInsideHierarchy = options.hierarchyRemIds?.has(entry._id) === true;
    if (!isInsideHierarchy && !options.suppressExternalCitationWrap) {
      const zoteroItemDoc = await findZoteroItemDoc(plugin, linkedRem);
      if (zoteroItemDoc) {
        const citation = await zoteroCitationForItem(plugin, zoteroItemDoc, options, nextSeen, depth);
        options.log?.citation(citation);
        if (options.citationItemDocs) {
          for (const key of citationKeysIn(citation)) {
            if (!options.citationItemDocs.has(key)) options.citationItemDocs.set(key, zoteroItemDoc);
          }
        }
        return citation;
      }
    }

    // 2. Powerup bookkeeping rems (e.g. a todo's Status slot) never export.
    if (await isBookkeepingRem(linkedRem)) {
      return '';
    }

    // 3. Any other *pin* is the author's own navigation/reminder (todo, figure, note): nothing in
    //    body prose; the pinned rem's text inside a `% TODO` comment line.
    const isPin = entry.pin === true;
    if (isPin && !options.todoContentResolvePinsAsText) {
      options.log?.pinDropped();
      return '';
    }

    // 4. Inline references (and pins inside todo comments) resolve to the target's visible text.
    //    Each target is spelled out ONCE per reference: met again inside that expansion, it reads as
    //    its own words and maths only. Rems whose texts reference each other used to multiply the
    //    work, and the output, by every nested path (2026-11-25: one reference into twelve such rems
    //    cost 64,472 findOne calls and a 122,040-character line).
    const expansion = options.expansion ?? { expanded: new Set<string>() };
    if (expansion.expanded.has(entry._id)) {
      const ownWords = ownVisibleText(linkedRem.text).trim();
      return isBookkeepingReferenceText(ownWords) ? '' : ownWords;
    }
    expansion.expanded.add(entry._id);
    const linkedText = (
      await flattenRichTextElement(
        plugin,
        linkedRem.text,
        { ...options, suppressExternalCitationWrap: true, expansion },
        nextSeen,
        depth + 1
      )
    ).trim();
    if (isBookkeepingReferenceText(linkedText)) {
      return '';
    }
    return linkedText;
  }

  if (typeof entry.text === 'string') {
    // Only serialize plain text nodes; skip non-text payload nodes that may
    // carry query/search context blobs.
    const isPlainTextNode = entry.i === 'm' || entry.i === undefined;
    if (!isPlainTextNode) {
      return '';
    }
    if (options.codeOnly && !isCodeTextElement(entry)) {
      return '';
    }
    return entry.text;
  }

  // Some rich text payloads nest fallback text for deleted/aliased Rem refs.
  if (entry.textOfDeletedRem !== undefined) {
    return flattenRichTextElement(plugin, entry.textOfDeletedRem, options, seenRemIds, depth + 1);
  }

  return '';
}

/** A rem's own words and maths, its references left out: how a target already spelled out reads again. */
function ownVisibleText(richText: unknown): string {
  if (typeof richText === 'string') return richText;
  if (!Array.isArray(richText)) return '';
  return richText
    .map((element) => {
      if (typeof element === 'string') return element;
      const entry = (element ?? {}) as Record<string, unknown>;
      if (entry.i === 'x' && typeof entry.text === 'string') return wrapRemnoteMath(entry.text, entry.block === true);
      return (entry.i === 'm' || entry.i === undefined) && typeof entry.text === 'string' ? entry.text : '';
    })
    .join('');
}

/**
 * Recover what a deleted reference pointed at, from the breadcrumb RemNote preserves on the element.
 *
 * `textOfDeletedRem` holds the target's path as rich text, e.g.
 * `["Zotero", " | ", "Items", " | ", "smith2020"]`. When that path runs `Zotero` → `Items` → X, the
 * reference was a citation and X is the citekey, so the citation is emitted exactly as a live
 * reference would have emitted it. Anything else keeps its remembered text when it was an inline
 * reference (those read as words in the sentence) and is dropped when it was a pin, matching how a
 * live reference of each kind behaves. Either way the loss is RECORDED: a reference into thin air is
 * something the author has to fix, and it used to vanish without a word.
 */
/**
 * What a deleted reference still knows about its target: the breadcrumb as text, its segments, and
 * the citekey when the path ran `Zotero` → `Items` → X.
 */
function deletedReferenceTarget(entry: Record<string, unknown>): {
  remembered: string;
  segments: string[];
  citekey?: string;
} {
  const remembered = flattenRawTitleText(entry.textOfDeletedRem).replace(/\s+/g, ' ').trim();
  // The breadcrumb separator RemNote writes between path segments.
  const segments = remembered.split('|').map((part) => part.trim()).filter((part) => part.length > 0);
  const itemsAt = segments.findIndex(
    (part, i) => part === ZOTERO_ITEMS_TITLE && segments[i - 1] === ZOTERO_ROOT_TITLE
  );
  return { remembered, segments, citekey: itemsAt >= 0 ? segments[itemsAt + 1] : undefined };
}

function resolveDeletedReference(entry: Record<string, unknown>, options: FlattenOptions): string {
  const { remembered, segments, citekey } = deletedReferenceTarget(entry);
  if (!remembered) {
    options.log?.danglingReference({ remembered: '(no remembered text)' });
    return '';
  }

  if (citekey) {
    const citation = toLatexCitation(citekey);
    options.log?.danglingReference({ remembered, recoveredCitation: citation });
    options.log?.citation(citation);
    return citation;
  }

  options.log?.danglingReference({ remembered });
  // A pin contributes nothing to prose; an inline reference reads as words, so keep what we know.
  if (entry.pin === true && !options.todoContentResolvePinsAsText) return '';
  return segments[segments.length - 1] ?? '';
}

/**
 * A pin kept beside a written-out citekey (the `/rem2tex-citekeys` rewrite) still resolves to its
 * own `\cite{key}`, which would double the citation. `normalizeAdjacentCitations` only collapses
 * that for the literal `\cite{…}`; every other wrapper that prints a citation (`\supercite`,
 * `\citep`, `\textcite`, …) would emit a visible duplicate — and `\nocite{k}\cite{k}` would turn an
 * invisible citation into a visible one. The name/year/title commands are the exception: they print
 * no citation, so a `\cite` beside them is never a duplicate.
 *
 * So: drop a `\cite{X}` whose keys are all already named by the nearest RETAINED citation command on
 * either side, reaching across whitespace and across spans already dropped. "Either side" matters —
 * a hand-written `<pin>\supercite{k}` puts the generated citation first. The whitespace gap goes
 * with it, so no stray space is left behind.
 *
 * Runs AFTER `unwrapNestedCitationCommands`: a mid-edit `\supercite{` + pin + `}` + pin flattens to
 * `\supercite{\cite{k}}\cite{k}`, whose argument is not a plain key list until the unwrap has run.
 */
export function dropCitationsCoveredByAdjacentCommand(text: string): string {
  if (!text.includes('\\cite{')) return text;

  type Found = { start: number; end: number; name: string; keys: string[]; plainArg: boolean };
  const found: Found[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const slash = text.indexOf('\\', cursor);
    if (slash === -1) break;
    let nameEnd = slash + 1;
    while (nameEnd < text.length && /[A-Za-z]/.test(text[nameEnd])) nameEnd += 1;
    const name = text.slice(slash + 1, nameEnd);
    if (!CITATION_WRAPPER_COMMANDS.has(name) || isEscaped(text, slash)) {
      cursor = slash + 1;
      continue;
    }
    let argStart = nameEnd;
    if (text[argStart] === '*') argStart += 1;
    while (text[argStart] === '[') {
      const optionEnd = findMatchingGroup(text, argStart, '[', ']');
      if (optionEnd === -1) break;
      argStart = optionEnd;
    }
    if (text[argStart] !== '{') {
      cursor = argStart === nameEnd ? slash + 1 : argStart;
      continue;
    }
    const argEnd = findMatchingGroup(text, argStart, '{', '}');
    if (argEnd === -1) {
      cursor = argStart + 1;
      continue;
    }
    const inner = text.slice(argStart + 1, argEnd - 1);
    found.push({
      start: slash,
      end: argEnd,
      name,
      keys: inner.split(',').map((k) => k.trim()).filter((k) => k.length > 0),
      // Only a plain key list can be compared; `\cite{\cite{k}}` and `\cite{\textbf{x}}` cannot.
      plainArg: /^[^{}\\]*$/.test(inner),
    });
    cursor = argEnd;
  }

  if (found.length < 2) return text;

  // A bare `\cite{…}` is the only thing the flattener generates from a pin, so only those are
  // candidates for removal; everything else is the author's own text.
  const dropped = new Set<number>();
  // A command that prints a NAME, a year or a title (`\citeauthor`, `\citeyear`, …) covers nothing:
  // `\citeauthor{k} \cite{k}` is the usual "Smith [1]", not a duplicate, and dropping the `\cite`
  // deleted the citation from the sentence — whether the author typed it or a pin generated it
  // (2026-11-24).
  const covers = (host: Found, victim: Found): boolean =>
    host.plainArg &&
    !NON_NUMERIC_CITE_COMMANDS.has(host.name) &&
    victim.keys.length > 0 &&
    victim.keys.every((key) => host.keys.includes(key));

  /** The nearest retained command on one side, skipping whitespace and already-dropped spans. */
  const neighbourOn = (i: number, step: -1 | 1): number | undefined => {
    let j = i + step;
    let gapFrom = step === -1 ? found[i].start : found[i].end;
    while (j >= 0 && j < found.length) {
      if (dropped.has(j)) {
        gapFrom = step === -1 ? found[j].start : found[j].end;
        j += step;
        continue;
      }
      const gap = step === -1 ? text.slice(found[j].end, gapFrom) : text.slice(gapFrom, found[j].start);
      return /^\s*$/.test(gap) ? j : undefined;
    }
    return undefined;
  };

  // Which side the survivor sits on, so only the gap between the two is swallowed.
  const swallow = new Map<number, -1 | 1>();
  // Keys left in a `\\cite` that a neighbouring non-`\\cite` command covers only in part (below).
  const trimmed = new Map<number, string[]>();
  for (let i = 0; i < found.length; i += 1) {
    const victim = found[i];
    if (victim.name !== 'cite' || !victim.plainArg || victim.keys.length === 0) continue;

    const left = neighbourOn(i, -1);
    if (left !== undefined && covers(found[left], victim)) {
      dropped.add(i);
      swallow.set(i, -1);
      continue;
    }
    const right = neighbourOn(i, 1);
    if (right !== undefined && covers(found[right], victim)) {
      // Mutual cover (`\cite{k}\cite{k}`): keep the FIRST, so the author's own text and the
      // spacing in front of it survive, and let the later duplicate be the one dropped.
      if (found[right].name === 'cite' && covers(victim, found[right])) continue;
      dropped.add(i);
      swallow.set(i, 1);
      continue;
    }
    // Covered in PART by a neighbouring command the merge never joins (`\\nocite`, `\\supercite`, …):
    // a pin kept beside `\\nocite{k}` merged with a second pin into `\\cite{k, j}` and cited k
    // visibly — or twice, beside `\\supercite{k}`. Drop just the covered keys (2026-11-25, r2-10).
    for (const side of [left, right]) {
      if (side === undefined || found[side].name === 'cite') continue;
      const host = found[side];
      if (!host.plainArg || NON_NUMERIC_CITE_COMMANDS.has(host.name)) continue;
      const kept = victim.keys.filter((key) => !host.keys.includes(key));
      if (kept.length > 0 && kept.length < victim.keys.length) {
        trimmed.set(i, kept);
        break;
      }
    }
  }

  if (dropped.size === 0 && trimmed.size === 0) return text;

  let output = '';
  let at = 0;
  for (let i = 0; i < found.length; i += 1) {
    const kept = trimmed.get(i);
    if (kept) {
      output += `${text.slice(at, found[i].start)}\\cite{${kept.join(', ')}}`;
      at = found[i].end;
      continue;
    }
    if (!dropped.has(i)) continue;
    const side = swallow.get(i);
    // Take the gap between the duplicate and the command that covers it, never other spacing.
    const before = text.slice(at, found[i].start);
    output += side === -1 ? before.replace(/\s+$/, '') : before;
    at = found[i].end;
    if (side === 1) {
      const rest = text.slice(at);
      const lead = rest.match(/^\s+/);
      if (lead) at += lead[0].length;
    }
  }
  output += text.slice(at);
  return output;
}

export async function richTextToString(
  plugin: RNPlugin,
  text?: unknown,
  options: FlattenOptions = {}
): Promise<string> {
  if (text === null || text === undefined) return '';
  const seen = new Set<string>(options.selfRemId ? [options.selfRemId] : []);
  const flattened = await flattenRichTextElement(plugin, text, options, seen);
  const trimmed = flattened.trim();
  if (/^query:/i.test(trimmed)) {
    return '';
  }
  if (isFormattingMetadataLabel(trimmed)) {
    return '';
  }
  // Code is the author's literal LaTeX: references inside it contribute nothing in code-only mode, so
  // every `\cite` in it was typed, and merging or dropping one would change what was written (two
  // paragraphs ending and starting with a citation became one, 2026-11-24).
  if (options.codeOnly) return trimmed;
  return normalizeCitationText(trimmed);
}

/**
 * The citation passes every prose text goes through: merge adjacent pins into one `\cite` (so
 * `\cite{` pin pin `}` becomes one key list), unwrap generated commands nested inside a typed one,
 * merge again in case the unwrap left two citations adjacent, and only THEN drop a citation an
 * adjacent command already covers. Merging before the drop matters: `\cite{a}\cite{b, a}` is two
 * pins of one sentence, and the drop pass would delete the FIRST — reordering the keys — where the
 * merge keeps them in reading order (2026-11-24).
 */
function normalizeCitationText(text: string): string {
  const merged = normalizeAdjacentCitations(text);
  const unwrapped = unwrapNestedCitationCommands(merged);
  const remerged = unwrapped === merged ? merged : normalizeAdjacentCitations(unwrapped);
  const dropped = dropCitationsCoveredByAdjacentCommand(remerged);
  return dropped === remerged ? remerged : normalizeAdjacentCitations(dropped);
}

/**
 * The text of an editor code block: exactly as typed, with any reference in it filled in as in prose.
 * Only a paragraph that holds a reference goes through the citation passes (`\cite{` + reference + `}`
 * needs them), so citations typed anywhere else in the block are never merged or dropped.
 */
async function editorCodeText(
  plugin: RNPlugin,
  richText: unknown,
  options: FlattenOptions = {}
): Promise<string> {
  const elements: unknown[] = Array.isArray(richText) ? richText : [richText];
  const seen = new Set<string>(options.selfRemId ? [options.selfRemId] : []);
  const references: number[] = []; // where each reference's text starts
  let text = '';
  for (const element of elements) {
    if (isRemReference(element)) references.push(text.length);
    text += await flattenRichTextElement(plugin, element, options, seen);
  }
  let end = 0;
  return text
    .split(/(\n[^\S\n]*\n)/)
    .map((part) => {
      const start = end;
      end += part.length;
      return references.some((at) => at >= start && at < end) ? normalizeCitationText(part) : part;
    })
    .join('')
    .trim();
}

export async function getRemTitle(
  plugin: RNPlugin,
  rem: Rem,
  context?: Rem2TexConversionContext
): Promise<string> {
  return richTextToString(plugin, rem.text, {
    hierarchyRemIds: context?.hierarchyRemIds,
    selfRemId: rem._id,
  });
}

async function getBoundaryBlock(
  plugin: RNPlugin,
  boundaryRem: Rem,
  label: string,
  context: Rem2TexConversionContext
): Promise<string> {
  const children = await boundaryRem.getChildrenRem();
  const codeLines: string[] = [];
  const plainLines: string[] = [];

  const collectDescendantText = async (rem: Rem): Promise<void> => {
    // Powerup bookkeeping rems (a heading's Size, a todo's Status) are never boundary content.
    if (await isBookkeepingRem(rem)) return;
    if (await isIgnoredRem(plugin, rem, context)) return;
    // Nor is Rem2Tex's own output: a paragraph export left under Preamble would otherwise fold a
    // second \documentclass / \begin{document} into the boundary block.
    if (isRem2TexOutputRem(rem)) {
      if (context.log) context.log.counts.outputRemsSkipped += 1;
      return;
    }

    // A block made in the editor is code from end to end; in any other rem only code elements are.
    const isCode = await isEditorCodeBlock(rem);
    const codeOf = (side: unknown): Promise<string> =>
      isCode
        ? editorCodeText(plugin, side, { hierarchyRemIds: context.hierarchyRemIds })
        : richTextToString(plugin, side, { codeOnly: true });
    const codeLine = await codeOf(rem.text);
    const codeBackLine = await codeOf(rem.backText);

    if (codeLine) codeLines.push(codeLine);
    if (codeBackLine) codeLines.push(codeBackLine);

    // Fallback for users who place plain text rather than a code block.
    if (!codeLine && !codeBackLine) {
      const fallbackLine = await richTextToString(plugin, rem.backText ?? rem.text, {
        hierarchyRemIds: context.hierarchyRemIds,
      });
      if (fallbackLine) plainLines.push(fallbackLine);
    }

    const nestedChildren = await rem.getChildrenRem();
    for (const child of nestedChildren) {
      await collectDescendantText(child);
    }
  };

  // The boundary rem's own back text always counts: it holds the block when the rem has no
  // children, and must not be lost just because a note (or a bookkeeping rem) sits under it.
  const ownBackCode = await richTextToString(plugin, boundaryRem.backText, { codeOnly: true });
  if (ownBackCode) {
    codeLines.push(ownBackCode);
  }

  for (const child of children) {
    await collectDescendantText(child);
  }
  if (!ownBackCode) {
    // Plain-text fallback for the boundary rem itself. Its FRONT text is the "Preamble" / "End"
    // title, never the block (until 2026-09-03 that title was exported as the preamble).
    const ownBackPlain = await richTextToString(plugin, boundaryRem.backText, {
      hierarchyRemIds: context.hierarchyRemIds,
    });
    if (ownBackPlain) plainLines.push(ownBackPlain);
  }

  // Code blocks take precedence over plain text. When both exist, the plain lines are not lost
  // silently: they are appended as `% REM2TEX:` comment lines so the author sees them in the .tex.
  const selectedLines = codeLines.length > 0 ? codeLines : plainLines;
  const droppedPlainLines =
    codeLines.length > 0
      ? plainLines
          .flatMap((line) => line.split(TEX_LINE_BREAK))
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !isCodeMetadataArtifactLine(line))
      : [];
  const blockText = stripTrailingCodeMetadataArtifacts(selectedLines.join('\n').trim());
  let normalizedBlockText = blockText
    .split('\n')
    .filter((line) => !isFormattingMetadataLabel(line))
    .join('\n')
    .trim();
  if (normalizedBlockText && droppedPlainLines.length > 0) {
    for (const line of droppedPlainLines) {
      context.log?.warn({
        reason: `A plain-text rem under ${label} was not exported, because ${label} also has a code block and code takes precedence. It was appended as a % REM2TEX comment instead.`,
        subject: `${label} block`,
        quotesLabel: 'not exported',
        quotes: [`"${line.replace(/\s+/g, ' ').trim().slice(0, WARNING_QUOTE_MAX)}"`],
      });
    }
    const notes = droppedPlainLines.map(
      (line) =>
        `% REM2TEX: plain-text rem under ${label} not exported (code blocks take precedence): ${line.slice(0, 200)}`
    );
    normalizedBlockText = `${normalizedBlockText}\n${notes.join('\n')}`;
  }
  if (!normalizedBlockText) {
    throw new Rem2TexConversionError({
      code: 'EMPTY_BOUNDARY_BLOCK',
      headline: `The "${label}" block is empty`,
      whatHappened: `${label} is empty. Add a code block underneath it.`,
      hints: [
        `Put the LaTeX for "${label}" in a code block rem nested under the "${label}" rem (plain text works as a fallback).`,
        'Only code-block text is used when any exists; make sure the block is not just RemNote metadata lines.',
      ],
    });
  }

  return normalizedBlockText;
}

type PaperLayout = {
  preambleRem: Rem;
  endRem: Rem;
  /** Children strictly between Preamble and End, in outline order (never empty). */
  bodyRems: Rem[];
  /** Children before Preamble (a Scratchpad, notes) — ignored. */
  ignoredBefore: Rem[];
  /** Children after End (Supplementary Information, earlier exports) — ignored. */
  ignoredAfter: Rem[];
};

/**
 * A paper is a rem whose children contain a `Preamble`, an `End` after it, and at least one rem
 * between them. Children before Preamble and after End are ignored. `anchorRem`, when it is one of
 * the children and is itself titled Preamble, is the Preamble used (so running on a specific
 * Preamble rem anchors on that rem); otherwise the first child titled Preamble is.
 */
async function findPaperLayout(
  plugin: RNPlugin,
  paperRem: Rem,
  anchorRem?: Rem
): Promise<PaperLayout | undefined> {
  const children = await paperRem.getChildrenRem();
  if (children.length < 3) return undefined;

  let preambleIndex = -1;
  if (anchorRem && anchorRem._id !== paperRem._id) {
    const anchorIndex = children.findIndex((child) => child._id === anchorRem._id);
    if (anchorIndex !== -1 && (await getRemTitle(plugin, children[anchorIndex])) === REQUIRED_PREAMBLE_NAME) {
      preambleIndex = anchorIndex;
    }
  }
  if (preambleIndex === -1) {
    for (let i = 0; i < children.length; i += 1) {
      if ((await getRemTitle(plugin, children[i])) === REQUIRED_PREAMBLE_NAME) {
        preambleIndex = i;
        break;
      }
    }
  }
  if (preambleIndex === -1) return undefined;

  let endIndex = -1;
  for (let i = preambleIndex + 1; i < children.length; i += 1) {
    if ((await getRemTitle(plugin, children[i])) === REQUIRED_END_NAME) {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1 || endIndex - preambleIndex < 2) return undefined;

  return {
    preambleRem: children[preambleIndex],
    endRem: children[endIndex],
    bodyRems: children.slice(preambleIndex + 1, endIndex),
    ignoredBefore: children.slice(0, preambleIndex),
    ignoredAfter: children.slice(endIndex + 1),
  };
}

/** One-line diagnosis of why `rem` is not a paper (for the NOT_A_PAPER toast). */
async function explainNotAPaper(
  plugin: RNPlugin,
  rem: Rem,
  anchorRem?: Rem
): Promise<string> {
  const children = await rem.getChildrenRem();
  const titles: string[] = [];
  for (const child of children) titles.push(await getRemTitle(plugin, child));
  // Mirror findPaperLayout: when the command was started on a `Preamble` child, that rem is the
  // anchor, so the diagnosis must be about it and not about the first Preamble in the outline.
  let preambleIndex = -1;
  if (anchorRem) {
    const anchorIndex = children.findIndex((child) => child._id === anchorRem._id);
    if (anchorIndex !== -1 && titles[anchorIndex] === REQUIRED_PREAMBLE_NAME) preambleIndex = anchorIndex;
  }
  if (preambleIndex === -1) preambleIndex = titles.indexOf(REQUIRED_PREAMBLE_NAME);
  if (preambleIndex === -1) return `no child titled "${REQUIRED_PREAMBLE_NAME}"`;
  const endIndex = titles.indexOf(REQUIRED_END_NAME, preambleIndex + 1);
  if (endIndex === -1) {
    return anchorRem && preambleIndex === children.findIndex((child) => child._id === anchorRem._id)
      ? `no child titled "${REQUIRED_END_NAME}" after this "${REQUIRED_PREAMBLE_NAME}"`
      : `no child titled "${REQUIRED_END_NAME}" after "${REQUIRED_PREAMBLE_NAME}"`;
  }
  if (endIndex - preambleIndex < 2) {
    return `nothing between "${REQUIRED_PREAMBLE_NAME}" and "${REQUIRED_END_NAME}"`;
  }
  return `a "${REQUIRED_PREAMBLE_NAME}"/"${REQUIRED_END_NAME}" pair that does not enclose the rem the command started on`;
}

/**
 * Where is the paper? The focused rem itself when it is a paper (see `findPaperLayout`), otherwise
 * its parent when that is one — so the command works from the paper rem or from any of its children
 * (Preamble, Abstract, …). Anything else is a typed `NOT_A_PAPER` error for the command to toast.
 */
export async function resolvePaperRoot(
  plugin: RNPlugin,
  focusedRem: Rem
): Promise<{ paperRem: Rem; layout: PaperLayout }> {
  const own = await findPaperLayout(plugin, focusedRem);
  if (own) return { paperRem: focusedRem, layout: own };

  const parent = focusedRem.parent ? await plugin.rem.findOne(focusedRem.parent) : undefined;
  if (parent) {
    const viaParent = await findPaperLayout(plugin, parent, focusedRem);
    if (viaParent) return { paperRem: parent, layout: viaParent };
  }

  const focusedTitle = (await getRemTitle(plugin, focusedRem)).trim() || '(untitled)';
  const ownReason = await explainNotAPaper(plugin, focusedRem);
  const parentReason = parent
    ? `its parent "${(await getRemTitle(plugin, parent)).trim() || '(untitled)'}" has ${await explainNotAPaper(plugin, parent, focusedRem)}`
    : 'it has no parent';
  throw new Rem2TexConversionError({
    code: 'NOT_A_PAPER',
    headline: 'Not a paper',
    whatHappened: `"${focusedTitle}" has ${ownReason}, and ${parentReason}.`,
    hints: [
      `A paper is a rem with children "${REQUIRED_PREAMBLE_NAME}" … "${REQUIRED_END_NAME}" and at least one rem between them; run the command on that rem or on any of those children.`,
    ],
  });
}

/**
 * Session-storage key holding the rem the caret was last in, as `{ remId, capturedAt }`.
 *
 * The Omnibar wipes `focus.getFocusedRem()` before a command's `action` runs — the same theft
 * already documented for `editor.getSelection()`, and measured again on 2026-10-12: clicking a rem
 * gives `getFocusedRem() === that rem`, and one `Cmd+/` later it is `null`. Without a cache the
 * resolver falls through to the OPEN PANE's rem, so a paper nested inside the open document is
 * invisible and the command reports "no child titled Preamble" about the document.
 *
 * `src/widgets/index.tsx` writes this from its `EditorSelectionChanged` listener, where focus is
 * still live. It is deliberately NOT consumed on read: the popup resolves the target twice (once to
 * preview, once to run), and a one-shot cache would strand the second call.
 */
/** The rem open in the focused pane, or undefined — never throws. */
async function openPaneRemId(plugin: RNPlugin): Promise<string | undefined> {
  try {
    const paneId = await plugin.window.getFocusedPaneId();
    return (await plugin.window.getOpenPaneRemId(paneId)) || undefined;
  } catch {
    return undefined;
  }
}

/** Is `rem` the pane's rem, or somewhere underneath it? Walks parents, bounded like the Zotero walk. */
async function isSelfOrDescendantOf(
  plugin: RNPlugin,
  rem: Rem,
  ancestorId: string | undefined
): Promise<boolean> {
  // With no pane to compare against there is nothing to contradict the cache, so trust it.
  if (!ancestorId) return true;
  let current: Rem | undefined = rem;
  for (let hops = 0; hops < 64 && current; hops += 1) {
    if (current._id === ancestorId) return true;
    const parentId: string | undefined = current.parent ?? undefined;
    if (!parentId) return false;
    current = (await plugin.rem.findOne(parentId)) ?? undefined;
  }
  return false;
}

export const REM2TEX_FOCUS_CACHE_KEY = 'rem2tex-last-focused-rem';
/** How long a cached caret position may stand in for live focus. */
export const REM2TEX_FOCUS_CACHE_TTL_MS = 120_000;

export type Rem2TexFocusCacheEntry = { remId: string; capturedAt: number };

export async function getFocusedParentRem(plugin: RNPlugin): Promise<Rem> {
  const focusedRem = await plugin.focus.getFocusedRem();
  if (focusedRem) return focusedRem;

  // Live focus is gone (the Omnibar, or a popup, took it). Fall back to where the caret last was,
  // which is the rem the author actually clicked, BEFORE falling back to the open pane.
  const paneRemIdForGuard = await openPaneRemId(plugin);
  try {
    const cached = await plugin.storage.getSession<Rem2TexFocusCacheEntry>(REM2TEX_FOCUS_CACHE_KEY);
    if (cached?.remId && Date.now() - cached.capturedAt < REM2TEX_FOCUS_CACHE_TTL_MS) {
      const cachedRem = await plugin.rem.findOne(cached.remId);
      // Only honour a remembered caret that is still inside what the author is LOOKING at. Without
      // this, clicking a rem, navigating elsewhere and running the command would export the rem you
      // left rather than the document you are on — worse than the open-pane fallback it replaces.
      if (cachedRem && (await isSelfOrDescendantOf(plugin, cachedRem, paneRemIdForGuard))) return cachedRem;
    }
  } catch {
    /* no cache available: carry on down the chain */
  }

  const selected = await plugin.editor.getSelectedRem();
  const selectedRemId = selected?.remIds?.[0];
  if (selectedRemId) {
    const selectedRem = await plugin.rem.findOne(selectedRemId);
    if (!selectedRem) {
      throw new Rem2TexConversionError({
        code: 'INACCESSIBLE_REM',
        headline: 'The selected rem is not accessible to this plugin',
        whatHappened: 'The selected rem is not accessible to this plugin.',
        hints: ['Check the plugin permissions in Settings → Plugins, then focus the paper rem and retry.'],
      });
    }
    return selectedRem;
  }

  if (paneRemIdForGuard) {
    const paneRem = await plugin.rem.findOne(paneRemIdForGuard);
    if (paneRem) return paneRem;
  }

  throw new Rem2TexConversionError({
    code: 'NO_FOCUSED_REM',
    headline: 'No focused rem',
    whatHappened: 'No focused rem found. Open or focus the Paper rem before running Rem2Tex.',
    hints: [
      'Click the paper rem (or its "Preamble" rem) so it is focused, or select it, then run the command again.',
    ],
  });
}

/**
 * Where TeX ends an input line: LF, CRLF, and a lone CR too (TeX Live reads all three as line ends).
 * Every `%` comment line is split on this, so no text after a CR escapes its comment (2026-11-25).
 */
const TEX_LINE_BREAK = /\r\n?|\n/;

async function todoComment(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string> {
  const status = await rem.getTodoStatus();
  const marker = status === 'Finished' ? '[X]' : '[ ]';
  const text = await richTextToString(plugin, rem.text, {
    hierarchyRemIds: context.hierarchyRemIds,
    todoContentResolvePinsAsText: true,
    log: context.log,
    citationItemDocs: context.citationItemDocs,
    selfRemId: rem._id,
  });
  const cleaned = stripTodoCommentArtifactCitations(text);
  if (!cleaned) return `% TODO ${marker}`;
  // Every physical line must carry its own `%`. A lone newline survives the whitespace collapse
  // above (a soft line break, or a pin to a multi-line code block resolved as text), and an
  // unprefixed continuation line would otherwise be emitted as real LaTeX body content. TeX ends a
  // line at a lone CR as well as at LF and CRLF, so all three split (2026-11-25).
  const [first, ...rest] = cleaned.split(TEX_LINE_BREAK);
  const lines = [`% TODO ${marker} ${first}`.trimEnd()];
  for (const line of rest) {
    const trimmed = line.trim();
    if (trimmed.length > 0) lines.push(`% ${trimmed}`);
  }
  return lines.join('\n');
}

async function shouldExportTodoAsComment(
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<boolean> {
  const mode = context.todoExportMode ?? 'all';
  if (mode === 'none') return false;
  if (mode === 'all') return true;
  const status = await rem.getTodoStatus();
  return status !== 'Finished';
}

/** Spaces before each `%` per nesting depth (depth 1 = first level under root todo). */
const TODO_COMMENT_DEPTH_SPACES = 1;
const TODO_COMMENT_LABEL_MAX = 240;

/** RemNote todo status pins often serialize as `\\cite{Status}`; strip from comment-only output. */
function stripTodoCommentArtifactCitations(text: string): string {
  return text
    .replace(/\\cite\{Status\}/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Drop a citation or reference command whose argument came out EMPTY.
 *
 * Comment-tree labels are built from `flattenRawTitleText`, which deliberately ignores `i:'q'`
 * elements — so a rem whose citation argument is nothing but references (`\cite{` + ref + `}`,
 * which is exactly what the citekey rewrite writes) collapses to a bare `\cite{}` in the label.
 * An empty citation is never wanted in a comment, and stripping it also keeps the rewrite
 * output-neutral: the same child labels identically whether its work is named by a pin or by a
 * written citekey.
 */
/**
 * Empty items out of every citation or reference key list: `\cite{a, }` → `\cite{a}`, `\cite{, a}`
 * → `\cite{a}`, `\cite{a, , b}` → `\cite{a, b}`, leaving the rest of the spacing as typed. That is
 * what a key list looks like once its references are ignored, so a comment-tree label reads the
 * same before and after the citekey rewrite puts a reference beside every pin (2026-11-24).
 */
function dropEmptyCitationKeys(text: string): string {
  if (!text.includes(',')) return text;
  const names = [...CITATION_WRAPPER_COMMANDS, ...REFERENCE_WRAPPER_COMMANDS].join('|');
  return text.replace(
    new RegExp(`(\\\\(?:${names})\\*?(?:\\[[^\\]]*\\])*\\{)([^{}]*)\\}`, 'g'),
    (_match, head: string, inner: string) => {
      let cleaned = inner;
      let previous: string;
      do {
        previous = cleaned;
        cleaned = cleaned.replace(/,\s*,/g, ',');
      } while (cleaned !== previous);
      cleaned = cleaned.replace(/^\s*,\s*/, '').replace(/\s*,\s*$/, '');
      return `${head}${cleaned}}`;
    }
  );
}

function stripEmptyCitationCommands(text: string): string {
  if (!text.includes('{')) return text;
  const names = [...CITATION_WRAPPER_COMMANDS, ...REFERENCE_WRAPPER_COMMANDS].join('|');
  // An argument holding no KEYS: empty, whitespace, or nothing but separators. Two pins in one
  // `\cite{}` leave `{, }` rather than `{}` once the references are ignored (seen in a real
  // export, 2026-10-09), so commas count as empty too.
  return text
    .replace(new RegExp(`\\\\(?:${names})\\*?(?:\\[[^\\]]*\\])*\\{[\\s,]*\\}`, 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function getCommentTreeLabel(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string> {
  // The raw text ignores references, so the citekey rewrite's `\cite{⟨ref⟩⟨pin⟩, …}` reads as
  // `\cite{, }` here: drop the empty items and the emptied commands before deciding there is text.
  let raw = stripEmptyCitationCommands(dropEmptyCitationKeys(flattenRawTitleText(rem.text))).trim();
  if (!raw) {
    // Nothing but maths, images or references: fall back to the diagnostic preview, with the
    // references left out as the raw text leaves them out. A ⟨pin⟩ marker read differently once the
    // rewrite had put `\cite{⟨ref⟩⟨pin⟩}` around it, and a child that is only pins gets no line at
    // all, however many pins it has (2026-11-24).
    const diag = sanitizeDiagnosticExcerpt(buildDiagnosticRemTextPreview(rem.text));
    raw = stripEmptyCitationCommands(dropEmptyCitationKeys(diag.replace(/⟨pin⟩|<pin>|‹pin›/gi, ''))).trim();
    if (!raw) return '';
  }
  raw = stripTodoCommentArtifactCitations(raw);
  raw = stripEmptyCitationCommands(raw);
  const single = raw.replace(/\s+/g, ' ').trim();
  if (!single) return '';
  if (single.length <= TODO_COMMENT_LABEL_MAX) return single;
  return `${single.slice(0, TODO_COMMENT_LABEL_MAX - 1)}…`;
}

function leadingSpacesForTodoCommentDepth(depth: number): string {
  return ' '.repeat(Math.max(0, depth) * TODO_COMMENT_DEPTH_SPACES);
}

/**
 * The ignore tag: the **top-level** rem titled exactly `Rem2Tex-ignore` (the toggle command creates
 * it there). Tagging a rem with it hides the rem and its subtree from every export.
 */
export const REM2TEX_IGNORE_TAG = 'Rem2Tex-ignore';

/**
 * Ids of every rem tagged with the top-level `Rem2Tex-ignore` rem, fetched once per conversion via
 * the tag's reverse lookup (`taggedRem`). `undefined` when no such tag rem exists — then no
 * per-rem check happens at all, so authors who never use the tag pay nothing.
 */
async function loadIgnoredRemIds(plugin: RNPlugin): Promise<Set<string> | undefined> {
  try {
    const tagRem = await findIgnoreTagRem(plugin);
    if (!tagRem) return undefined;
    return new Set((await tagRem.taggedRem()).map((rem) => rem._id));
  } catch {
    return undefined;
  }
}

/**
 * A rem tagged `Rem2Tex-ignore` is skipped together with its whole subtree, in every todo mode and
 * wherever it sits (body, todo/comment trees, Preamble/End descendants). Skips are listed in the
 * log. Membership comes from `context.ignoredRemIds` (see `loadIgnoredRemIds`) — no SDK call here.
 */
async function isIgnoredRem(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<boolean> {
  if (!context.ignoredRemIds?.has(rem._id)) return false;
  if (context.log) {
    const title = flattenRawTitleText(rem.text).trim() || (await getRemTitle(plugin, rem, context)).trim() || '(untitled)';
    let path: string | undefined;
    try {
      path = (await getRelativeSourceRemHierarchy(plugin, rem, context))?.join(' > ');
    } catch {
      path = undefined;
    }
    context.log.ignored(`"${title}"${path && path !== title ? ` (${path})` : ''}`);
  }
  return true;
}

/** The KB's canonical `Rem2Tex-ignore` tag rem: the TOP-LEVEL one, which is what exports honour. */
export async function findIgnoreTagRem(plugin: RNPlugin): Promise<Rem | undefined> {
  return plugin.rem.findByName([REM2TEX_IGNORE_TAG], null);
}

/**
 * Add the `Rem2Tex-ignore` tag to `rem` (creating the tag rem on first use) or remove it when it is
 * already there. Backs the "Toggle Rem2Tex-ignore" command so the tag name need not be remembered.
 * Add-vs-remove is decided against the SAME rem exports honour (the top-level tag), so the toast can
 * never claim a rem "exports again" when a look-alike tag nested elsewhere never hid it.
 */
export async function toggleIgnoreTag(plugin: RNPlugin, rem: Rem): Promise<'added' | 'removed'> {
  const canonical = await findIgnoreTagRem(plugin);
  if (canonical) {
    const tagged = (await rem.getTagRems()).some((tag) => tag._id === canonical._id);
    if (tagged) {
      await rem.removeTag(canonical._id);
      return 'removed';
    }
    await rem.addTag(canonical);
    return 'added';
  }
  // No top-level tag rem yet: create it, so later exports (and this command) can find it by name.
  const created = await plugin.rem.createRem();
  if (!created) {
    throw new Error(`Could not create the "${REM2TEX_IGNORE_TAG}" tag rem.`);
  }
  await created.setText([REM2TEX_IGNORE_TAG]);
  await rem.addTag(created);
  return 'added';
}

/**
 * True when a rem's text begins with `%` and is not a code element. Decided from the raw rich text, so
 * it costs no lookups; a leading pin/reference means "not a comment".
 */
function startsWithPercent(rem: Rem): boolean {
  const elements: unknown[] = Array.isArray(rem.text) ? rem.text : [];
  for (const element of elements) {
    if (typeof element === 'string') {
      if (!element.trim()) continue;
      return element.trimStart().startsWith('%');
    }
    if (element && typeof element === 'object') {
      const entry = element as Record<string, unknown>;
      if ((entry.i === 'm' || entry.i === undefined) && typeof entry.text === 'string') {
        if (!entry.text.trim()) continue;
        if (isCodeTextElement(entry)) return false;
        return entry.text.trimStart().startsWith('%');
      }
    }
    return false;
  }
  return false;
}

/**
 * A rem whose text begins with `%` (and is not a code block) is a LaTeX comment, exported like a
 * todo: verbatim, with its subtree as an indented comment tree. In a code block a `%` line is part of
 * the LaTeX around it, so the block is exported as code.
 */
async function isCommentRem(rem: Rem): Promise<boolean> {
  return startsWithPercent(rem) && !(await isEditorCodeBlock(rem));
}

/**
 * The comment line(s) for a `%` rem: pins resolve as in todo comments, nothing is LaTeX-escaped,
 * and every line of a multi-line text carries its own `%`.
 */
async function commentRemLines(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string> {
  const text = (
    await richTextToString(plugin, rem.text, {
      hierarchyRemIds: context.hierarchyRemIds,
      todoContentResolvePinsAsText: true,
      log: context.log,
      citationItemDocs: context.citationItemDocs,
      selfRemId: rem._id,
    })
  ).replace(/\\cite\{Status\}/gi, '');
  const lines = text
    .split(TEX_LINE_BREAK)
    .map((line) => line.trim())
    .filter((line, index) => index === 0 || line.length > 0)
    .map((line) => (line.startsWith('%') ? line : `% ${line}`));
  return lines.length > 0 ? lines.join('\n') : '%';
}

/** Push a (possibly multi-line) `%` comment with `depth` leading spaces before each `%`. */
function emitIndentedCommentBlock(output: string[], raw: string, depth: number): void {
  const lead = leadingSpacesForTodoCommentDepth(depth);
  for (const line of raw.split(TEX_LINE_BREAK)) {
    const rest = line.startsWith('%') ? line.slice(1) : line;
    output.push(`${lead}%${rest}`);
  }
}

/** Emit direct children of a todo / `%` comment rem as indented `%` comment lines and recurse. */
async function emitTodoChildrenAsCommentTree(
  plugin: RNPlugin,
  parentRem: Rem,
  output: string[],
  context: Rem2TexConversionContext,
  depth: number
): Promise<void> {
  const children = await parentRem.getChildrenRem();
  const lead = leadingSpacesForTodoCommentDepth(depth);
  for (const child of children) {
    if (await isTodoHeadingMetadataChild(plugin, child)) {
      continue;
    }
    if (context.skipRemSubtreeIds?.has(child._id)) {
      continue;
    }
    // Rem2Tex's own exports are never comment-tree content either (a paragraph export under a
    // todo would otherwise be re-emitted, and grow, on every run).
    if (isRem2TexOutputRem(child)) {
      if (context.log) context.log.counts.outputRemsSkipped += 1;
      continue;
    }
    if (await isIgnoredRem(plugin, child, context)) {
      continue;
    }
    const childIsHeading = (await child.getFontSize()) !== undefined;
    const childIsTodo = await child.isTodo();
    if (childIsTodo && !childIsHeading) {
      if (await shouldExportTodoAsComment(child, context)) {
        if (context.log) context.log.counts.todoComments += 1;
        emitIndentedCommentBlock(output, await todoComment(plugin, child, context), depth);
        await reportDanglingReferences(plugin, child, context);
        await emitTodoChildrenAsCommentTree(plugin, child, output, context, depth + 1);
      } else {
        await noteSkippedTodo(plugin, child, context);
      }
    } else if (!childIsHeading && startsWithPercent(child)) {
      // Everything in here is a comment already, so a code block starting with `%` keeps its lines too.
      if (context.log) context.log.counts.commentRems += 1;
      emitIndentedCommentBlock(output, await commentRemLines(plugin, child, context), depth);
      await reportDanglingReferences(plugin, child, context);
      await emitTodoChildrenAsCommentTree(plugin, child, output, context, depth + 1);
    } else {
      const label = await getCommentTreeLabel(plugin, child, context);
      if (label.length > 0) {
        output.push(`${lead}%  - ${label}`);
      }
      await emitTodoChildrenAsCommentTree(plugin, child, output, context, depth + 1);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Cross-references (2026-11-24): label pins, and a check of every reference against the labels.
 *
 * 1. Label pins, in every export. A pin — or an inline reference — typed INSIDE a reference
 *    command's braces is replaced by the `\label` of the rem it points at, so
 *    `Figure~\ref{` + pin + `}` exports as `Figure~\ref{fig:x}`. It is opt-in by placement, exactly
 *    like `\cite{` + pin + `}`: every other pin is still dropped (2026-09-03 design). The label is
 *    read from the target's own code, then an image rem's figure/table blocks, then its own text and
 *    maths; a HEADING without one gets a generated `\label{sec:<title>}`, written after its
 *    sectioning command only because a pin points at it. A pin that cannot be filled in is left
 *    out, as before (`\ref{}`), and the Log says why.
 *    The April design resolved EVERY local pin and threw on a missing label; it failed more exports
 *    than it helped and was removed on 2026-09-03. This one never fails an export — keep it so.
 * 2. The check, paper exports only. Every `\label` and every reference the paper emits — body,
 *    headings, figure blocks and both boundary blocks, never a `%` comment — is indexed with the rem
 *    it came from. `reportCrossReferences` then warns about references to labels nothing defines,
 *    empty references, labels defined twice, and figures or tables nothing refers to. Warnings
 *    only: the output never changes.
 * ---------------------------------------------------------------------------------------------- */

export type Rem2TexCrossRefs = {
  /** Paper exports: index what is emitted, for `reportCrossReferences`. */
  check: boolean;
  /** `float` names the figure or table a label sits in, so two floats in one code block count apart. */
  labels: Array<{ key: string; rem: Rem; subject: string; inFloat: boolean; float?: string }>;
  /** `subject` is set when the reference sits in a heading, figure, table or equation. */
  refs: Array<{ key: string; command: string; rem: Rem; subject?: string }>;
  /** Reference commands whose argument came out empty (`\ref{}`). */
  emptyRefs: Array<{ command: string; rem: Rem; subject?: string }>;
  /**
   * `<rem id> <command>` for every pin that could not be filled in. It was warned about where it
   * sits, so the check does not report what it left behind a second time.
   */
  unfilled: Set<string>;
  /** References filled in from a pin. */
  pinned: number;
  /** The label generated for each heading a pin points at, by heading rem id. */
  headingLabels: Map<string, string>;
  /** Where each emitted heading's sectioning line sits, so a generated label can follow it. */
  headingLines: Map<string, { output: string[]; index: number; rem: Rem }>;
  /** Generated heading labels actually written into the output. */
  headingLabelsAdded: number;
  /** Per paper rem id: what `paperHeadingScan` read of it, and the labels given out so far. */
  paperHeadingLabels: Map<string, Promise<PaperHeadingScan>>;
  /** Headings a pin points at that LaTeX does not number, so they get no label (r2-12). */
  unnumberedHeadings: Set<string>;
};

export function emptyCrossRefs(check: boolean): Rem2TexCrossRefs {
  return {
    check,
    labels: [],
    refs: [],
    emptyRefs: [],
    unfilled: new Set(),
    pinned: 0,
    headingLabels: new Map(),
    headingLines: new Map(),
    headingLabelsAdded: 0,
    paperHeadingLabels: new Map(),
    unnumberedHeadings: new Set(),
  };
}

/** cleveref's commands that take a comma-separated LIST of labels; every other one takes one. */
const LIST_REFERENCE_COMMANDS = new Set(['cref', 'Cref', 'cpageref', 'Cpageref', 'labelcref', 'labelcpageref']);
/** Range commands take two labels, `{first}{last}`. */
const RANGE_REFERENCE_COMMANDS = new Set([
  'crefrange',
  'Crefrange',
  'cpagerefrange',
  'Cpagerefrange',
  'vrefrange',
  'vpagerefrange',
]);

const FLOAT_ENVIRONMENT_PATTERN =
  /\\begin\{(?:figure|table|sidewaysfigure|sidewaystable|wrapfigure|wraptable)\*?\}/;

/** A generated heading label is `sec:` plus at most this many characters of the title. */
const HEADING_LABEL_SLUG_MAX = 40;

type ReferenceGroup = { command: string; open: number; close: number };

/**
 * Every label argument of every reference command in `text`, as the offsets of its `{` and of the
 * matching `}`; a range command contributes two. It reads emitted LaTeX and a rich-text projection
 * alike. `balanced` is false when some command's braces never close.
 */
function findReferenceGroups(text: string): { groups: ReferenceGroup[]; balanced: boolean } {
  const groups: ReferenceGroup[] = [];
  let balanced = true;
  const pattern = /\\([A-Za-z]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const command = match[1];
    if (!REFERENCE_WRAPPER_COMMANDS.has(command) || isEscaped(text, match.index)) continue;
    let cursor = pattern.lastIndex;
    if (text[cursor] === '*') cursor += 1;
    // varioref's `\vpageref[here][there]{key}` and `\vrefrange[text]{a}{b}` take options first.
    while (text[cursor] === '[') {
      const optionsEnd = findMatchingGroup(text, cursor, '[', ']');
      if (optionsEnd === -1) break;
      cursor = optionsEnd;
    }
    const wanted = RANGE_REFERENCE_COMMANDS.has(command) ? 2 : 1;
    for (let n = 0; n < wanted && text[cursor] === '{'; n += 1) {
      const end = findMatchingGroup(text, cursor, '{', '}');
      if (end === -1) {
        balanced = false;
        break;
      }
      groups.push({ command, open: cursor, close: end - 1 });
      cursor = end;
    }
  }
  return { groups, balanced };
}

/** The keys one reference argument names: a list for cleveref's list commands, else all of it. */
function referenceKeysOf(command: string, argument: string): string[] {
  const parts = LIST_REFERENCE_COMMANDS.has(command) ? argument.split(',') : [argument];
  return parts.map((part) => part.trim()).filter((key) => key.length > 0);
}

/**
 * Whether a key can be checked at all. A macro parameter (`\ref{#1}` inside a `\newcommand`) or a
 * key built from other commands is resolved by TeX, not here: skip it rather than cry wolf.
 */
function isCheckableKey(key: string): boolean {
  return !/[#\\{}]/.test(key);
}

/** How a reference is quoted back in a warning. */
function quoteReference(command: string, key: string): string {
  return command === 'hyperref' ? `\\hyperref[${key}]` : `\\${command}{${key}}`;
}

/** The `\label` keys in `code` with where each sits, in order of appearance. */
function labelsAt(code: string): Array<{ key: string; at: number }> {
  const labels: Array<{ key: string; at: number }> = [];
  for (const match of code.matchAll(/\\label\{([^{}]*)\}/g)) {
    if (match.index === undefined || isEscaped(code, match.index)) continue;
    const key = match[1].trim();
    if (key && isCheckableKey(key)) labels.push({ key, at: match.index });
  }
  return labels;
}

/** The `\label` keys in `code`, in order of appearance. */
function labelKeysIn(code: string): string[] {
  return labelsAt(code).map((label) => label.key);
}

/**
 * Each figure or table environment in `code` as `[start, end)`; one left open runs to the end, as
 * a float split across sibling rems does. Two floats in one code block are two (2026-11-25: they
 * were pooled, so a never-cited one hid behind its cited neighbour).
 */
function floatSpans(code: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const begin = new RegExp(FLOAT_ENVIRONMENT_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = begin.exec(code)) !== null) {
    if (isEscaped(code, match.index)) continue;
    const endTag = match[0].replace('\\begin', '\\end');
    const close = code.indexOf(endTag, begin.lastIndex);
    const end = close === -1 ? code.length : close + endTag.length;
    spans.push([match.index, end]);
    begin.lastIndex = end;
  }
  return spans;
}

/**
 * Everything after an unescaped `%` dropped, line by line: a commented-out `\ref` is no reference. A
 * line ends at LF, CRLF or a lone CR, as in TeX (2026-11-25, r2-08); the line ends themselves stay.
 */
function withoutLatexComments(text: string): string {
  return text
    .split(/(\r\n?|\n)/)
    .map((piece, index) => {
      if (index % 2 === 1) return piece;
      const at = firstCommentIndex(piece);
      return at === -1 ? piece : piece.slice(0, at);
    })
    .join('');
}

/** LaTeX the rem itself carries — its text, code and maths — never what its references point at. */
function ownLatexText(richText: unknown): string {
  if (!Array.isArray(richText)) return '';
  return richText
    .map((element) => {
      if (typeof element === 'string') return element;
      const entry = (element ?? {}) as Record<string, unknown>;
      const own = entry.i === 'm' || entry.i === 'x' || entry.i === undefined;
      return own && typeof entry.text === 'string' ? entry.text : '';
    })
    .join('');
}

/** `Figure "caption…"`, `Table "caption…"` or `Equation "…"` when `emitted` is one, else undefined. */
function environmentSubject(emitted: string): string | undefined {
  const elide = (text: string): string => {
    const folded = text.replace(/\s+/g, ' ').trim();
    return folded.length > 70 ? `${folded.slice(0, 69)}…` : folded;
  };
  const captionAt = emitted.search(/\\caption(?:\[[^\]]*\])?\{/);
  if (captionAt !== -1) {
    const open = emitted.indexOf('{', captionAt);
    const end = findMatchingGroup(emitted, open, '{', '}');
    if (end !== -1) {
      const kind = /\\begin\{(?:sideways|wrap)?table/.test(emitted) ? 'Table' : 'Figure';
      return `${kind} "${elide(emitted.slice(open + 1, end - 1))}"`;
    }
  }
  const equation = /\\begin\{(equation|align|gather|multline|eqnarray)(\*?)\}([\s\S]*?)\\end\{\1\2\}/.exec(emitted);
  if (equation) {
    const body = elide(equation[3].replace(/\\label\{[^{}]*\}/g, ''));
    if (body) return `Equation "${body}"`;
  }
  return undefined;
}

/** What a warning calls the rem a label lives in: its figure, table or equation, else its title. */
function crossRefSubject(rem: Rem, emitted: string): string {
  const environment = environmentSubject(emitted);
  if (environment) return environment;
  const title = displayTitleForWarning(rem, WARNING_SUBJECT_MAX);
  return title === '(untitled)' ? 'Rem' : `Rem "${title}"`;
}

/**
 * A rem named by the text around `needle`, pins shown as ⟨pin⟩ and nothing stripped — the usual
 * warning title drops an empty `\ref{}`, which is the very thing an empty-reference warning is about.
 */
function textAroundForWarning(rem: Rem, needle: string): string {
  const folded = sanitizeDiagnosticExcerpt(buildDiagnosticRemTextPreview(rem.text)).replace(/\s+/g, ' ').trim();
  if (!folded) return 'Rem';
  const at = folded.indexOf(needle);
  if (at === -1) {
    return `Rem "${folded.length > WARNING_SUBJECT_MAX ? `${folded.slice(0, WARNING_SUBJECT_MAX - 1)}…` : folded}"`;
  }
  const start = Math.max(0, at - 50);
  const end = Math.min(folded.length, at + needle.length + 30);
  return `Rem "${start > 0 ? '…' : ''}${folded.slice(start, end).trim()}${end < folded.length ? '…' : ''}"`;
}

function headingSubject(rem: Rem): string {
  const title = displayTitleForWarning(rem, WARNING_SUBJECT_MAX);
  return title === '(untitled)' ? 'Heading' : `Heading "${title}"`;
}

/** The words around one pin, shown as ⟨pin⟩: a long paragraph is named by the pin's neighbourhood. */
function pinContextForWarning(text: unknown[], index: number): string {
  const mark = '\u0000';
  const folded = sanitizeDiagnosticExcerpt(
    buildDiagnosticRemTextPreview(text.map((element, i) => (i === index ? mark : element)))
  ).replace(/\s+/g, ' ');
  const at = folded.indexOf(mark);
  if (at === -1) return folded.trim();
  const before = folded.slice(0, at);
  const after = folded.slice(at + 1);
  const head = before.length > 60 ? `…${before.slice(-60).trimStart()}` : before.trimStart();
  const tail = after.length > 30 ? `${after.slice(0, 30).trimEnd()}…` : after.trimEnd();
  return `${head}⟨pin⟩${tail}`;
}

/** The outline path to a rem's PARENT — the warning names the rem itself in its subject line. */
async function parentPathForWarning(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string | undefined> {
  const full = await safeHierarchyPath(plugin, rem, context);
  const parent = full?.split(' > ').slice(0, -1).join(' > ');
  return shortenPathForWarning(parent || undefined);
}

/**
 * Index one emitted chunk's labels and references for the check (paper exports only). Text after an
 * unescaped `%` is a comment and is not read.
 */
function noteCrossReferences(
  rem: Rem,
  emitted: string,
  context: Rem2TexConversionContext,
  subject?: string,
  /** Which block of the rem this is, when it emits several (an image rem's figure blocks). */
  block?: number
): void {
  const index = context.crossRefs;
  if (!index?.check || !emitted) return;
  const code = withoutLatexComments(emitted);
  const labels = labelsAt(code);
  const { groups } = findReferenceGroups(code);
  // `\hyperref[label]{text}` names its label in the OPTIONS — counted, so its figure is not orphaned.
  const hyperrefs = [...code.matchAll(/\\hyperref\[([^\]]*)\]/g)]
    .filter((match) => match.index === undefined || !isEscaped(code, match.index))
    .map((match) => match[1].trim())
    .filter((key) => key.length > 0 && isCheckableKey(key));
  if (labels.length === 0 && groups.length === 0 && hyperrefs.length === 0) return;
  const floats = floatSpans(code);
  for (const { key, at } of labels) {
    const float = floats.findIndex(([start, end]) => at >= start && at < end);
    if (float === -1) {
      index.labels.push({ key, rem, subject: subject ?? crossRefSubject(rem, code), inFloat: false });
      continue;
    }
    const [start, end] = floats[float];
    index.labels.push({
      key,
      rem,
      subject: subject ?? crossRefSubject(rem, code.slice(start, end)),
      inFloat: true,
      float: `${rem._id} ${block ?? 0} ${float}`,
    });
  }
  // A reference in prose is named by the words around it, when it is reported (`textAroundForWarning`).
  const refSubject = subject ?? environmentSubject(code);
  for (const group of groups) {
    const argument = code.slice(group.open + 1, group.close);
    if (!argument.trim()) {
      index.emptyRefs.push({ command: group.command, rem, subject: refSubject });
      continue;
    }
    for (const key of referenceKeysOf(group.command, argument)) {
      if (isCheckableKey(key)) index.refs.push({ key, command: group.command, rem, subject: refSubject });
    }
  }
  for (const key of hyperrefs) index.refs.push({ key, command: 'hyperref', rem, subject: refSubject });
}

/** Warn about every cross-reference problem the index shows (paper exports). Never changes the output. */
async function reportCrossReferences(plugin: RNPlugin, context: Rem2TexConversionContext): Promise<void> {
  const index = context.crossRefs;
  const log = context.log;
  if (!index?.check || !log) return;
  const pathOf = (rem: Rem): Promise<string | undefined> => parentPathForWarning(plugin, rem, context);
  const alreadyWarned = (rem: Rem, command: string): boolean => index.unfilled.has(`${rem._id} ${command}`);

  const defined = new Map<string, number>();
  for (const label of index.labels) defined.set(label.key, (defined.get(label.key) ?? 0) + 1);
  const referenced = new Set(index.refs.map((ref) => ref.key));

  const reported = new Set<string>();
  for (const ref of index.refs) {
    const id = `ref ${ref.rem._id} ${ref.key}`;
    if (defined.has(ref.key) || reported.has(id) || alreadyWarned(ref.rem, ref.command)) continue;
    reported.add(id);
    const quoted = quoteReference(ref.command, ref.key);
    log.warn({
      reason:
        'This reference points at a label that nothing in the paper defines, so the PDF will print “??” in its place.',
      subject: ref.subject ?? textAroundForWarning(ref.rem, ref.command === 'hyperref' ? quoted : ref.key),
      path: await pathOf(ref.rem),
      quotesLabel: 'the reference',
      quotes: [quoted],
    });
  }

  for (const empty of index.emptyRefs) {
    const id = `empty ${empty.rem._id} ${empty.command}`;
    if (reported.has(id) || alreadyWarned(empty.rem, empty.command)) continue;
    reported.add(id);
    log.warn({
      reason: 'This reference is empty, so the PDF will print “??” in its place.',
      subject: empty.subject ?? textAroundForWarning(empty.rem, `\\${empty.command}{}`),
      path: await pathOf(empty.rem),
      quotesLabel: 'the reference',
      quotes: [`\\${empty.command}{}`],
    });
  }

  for (const [key, count] of defined) {
    if (count < 2) continue;
    const second = index.labels.filter((label) => label.key === key)[1];
    log.warn({
      reason: `This label is defined ${count} times, so every reference to it lands on only one of them.`,
      subject: second.subject,
      path: await pathOf(second.rem),
      quotesLabel: 'the label',
      quotes: [`\\label{${key}}`],
    });
  }

  // A figure counts as referenced when ANY of its labels is: subfigure panels often go unreferenced.
  const floats = new Map<string, { rem: Rem; subject: string; keys: string[] }>();
  for (const label of index.labels) {
    if (!label.inFloat) continue;
    const id = label.float ?? label.rem._id;
    const entry = floats.get(id) ?? { rem: label.rem, subject: label.subject, keys: [] };
    entry.keys.push(label.key);
    floats.set(id, entry);
  }
  for (const float of floats.values()) {
    if (float.keys.some((key) => referenced.has(key))) continue;
    log.warn({
      reason:
        'Nothing in the paper refers to this figure or table, and most journals ask for every one to be cited in the text.',
      subject: float.subject,
      path: await pathOf(float.rem),
      quotesLabel: float.keys.length > 1 ? 'its labels' : 'its label',
      quotes: float.keys.map((key) => `\\label{${key}}`),
    });
  }

  const headings = index.headingLabelsAdded > 0 ? `, ${index.headingLabelsAdded} heading label(s) added` : '';
  log.info(
    `Cross-references: ${index.refs.length} reference(s) to ${referenced.size} label(s), ` +
      `${defined.size} label(s) defined, ${index.pinned} filled in from a pin${headings}`
  );
}

/** A title as a label: commands with arguments dropped (`\ce{H2O}` → `h2o`), accents folded, words joined by `-`. */
function labelSlug(title: string): string {
  const slug = title
    .replace(/\\[A-Za-z]+\*?(?=\s*[{[])/g, ' ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= HEADING_LABEL_SLUG_MAX) return slug;
  const cut = slug.slice(0, HEADING_LABEL_SLUG_MAX);
  const lastBreak = cut.lastIndexOf('-');
  return lastBreak > 0 ? cut.slice(0, lastBreak) : cut;
}

/**
 * The paper `rem` sits in — strictly between its Preamble and End — with its layout, and the rems
 * between `rem` and that paper (its parent first, the body rem last).
 */
async function enclosingPaper(
  plugin: RNPlugin,
  rem: Rem
): Promise<{ paperRem: Rem; layout: PaperLayout; ancestors: Rem[] } | undefined> {
  let child = rem;
  const ancestors: Rem[] = [];
  for (let hops = 0; hops < 64 && child.parent; hops += 1) {
    const parent = await plugin.rem.findOne(child.parent);
    if (!parent) return undefined;
    const layout = await findPaperLayout(plugin, parent);
    if (layout?.bodyRems.some((body) => body._id === child._id)) return { paperRem: parent, layout, ancestors };
    ancestors.push(parent);
    child = parent;
  }
  return undefined;
}

/** What `headingLabelFor` needs of one paper, read once per export. */
type PaperHeadingScan = {
  /** Every body rem in outline order, with its title slug and whether its own text types a label. */
  rems: Array<{ rem: Rem; slug: string; ownLabel: boolean }>;
  /** Every `\label` typed anywhere in the paper — body, Preamble and End (End too: 2026-11-25, r2-02). */
  typed: Set<string>;
  /** The deepest level LaTeX numbers: the Preamble's `secnumdepth`, else the document class's default. */
  secnumDepth: number;
  /** Labels given out so far, by heading id; every label taken; the title stems already numbered. */
  labels: Map<string, string>;
  taken: Set<string>;
  numbered: Set<string>;
};

/** `results-2-3` → `results`: headings whose labels could collide share a stem. */
const slugStem = (slug: string): string => slug.replace(/(?:-\d+)+$/, '') || slug;

/**
 * Read a paper for its heading labels: its body in outline order (one `getChildrenRem` per rem —
 * no `getFontSize`, which `headingLabelFor` asks only of the few headings that could collide:
 * 2026-11-25, r2-13), every typed `\label`, and its `secnumdepth`. Cached per paper per export.
 */
function paperHeadingScan(
  plugin: RNPlugin,
  paper: { paperRem: Rem; layout: PaperLayout },
  context: Rem2TexConversionContext
): Promise<PaperHeadingScan> {
  const index = context.crossRefs as Rem2TexCrossRefs;
  const cached = index.paperHeadingLabels.get(paper.paperRem._id);
  if (cached) return cached;
  const computed = (async () => {
    const scan: PaperHeadingScan = {
      rems: [],
      typed: new Set(),
      secnumDepth: 3,
      labels: new Map(),
      taken: new Set(),
      numbered: new Set(),
    };
    const ownLabels = (rem: Rem) =>
      labelKeysIn(withoutLatexComments(`${ownLatexText(rem.text)}\n${ownLatexText(rem.backText)}`));
    const visit = async (rem: Rem, body: boolean): Promise<void> => {
      if (isRem2TexOutputRem(rem) || context.ignoredRemIds?.has(rem._id)) return;
      const own = ownLabels(rem);
      for (const key of own) scan.typed.add(key);
      if (body) scan.rems.push({ rem, slug: labelSlug(ownLatexText(rem.text)) || rem._id, ownLabel: own.length > 0 });
      for (const child of await rem.getChildrenRem()) await visit(child, body);
    };
    for (const rem of paper.layout.bodyRems) await visit(rem, true);
    for (const child of await paper.layout.endRem.getChildrenRem()) await visit(child, false);
    // The Preamble's own text decides what LaTeX numbers; its labels are taken too.
    let preamble = '';
    const readPreamble = async (rem: Rem): Promise<void> => {
      preamble += `${ownLatexText(rem.text)}\n${ownLatexText(rem.backText)}\n`;
      for (const key of ownLabels(rem)) scan.typed.add(key);
      for (const child of await rem.getChildrenRem()) await readPreamble(child);
    };
    for (const child of await paper.layout.preambleRem.getChildrenRem()) await readPreamble(child);
    const code = withoutLatexComments(preamble);
    const depths = [...code.matchAll(/\\setcounter\s*\{\s*secnumdepth\s*\}\s*\{\s*(-?\d+)\s*\}/g)];
    const documentClass = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*([^}\s]*)\s*\}/.exec(code)?.[1] ?? '';
    scan.secnumDepth = depths.length
      ? Number(depths[depths.length - 1][1])
      : /^(?:report|book|memoir|scrbook|scrreprt|amsbook)$/.test(documentClass)
      ? 2
      : 3;
    for (const key of scan.typed) scan.taken.add(key);
    return scan;
  })();
  index.paperHeadingLabels.set(paper.paperRem._id, computed);
  return computed;
}

/**
 * The label a heading gets when a pin in a reference points at it and it has none of its own: `sec:`
 * + its title slug, numbered `-2`, `-3` … in outline order among the paper's headings with the same
 * title stem, every `\label` typed in the paper skipped. It depends on the paper alone, so the
 * paper, Paragraph and Selection exports agree (2026-11-25, findings 08 and 09). A heading LaTeX
 * does not number — a typed `\section*{…}`, or one deeper than the paper's `secnumdepth` — gets
 * none: `\ref` to its label would print the number of whatever came before (r2-12). Outside a
 * paper: `sec:` + the slug, unique within this export. Recorded, so `applyHeadingLabels` writes it
 * after the heading's sectioning command.
 */
async function headingLabelFor(
  plugin: RNPlugin,
  heading: Rem,
  context: Rem2TexConversionContext
): Promise<string | undefined> {
  const index = context.crossRefs;
  if (!index) return undefined;
  const existing = index.headingLabels.get(heading._id);
  if (existing) return existing;
  const title = ownLatexText(heading.text).trim();
  const unnumbered = (): undefined => {
    index.unnumberedHeadings.add(heading._id);
    return undefined;
  };
  if (/^\\(?:section|subsection|subsubsection|paragraph|subparagraph)\s*\*/.test(title)) return unnumbered();

  let label: string | undefined;
  const paper = await enclosingPaper(plugin, heading);
  const scan = paper ? await paperHeadingScan(plugin, paper, context) : undefined;
  const entry = scan?.rems.find((candidate) => candidate.rem._id === heading._id);
  if (paper && scan && entry) {
    let level = typedSectioningCommand(title)?.level;
    if (level === undefined) {
      level = 1;
      for (const ancestor of paper.ancestors) if ((await ancestor.getFontSize()) !== undefined) level += 1;
      level = Math.min(level, HEADING_COMMANDS.length);
    }
    if (level > scan.secnumDepth) return unnumbered();
    const stem = slugStem(entry.slug);
    if (!scan.numbered.has(stem)) {
      scan.numbered.add(stem);
      for (const candidate of scan.rems) {
        if (candidate.ownLabel || slugStem(candidate.slug) !== stem) continue;
        if ((await candidate.rem.getFontSize()) === undefined) continue;
        let next = `sec:${candidate.slug}`;
        for (let n = 2; scan.taken.has(next); n += 1) next = `sec:${candidate.slug}-${n}`;
        scan.taken.add(next);
        scan.labels.set(candidate.rem._id, next);
      }
    }
    label = scan.labels.get(heading._id);
  }
  if (!label) {
    const slug = labelSlug(title) || heading._id;
    const taken = new Set(index.headingLabels.values());
    label = `sec:${slug}`;
    for (let n = 2; taken.has(label); n += 1) label = `sec:${slug}-${n}`;
  }
  index.headingLabels.set(heading._id, label);
  return label;
}

/**
 * Write each generated heading label straight after its heading's sectioning command. Runs once the
 * whole export is serialized — a pin may come after the heading it points at — and before the lines
 * are joined. A heading outside the export gets none; in a paper, the check reports the reference.
 */
function applyHeadingLabels(context: Rem2TexConversionContext): void {
  const index = context.crossRefs;
  if (!index) return;
  for (const [remId, label] of index.headingLabels) {
    const line = index.headingLines.get(remId);
    if (!line) continue;
    index.headingLines.delete(remId); // once only, however often this runs
    line.output[line.index] += `\\label{${label}}`;
    index.headingLabelsAdded += 1;
    if (index.check) {
      index.labels.push({ key: label, rem: line.rem, subject: headingSubject(line.rem), inFloat: false });
    }
  }
}

/**
 * The label a reference to `target` names: the LAST `\label` in the target's own code, else in an
 * image rem's figure/table blocks, else in its own text and maths (a figure labels its panels first
 * and itself last) — else, for a heading, the label generated for it.
 */
async function labelOfRem(
  plugin: RNPlugin,
  target: Rem,
  context: Rem2TexConversionContext
): Promise<string | undefined> {
  const lastLabelIn = (latex: string): string | undefined => labelKeysIn(withoutLatexComments(latex)).pop();
  let label = lastLabelIn(
    [
      await richTextToString(plugin, target.text, { codeOnly: true }),
      await richTextToString(plugin, target.backText, { codeOnly: true }),
    ].join('\n')
  );
  if (!label && (hasImageTokenInRichText(target.text) || hasImageTokenInRichText(target.backText))) {
    // No log, so nothing is warned about twice; no cross-reference state, so a caption's own pins
    // are not resolved in turn — two figures pointing at each other would never finish.
    const { blocks } = await getMediaCodeBlocksFromImmediateChildren(plugin, target, {
      ...context,
      log: undefined,
      crossRefs: undefined,
    });
    label = lastLabelIn(blocks.join('\n'));
  }
  if (!label) label = lastLabelIn(`${ownLatexText(target.text)}\n${ownLatexText(target.backText)}`);
  if (!label && (await target.getFontSize()) !== undefined) label = await headingLabelFor(plugin, target, context);
  return label;
}

function isRemReference(element: unknown): element is Record<string, unknown> {
  return (
    typeof element === 'object' &&
    element !== null &&
    (element as Record<string, unknown>).i === 'q' &&
    typeof (element as Record<string, unknown>)._id === 'string'
  );
}

/** The text of the argument holding `offset` — in a cleveref list, of just the item holding it. */
function referenceItemAround(proj: string, group: ReferenceGroup, offset: number): string {
  let start = group.open + 1;
  let end = group.close;
  if (LIST_REFERENCE_COMMANDS.has(group.command)) {
    const comma = proj.lastIndexOf(',', offset);
    if (comma >= start) start = comma + 1;
    const next = proj.indexOf(',', offset);
    if (next !== -1 && next < end) end = next;
  }
  return proj.slice(start, end);
}

/**
 * `rem.text` with every reference that sits ALONE inside a reference command's argument — or alone
 * in one item of a cleveref list — replaced by its target's label; undefined when nothing changes.
 * One that cannot be filled in is left out, as a pin is anywhere else, and the Log says why: an
 * inline reference would otherwise put its target's whole text inside the braces, and a Zotero pin
 * a `\cite{…}` (`\ref{\cite{key}}`). A deleted target is left out too, with a warning of its own.
 */
async function substituteLabelPins(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<unknown[] | undefined> {
  const text = rem.text as unknown;
  if (!Array.isArray(text) || !text.some(isRemReference)) return undefined;
  const { proj, at } = projectRichText(text);
  const { groups, balanced } = findReferenceGroups(proj);
  // An unbalanced brace means the author is mid-edit: export the rem exactly as before.
  if (!balanced || groups.length === 0) return undefined;

  let result: unknown[] | undefined;
  const warned = new Set<string>();
  for (let index = 0; index < text.length; index += 1) {
    const element = text[index];
    if (!isRemReference(element)) continue;
    const offset = at[index];
    // The innermost argument holding it: in `\eqref{\ref{⟨pin⟩}}`, the `\ref`'s.
    let group: ReferenceGroup | undefined;
    for (const candidate of groups) {
      if (offset > candidate.open && offset < candidate.close && (!group || candidate.open > group.open)) {
        group = candidate;
      }
    }
    if (!group) continue;
    const target = await plugin.rem.findOne(element._id as string);
    if (!target) {
      // A deleted target has no label to read, so it is left out like any pin that cannot be filled
      // in. Left to the flattener, a deleted Zotero item came back as `\cite{key}` INSIDE the braces
      // (`\ref{\cite{key}}` stops LaTeX), and an inline reference put its remembered text there
      // (2026-11-25).
      result = result ?? [...text];
      result[index] = '';
      context.crossRefs?.unfilled.add(`${rem._id} ${group.command}`);
      const warningKey = `${group.open} deleted`;
      if (!context.log || warned.has(warningKey)) continue;
      warned.add(warningKey);
      const { remembered, citekey } = deletedReferenceTarget(element);
      context.log.warn({
        reason: citekey
          ? `A pin inside \\${group.command}{…} points at a Zotero item that no longer exists. A work is ` +
            'cited with \\cite{…}, not referenced, so the pin was left out.'
          : `A pin inside \\${group.command}{…} points at a rem that no longer exists, so the reference ` +
            'was left empty and the PDF will print “??”.',
        subject: `Rem "${pinContextForWarning(text, index)}"`,
        path: await parentPathForWarning(plugin, rem, context),
        quotesLabel: 'the deleted rem was',
        quotes: [`"${(remembered || '(no remembered text)').slice(0, WARNING_QUOTE_MAX)}"`],
      });
      continue;
    }
    if (await isBookkeepingRem(target)) continue;

    const zoteroItem = await findZoteroItemDoc(plugin, target);
    const item = referenceItemAround(proj, group, offset);
    const alone = item.split(PIN_SENTINEL).length === 2 && item.replace(PIN_SENTINEL, '').trim() === '';
    const label = alone && !zoteroItem ? await labelOfRem(plugin, target, context) : undefined;
    result = result ?? [...text];
    result[index] = label ?? '';
    if (label) {
      if (context.crossRefs) context.crossRefs.pinned += 1;
      continue;
    }
    context.crossRefs?.unfilled.add(`${rem._id} ${group.command}`);
    const problem = zoteroItem ? 'zotero' : alone ? 'label' : 'crowded';
    const warningKey = `${group.open} ${problem}`;
    if (!context.log || warned.has(warningKey)) continue;
    warned.add(warningKey);
    const subject = `Rem "${pinContextForWarning(text, index)}"`;
    const path = await parentPathForWarning(plugin, rem, context);
    if (zoteroItem) {
      context.log.warn({
        reason:
          `A pin inside \\${group.command}{…} points at a Zotero item. A work is cited with \\cite{…}, not ` +
          'referenced, so the pin was left out.',
        subject,
        path,
        quotesLabel: 'it points at',
        quotes: [`"${displayTitleForWarning(zoteroItem, WARNING_SUBJECT_MAX)}"`],
      });
    } else if (alone && context.crossRefs?.unnumberedHeadings.has(target._id)) {
      context.log.warn({
        reason:
          `A pin inside \\${group.command}{…} points at a heading LaTeX does not number (a starred \\section*, or a ` +
          'level deeper than secnumdepth), so \\ref would print the number of something else. The reference was left empty.',
        subject,
        path,
        quotesLabel: 'it points at',
        quotes: [headingSubject(target)],
      });
    } else if (alone) {
      const targetCode = (await isEditorCodeBlock(target))
        ? ownLatexText(target.text)
        : await richTextToString(plugin, target.text, { codeOnly: true });
      context.log.warn({
        reason: `A pin inside \\${group.command}{…} points at a rem with no \\label, so the reference was left empty and the PDF will print “??”.`,
        subject,
        path,
        quotesLabel: 'it points at',
        quotes: [crossRefSubject(target, targetCode)],
      });
    } else {
      context.log.warn({
        reason:
          `A pin inside \\${group.command}{…} shares its braces with other text, so Rem2Tex left it out rather ` +
          'than guess which label it stands for. A pin is filled in only when it has the braces — or one item ' +
          'of a \\cref list — to itself.',
        subject,
        path,
      });
    }
  }
  return result;
}

async function getRemBodyText(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<{ text: string; fromCodeBlock: boolean }> {
  const labelled = await substituteLabelPins(plugin, rem, context);
  const options: FlattenOptions = {
    hierarchyRemIds: context.hierarchyRemIds,
    log: context.log,
    citationItemDocs: context.citationItemDocs,
    selfRemId: rem._id,
  };
  if (await isEditorCodeBlock(rem)) {
    return { text: await editorCodeText(plugin, labelled ?? rem.text, options), fromCodeBlock: true };
  }

  const codeText = await richTextToString(plugin, rem.text, { codeOnly: true });
  const plainText = await richTextToString(plugin, labelled ?? rem.text, options);

  // Only treat content as raw code when the code-only extraction matches
  // the full text extraction (modulo known metadata label lines). This avoids
  // dropping inline LaTeX/citation fragments in normal prose rems.
  const normalizeForCodeComparison = (value: string): string =>
    value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isCodeMetadataArtifactLine(line))
      .join('\n');

  // `plainText` went through the citation passes and `codeText` did not (code stays verbatim), so
  // compare the code as the passes would have left it — but emit it exactly as typed.
  const normalizedCode = normalizeForCodeComparison(normalizeCitationText(codeText));
  const normalizedPlain = normalizeForCodeComparison(plainText);

  if (normalizedCode && normalizedCode === normalizedPlain) {
    return { text: codeText, fromCodeBlock: true };
  }
  return { text: plainText, fromCodeBlock: false };
}

/**
 * Attach "where it failed" context (the rem being converted, its outline location, hierarchy path
 * and text preview) to an error thrown while serialising that rem. A `Rem2TexConversionError` only
 * gets its missing fields filled, so the innermost rem wins; anything else (an SDK failure, a bug)
 * is wrapped as `REM_CONVERSION_FAILED` so the popup can still point at the rem.
 */
async function enrichConversionErrorWithSourceRem(
  plugin: RNPlugin,
  error: unknown,
  rem: Rem,
  context: Rem2TexConversionContext,
  location?: Rem2TexOutlineLocation
): Promise<Rem2TexConversionError> {
  const existing = isRem2TexConversionError(error) ? error : undefined;
  // An error that already names a rem is final: filling its *missing* fields from an enclosing rem
  // would mix identities (title of the parent next to the id of the child, for a child whose own
  // title is empty). Only the outline location may still be added.
  if (existing && existing.sourceRemId) {
    if (existing.location || !location) return existing;
    return new Rem2TexConversionError({
      code: existing.code,
      headline: existing.headline,
      whatHappened: existing.whatHappened,
      technicalDetail: existing.technicalDetail,
      location,
      sourceRemId: existing.sourceRemId,
      sourceRemTextPreview: existing.sourceRemTextPreview,
      sourceRemTitle: existing.sourceRemTitle,
      sourceRemHierarchy: existing.sourceRemHierarchy,
      hints: existing.hints,
    });
  }

  // Never let the diagnostics themselves throw: the original failure is what matters.
  let fallbackTitle: string | undefined = flattenRawTitleText(rem.text).trim() || undefined;
  if (!fallbackTitle) {
    try {
      fallbackTitle = (await getRemTitle(plugin, rem, context)).trim() || undefined;
    } catch {
      fallbackTitle = undefined;
    }
  }
  const fallbackExcerpt = truncateDiagnosticPreview(
    sanitizeDiagnosticExcerpt(buildDiagnosticRemTextPreview(rem.text))
  );
  let fallbackHierarchy: string[] | undefined;
  try {
    fallbackHierarchy = await getRelativeSourceRemHierarchy(plugin, rem, context);
  } catch {
    fallbackHierarchy = undefined;
  }

  if (existing) {
    return new Rem2TexConversionError({
      code: existing.code,
      headline: existing.headline,
      whatHappened: existing.whatHappened,
      technicalDetail: existing.technicalDetail,
      location: existing.location ?? location,
      sourceRemId: existing.sourceRemId ?? rem._id,
      sourceRemTextPreview: existing.sourceRemTextPreview ?? fallbackExcerpt,
      sourceRemTitle: existing.sourceRemTitle ?? fallbackTitle,
      sourceRemHierarchy: existing.sourceRemHierarchy ?? fallbackHierarchy,
      hints: existing.hints,
    });
  }

  const stack =
    error instanceof Error && typeof error.stack === 'string'
      ? error.stack.split('\n').slice(0, 6).join('\n')
      : undefined;
  return new Rem2TexConversionError({
    code: 'REM_CONVERSION_FAILED',
    headline: 'Rem2Tex hit an unexpected error while converting a rem',
    whatHappened: normalizeUnknownError(error),
    technicalDetail: stack,
    location,
    sourceRemId: rem._id,
    sourceRemTextPreview: fallbackExcerpt,
    sourceRemTitle: fallbackTitle,
    sourceRemHierarchy: fallbackHierarchy,
    hints: [
      'The "Source rem" above is the rem Rem2Tex was converting when this happened. Check it for unusual content (a broken reference, an odd embed) and retry.',
      'If it keeps failing there, copy the full report and share it when asking for help.',
    ],
  });
}

async function getRelativeSourceRemHierarchy(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string[] | undefined> {
  const chain: Rem[] = [];
  let current: Rem | undefined = rem;
  while (current) {
    chain.unshift(current);
    if (context.rootRemId && current._id === context.rootRemId) break;
    if (!current.parent) break;
    current = await plugin.rem.findOne(current.parent);
  }

  let working = chain;
  if (
    context.rootRemId &&
    working.length > 0 &&
    working[0]._id === context.rootRemId
  ) {
    working = working.slice(1);
  }

  const parts: string[] = [];
  for (const item of working) {
    const label = flattenRawTitleText(item.text).trim() || (await getRemTitle(plugin, item, context)).trim();
    if (label.length > 0) {
      parts.push(label.length > 120 ? `${label.slice(0, 119)}…` : label);
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function hasImageTokenInRichText(element: unknown): boolean {
  if (element === null || element === undefined) return false;

  if (Array.isArray(element)) {
    for (const child of element) {
      if (hasImageTokenInRichText(child)) return true;
    }
    return false;
  }

  if (typeof element === 'string') {
    return false;
  }

  if (typeof element !== 'object') return false;
  const entry = element as Record<string, unknown>;

  if (entry.i === 'i') {
    return true;
  }

  if (entry.textOfDeletedRem !== undefined) {
    return hasImageTokenInRichText(entry.textOfDeletedRem);
  }

  return false;
}

function inferMediaTypeFromLatex(codeText: string): 'figure' | 'table' | undefined {
  if (/\\begin\s*\{\s*figure\s*\}/.test(codeText)) return 'figure';
  if (/\\begin\s*\{\s*table\s*\}/.test(codeText)) return 'table';
  return undefined;
}

async function getMediaCodeBlocksFromImmediateChildren(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<{ blocks: string[]; nonMediaChildren: Rem[] }> {
  const hierarchyRemIds = context.hierarchyRemIds;
  const children = await rem.getChildrenRem();
  const blocks: string[] = [];
  const nonMediaChildren: Rem[] = [];

  for (const child of children) {
    if (await isBookkeepingRem(child)) continue;
    // The ignore tag hides a media child like any other rem (and is listed in the Log).
    if (await isIgnoredRem(plugin, child, context)) continue;
    let found = false;
    const fromText = await richTextToString(plugin, child.text, { codeOnly: true });
    const sanitizedFromText = fromText ? stripTrailingCodeMetadataArtifacts(fromText) : '';
    if (sanitizedFromText && inferMediaTypeFromLatex(sanitizedFromText)) {
      blocks.push(sanitizedFromText);
      found = true;
    }

    const fromBackText = await richTextToString(plugin, child.backText, { codeOnly: true });
    const sanitizedFromBackText = fromBackText ? stripTrailingCodeMetadataArtifacts(fromBackText) : '';
    if (sanitizedFromBackText && inferMediaTypeFromLatex(sanitizedFromBackText)) {
      blocks.push(sanitizedFromBackText);
      found = true;
    }

    // A block made in the editor has no code element. A figure/table environment pasted as plain text
    // (no code block at all) still counts as media too.
    if (!found) {
      const read = (await isEditorCodeBlock(child)) ? editorCodeText : richTextToString;
      const plain = await read(plugin, child.text, { hierarchyRemIds });
      if (plain && inferMediaTypeFromLatex(plain)) {
        // A pin inside a reference in such a figure is filled in exactly as in prose.
        const labelled = context.crossRefs ? await substituteLabelPins(plugin, child, context) : undefined;
        blocks.push(labelled ? await read(plugin, labelled, { hierarchyRemIds }) : plain);
        found = true;
      }
    }
    if (!found) nonMediaChildren.push(child);
  }

  return { blocks, nonMediaChildren };
}

/** Hierarchy path for a log line; never throws (diagnostics must not mask the export). */
async function safeHierarchyPath(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<string | undefined> {
  try {
    return (await getRelativeSourceRemHierarchy(plugin, rem, context))?.join(' > ');
  } catch {
    return undefined;
  }
}

/**
 * A rem's title as it should appear inside a warning: artefacts stripped, whitespace folded, elided.
 *
 * `flattenRawTitleText` ignores references, so a rem that cites only by pin or by written citekey
 * leaves behind an argument-less citation — `\cite{}` for one work, `\cite{, }` for two. Both are
 * noise in a warning, so the empty-citation strip runs here too.
 */
function displayTitleForWarning(rem: Rem, max = WARNING_QUOTE_MAX): string {
  let title = flattenRawTitleText(rem.text);
  title = sanitizeDiagnosticExcerpt(title);
  title = stripTodoCommentArtifactCitations(title);
  title = stripEmptyCitationCommands(title);
  title = title.replace(/\s+/g, ' ').trim();
  if (!title) return '(untitled)';
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

/** Quoted titles as SEPARATE entries, for a warning's `quotes` list. */
function quotedTitles(rems: Rem[], max = 5): string[] {
  const titles = rems.slice(0, max).map((r) => `"${displayTitleForWarning(r)}"`);
  if (rems.length > max) titles.push(`… and ${rems.length - max} more`);
  return titles;
}

/**
 * Where a rem LIVES, for a warning: each segment elided so one long prose title cannot swamp the
 * line, and the rem's own segment dropped — `getRelativeSourceRemHierarchy` ends with the rem
 * itself, which the warning already names on its own line.
 */
function shortenPathForWarning(path: string | undefined, ownTitle?: string): string | undefined {
  if (!path) return undefined;
  let segments = path.split(' > ');
  if (ownTitle !== undefined && segments.length > 0) {
    const last = segments[segments.length - 1].replace(/\s+/g, ' ').trim();
    const own = ownTitle.replace(/\s+/g, ' ').trim();
    // Compare on the elided forms too: the path segment and the title are truncated differently.
    if (last === own || (own.length > 0 && (last.startsWith(own.slice(0, 40)) || own.startsWith(last.slice(0, 40))))) {
      segments = segments.slice(0, -1);
    }
  }
  if (segments.length === 0) return undefined;
  return segments
    .map((segment) => {
      const folded = segment.replace(/\s+/g, ' ').trim();
      return folded.length > WARNING_PATH_SEGMENT_MAX
        ? `${folded.slice(0, WARNING_PATH_SEGMENT_MAX - 1)}…`
        : folded;
    })
    .join(' > ');
}

/**
 * Turn whatever the flattener recorded while reading THIS rem into warnings, now that the rem — and
 * so a path — is known. A reference into thin air is never silent: it either became a recovered
 * citation (say which) or lost content (say what).
 */
async function reportDanglingReferences(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<void> {
  const log = context.log;
  if (!log) return;
  const dangling = log.takeDanglingReferences();
  if (dangling.length === 0) return;
  // The subject names the rem, so the path stops at its parent (2026-11-25: it repeated the rem).
  const path = await parentPathForWarning(plugin, rem, context);
  const subject = `Rem "${displayTitleForWarning(rem, WARNING_SUBJECT_MAX)}"`;
  for (const entry of dangling) {
    log.warn(
      entry.recoveredCitation
        ? {
            reason:
              `A reference here points at a rem that no longer exists. Its citekey was recovered from ` +
              `the name RemNote remembers, and exported as ${entry.recoveredCitation} — but the item is ` +
              `gone from Zotero/Items, so add it back before relying on the bibliography.`,
            subject,
            path,
            quotesLabel: 'the deleted rem was',
            quotes: [`"${entry.remembered.slice(0, WARNING_QUOTE_MAX)}"`],
          }
        : {
            reason:
              `A reference here points at a rem that no longer exists, and it is not an item under ` +
              `Zotero/Items, so no citation could be recovered from it.`,
            subject,
            path,
            quotesLabel: 'the deleted rem was',
            quotes: [`"${entry.remembered.slice(0, WARNING_QUOTE_MAX)}"`],
          }
    );
  }
}

/** Count a todo skipped by the todo mode and warn when non-todo content vanishes with it. */
async function noteSkippedTodo(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<void> {
  const log = context.log;
  if (!log) return;
  log.counts.todosSkipped += 1;
  const lost: Rem[] = [];
  for (const descendant of await rem.getDescendants()) {
    if (await descendant.isTodo()) continue;
    if (await isBookkeepingRem(descendant)) continue;
    if (!flattenRawTitleText(descendant.text).trim()) continue;
    lost.push(descendant);
  }
  if (lost.length === 0) return;
  const title = displayTitleForWarning(rem, WARNING_SUBJECT_MAX);
  let path: string | undefined;
  try {
    path = (await getRelativeSourceRemHierarchy(plugin, rem, context))?.join(' > ');
  } catch {
    path = undefined;
  }
  log.warn({
    reason: `Skipped by the todo mode, which also removed ${lost.length} non-todo descendant rem(s) from the paper.`,
    subject: `Todo "${title}"`,
    path: shortenPathForWarning(path, title),
    quotesLabel: 'now missing from the paper',
    quotes: quotedTitles(lost),
  });
}

function buildVisibleWarningBlock(message: string): string {
  // One pass, not a chain of replaces: chaining escaped the braces of the `\textbackslash{}` it had
  // just inserted, so `\begin{figure}` rendered as `\textbackslash\{\}begin\{figure\}` in the box.
  const escapedMessage = escapePlainTextSegment(message);

  return [
    '\\begin{center}',
    '\\fbox{\\begin{minipage}{0.95\\linewidth}',
    '\\textbf{REM2TEX WARNING}',
    '',
    escapedMessage,
    '\\end{minipage}}',
    '\\end{center}',
  ].join('\n');
}

function toOutlineLocation(
  sectionTitle?: string,
  subsectionTitle?: string
): Rem2TexOutlineLocation | undefined {
  if (subsectionTitle) return { section: sectionTitle ?? 'Unknown', subsection: subsectionTitle };
  if (sectionTitle) return { section: sectionTitle };
  return undefined;
}

async function serializeNode(
  plugin: RNPlugin,
  rem: Rem,
  currentHeadingLevel: number,
  output: string[],
  context: Rem2TexConversionContext,
  currentSectionTitle?: string,
  currentSubsectionTitle?: string
): Promise<void> {
  if (context.skipRemSubtreeIds?.has(rem._id)) {
    return;
  }
  if (isRem2TexOutputRem(rem)) {
    if (context.log) context.log.counts.outputRemsSkipped += 1;
    return;
  }
  if (await isIgnoredRem(plugin, rem, context)) {
    return;
  }

  const headingStyle = await rem.getFontSize();
  const isHeading = headingStyle !== undefined;
  const isTodo = await rem.isTodo();
  // If a rem is both heading and todo, treat it as heading-only.
  if (isTodo && !isHeading) {
    if (await shouldExportTodoAsComment(rem, context)) {
      if (context.log) context.log.counts.todoComments += 1;
      output.push(await todoComment(plugin, rem, context));
      // Reported against THIS rem, before its children are read (2026-11-25, r2-11: these went to
      // the next prose rem, or were lost when none followed).
      await reportDanglingReferences(plugin, rem, context);
      await emitTodoChildrenAsCommentTree(plugin, rem, output, context, 1);
    } else {
      await noteSkippedTodo(plugin, rem, context);
    }
    return;
  }

  const hasImageToken = hasImageTokenInRichText(rem.text) || hasImageTokenInRichText(rem.backText);
  if (hasImageToken) {
    const { blocks: mediaBlocks, nonMediaChildren } = await getMediaCodeBlocksFromImmediateChildren(
      plugin,
      rem,
      context
    );
    // The image rem's own prose (a caption typed beside the image) is never exported either — warn
    // about it exactly like its non-media children, so nothing disappears without a trace.
    const ownCaption = (await richTextToString(plugin, rem.text, {
      hierarchyRemIds: context.hierarchyRemIds,
      log: context.log,
      selfRemId: rem._id,
    }))
      .replace(/\s+/g, ' ')
      .trim();
    await reportDanglingReferences(plugin, rem, context);
    if (context.log && (nonMediaChildren.length > 0 || ownCaption)) {
      const imageTitle = displayTitleForWarning(rem, WARNING_SUBJECT_MAX);
      const titled = imageTitle !== '(untitled)';
      const subject = titled ? `Image rem "${imageTitle}"` : 'Image rem';
      const where = shortenPathForWarning(
        await safeHierarchyPath(plugin, rem, context),
        titled ? imageTitle : undefined
      );
      if (ownCaption) {
        const caption =
          ownCaption.length > WARNING_QUOTE_MAX ? `${ownCaption.slice(0, WARNING_QUOTE_MAX - 1)}…` : ownCaption;
        context.log.warn({
          reason: 'Only the figure/table code blocks under an image rem are exported, so this rem’s own text was left out.',
          subject,
          path: where,
          // No `quotes`: the caption IS the subject, and repeating it says nothing new.
          quotesLabel: titled ? undefined : 'its text',
          quotes: titled ? undefined : [`"${caption}"`],
        });
      }
      if (nonMediaChildren.length > 0) {
        context.log.warn({
          reason: `Only the figure/table code blocks under an image rem are exported, so ${nonMediaChildren.length} other child rem(s) of this one were left out.`,
          subject,
          path: where,
          quotesLabel: 'left out',
          quotes: quotedTitles(nonMediaChildren),
        });
      }
    }
    if (mediaBlocks.length === 0) {
      const remTitle = await getRemTitle(plugin, rem, context);
      const warningText = remTitle
        ? `Image rem "${remTitle}" must include at least one child code block containing \\begin{figure} or \\begin{table}.`
        : 'Image rem must include at least one child code block containing \\begin{figure} or \\begin{table}.';
      if (context.log) {
        const title = displayTitleForWarning(rem, WARNING_SUBJECT_MAX);
        const named = remTitle && title !== '(untitled)';
        context.log.warn({
          reason:
            'An image rem needs a child code block containing \\begin{figure} or \\begin{table}. ' +
            'This one has none, so a visible REM2TEX WARNING box went into the paper instead.',
          subject: named ? `Image rem "${title}"` : 'Image rem',
          path: shortenPathForWarning(
            await safeHierarchyPath(plugin, rem, context),
            named ? title : undefined
          ),
        });
      }
      output.push(buildVisibleWarningBlock(warningText));
      output.push('');
      return;
    }
    if (context.log) context.log.counts.mediaBlocks += mediaBlocks.length;
    // Each block is numbered, so two floats in two blocks under one image rem count apart (r2-05).
    mediaBlocks.forEach((mediaBlock, block) => {
      output.push(mediaBlock);
      noteCrossReferences(rem, mediaBlock, context, undefined, block);
      output.push('');
    });
    return;
  }

  // A `%` rem is a LaTeX comment: emitted verbatim in outline order with its subtree as a comment
  // tree, exactly like a todo — in every todo mode, because the author wrote the `%` themselves.
  if (!isHeading && (await isCommentRem(rem))) {
    if (context.log) context.log.counts.commentRems += 1;
    output.push(await commentRemLines(plugin, rem, context));
    await reportDanglingReferences(plugin, rem, context);
    await emitTodoChildrenAsCommentTree(plugin, rem, output, context, 1);
    return;
  }

  const outlineLocation = toOutlineLocation(currentSectionTitle, currentSubsectionTitle);
  let titleResult: { text: string; fromCodeBlock: boolean };
  try {
    titleResult = await getRemBodyText(plugin, rem, context);
  } catch (error) {
    throw await enrichConversionErrorWithSourceRem(plugin, error, rem, context, outlineLocation);
  }
  let { text: title, fromCodeBlock } = titleResult;
  await reportDanglingReferences(plugin, rem, context);
  if (isHeading && isTodo) {
    // A todo heading carries RemNote's Status reference. `isBookkeepingRem` already drops it, but
    // strip any leftover `\cite{Status}` too — keeping the RESOLVED title so math and Zotero
    // citations inside a heading+todo survive (the raw text would discard them).
    const cleanedTitle = stripTodoCommentArtifactCitations(title);
    if (cleanedTitle !== title) {
      title = cleanedTitle;
      fromCodeBlock = false;
    }
    if (!title.trim()) {
      const rawTodoHeadingTitle = flattenRawTitleText(rem.text).trim();
      if (rawTodoHeadingTitle.length > 0) {
        title = rawTodoHeadingTitle;
        fromCodeBlock = false;
      }
    }
  }
  if (isHeading) {
    const headingLevel = Math.min(currentHeadingLevel + 1, HEADING_COMMANDS.length);
    const command = HEADING_COMMANDS[headingLevel - 1];
    if (title) {
      // Counted only when a sectioning command is actually emitted, so the Log matches the paper.
      if (context.log) context.log.counts.headings += 1;
      const typed = typedSectioningCommand(title);
      // Where the sectioning line lands, so a label generated for this heading can follow it later.
      const lineIndex = output.length;
      if (typed) {
        // The author already wrote the command. Emit it as they typed it rather than wrapping it
        // again, and say so when their level disagrees with the one the outline implies — Rem2Tex
        // derives depth from NESTING, so a mismatch means the rem sits at a different depth than
        // the author thinks.
        output.push(title.trim());
        if (typed.command !== command && context.log) {
          context.log.warn({
            reason:
              `This heading already contains \\${typed.command}{…}, so it was emitted as typed rather ` +
              `than wrapped again — but its depth in the outline implies \\${command}. Move the rem, or ` +
              `change the command, so the two agree.`,
            subject: `Heading rem`,
            // The quote names the heading, so the path stops at its parent (2026-11-25).
            path: await parentPathForWarning(plugin, rem, context),
            quotesLabel: 'as typed',
            quotes: [`"${title.trim().slice(0, WARNING_QUOTE_MAX)}"`],
          });
        }
      } else {
        output.push(`\\${command}{${escapeLatex(title)}}`);
      }
      context.crossRefs?.headingLines.set(rem._id, { output, index: lineIndex, rem });
      noteCrossReferences(rem, output[lineIndex], context, headingSubject(rem));
      output.push('');
    } else if (context.log) {
      context.log.warn({
        reason: `This heading rem has no title, so no \\${command} was emitted — but its children were exported.`,
        subject: 'Heading rem',
        path: await parentPathForWarning(plugin, rem, context),
      });
    }

    const children = await rem.getChildrenRem();
    const nextSectionTitle = headingLevel === 1 ? title : currentSectionTitle;
    const nextSubsectionTitle =
      headingLevel === 1 ? undefined : headingLevel === 2 ? title : currentSubsectionTitle;
    for (const child of children) {
      if (isTodo && (await isTodoHeadingMetadataChild(plugin, child))) {
        continue;
      }
      try {
        await serializeNode(
          plugin,
          child,
          headingLevel,
          output,
          context,
          nextSectionTitle,
          nextSubsectionTitle
        );
      } catch (error) {
        throw await enrichConversionErrorWithSourceRem(
          plugin,
          error,
          child,
          context,
          toOutlineLocation(nextSectionTitle, nextSubsectionTitle)
        );
      }
    }
    return;
  }

  if (title) {
    if (context.log) {
      if (fromCodeBlock) context.log.counts.codeBlocks += 1;
      else context.log.counts.paragraphs += 1;
    }
    const emitted = fromCodeBlock ? title : escapeLatex(title);
    output.push(emitted);
    noteCrossReferences(rem, emitted, context);
  }

  // Children in outline order (since 2026-09-03; todo children used to be hoisted above their
  // prose siblings). Todo and `%` comment lines sit tight under whatever precedes them; any other
  // child starts a new paragraph, i.e. gets a blank line before it.
  const children = await rem.getChildrenRem();
  let emittedAny = Boolean(title);
  for (const child of children) {
    // Everything about a child runs inside its own try, so any failure — reading its font size or
    // todo status, building its comment tree — is reported against THAT child, not this parent.
    try {
      if (await isIgnoredRem(plugin, child, context)) continue;
      const childIsHeading = (await child.getFontSize()) !== undefined;
      if ((await child.isTodo()) && !childIsHeading) {
        if (await shouldExportTodoAsComment(child, context)) {
          if (context.log) context.log.counts.todoComments += 1;
          output.push(await todoComment(plugin, child, context));
          await emitTodoChildrenAsCommentTree(plugin, child, output, context, 1);
          emittedAny = true;
        } else {
          await noteSkippedTodo(plugin, child, context);
        }
        continue;
      }
      const childIsComment = !childIsHeading && (await isCommentRem(child));
      if (!childIsComment && output.length > 0 && output[output.length - 1] !== '') {
        output.push('');
      }
      await serializeNode(
        plugin,
        child,
        currentHeadingLevel,
        output,
        context,
        currentSectionTitle,
        currentSubsectionTitle
      );
      emittedAny = true;
    } catch (error) {
      throw await enrichConversionErrorWithSourceRem(plugin, error, child, context, outlineLocation);
    }
  }

  // Close the paragraph so the next sibling starts on its own.
  if (emittedAny && output.length > 0 && output[output.length - 1] !== '') {
    output.push('');
  }
}

/* ------------------------------------------------------------------------------------------------
 * Numbered selection export — `[1]`-style citations plus a biblatex-shaped bibliography.
 *
 * Citations stay `\cite{key}` for the whole of serialization. That is deliberate: it is what keeps
 * the Bug 1 unwrap (`\cite{` + pin + `}` typed by the author), the adjacent-citation merge and the
 * Log's key list working, all of which key off the `\cite{}` spelling. Numbers are assigned
 * afterwards, once, over the ASSEMBLED document (`renumberCitations`), so the same key gets the
 * same number however it was written — pin, inline reference or typed by hand.
 *
 * The bibliography is then rendered from the `zotero-item` powerup slots Remzot writes onto the
 * item doc (the flattener records which doc each key came from). Powerup codes are global, so
 * reading another plugin's powerup needs no registration here — only the slot CODES, since the SDK
 * forwards a plugin powerup's slot argument verbatim (`year` is the slot behind the "Date" label).
 * ---------------------------------------------------------------------------------------------- */

/** Every key inside every citation command in `text` (`\cite{a, b}` → `['a', 'b']`). */
function citationKeysIn(text: string): string[] {
  const keys: string[] = [];
  const pattern = /\\[A-Za-z]+\*?(?:\[[^\]]*\])*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[0].slice(1).match(/^[A-Za-z]+/)?.[0] ?? '';
    if (!CITATION_WRAPPER_COMMANDS.has(name)) continue;
    for (const key of match[1].split(',')) {
      const trimmed = key.trim();
      if (trimmed) keys.push(trimmed);
    }
  }
  return keys;
}

const ZOTERO_ITEM_POWERUP = 'zotero-item';

/**
 * Remzot's slot CODES — not its display names. The SDK translates slot names to codes only for
 * BUILT-IN powerups; for a plugin powerup the second argument is sent to the host verbatim, so
 * `getPowerupProperty('zotero-item', 'Date')` reads nothing while `'year'` works.
 */
const ZOTERO_SLOTS = {
  title: 'title',
  authors: 'authors',
  publication: 'publication',
  doi: 'doi',
  link: 'link',
  /** Display name is "Date"; the code stayed `year` for continuity with already-synced docs. */
  date: 'year',
} as const;

/** The same fields keyed by the property rem's DISPLAY name, for the child-walk fallback. */
const ZOTERO_SLOT_LABELS: Record<keyof typeof ZOTERO_SLOTS, string> = {
  title: 'title',
  authors: 'authors',
  publication: 'publication',
  doi: 'doi',
  link: 'link',
  date: 'date',
};

export type Rem2TexBibliographyEntry = {
  /** The citekey as it appears in `\cite{…}` — the item doc's title. */
  citekey: string;
  title: string;
  authors: string[];
  publication: string;
  /** Year first, then month and day when Zotero knew them: `['2008', '07', '31']`. */
  dateParts: string[];
  doi: string;
  /** The item's URL, used in place of the DOI when it has none. */
  link: string;
  /** False when no item doc was found under `Zotero/Items` for this key at all. */
  itemDocFound: boolean;
};

function hasRichTextContent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return Array.isArray(value) && value.length > 0;
}

/** Ids of every `i: 'q'` reference element in a rich text value, in order. */
function collectReferenceIds(element: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 8 || element === null || element === undefined) return out;
  if (Array.isArray(element)) {
    for (const child of element) collectReferenceIds(child, depth + 1, out);
    return out;
  }
  if (typeof element !== 'object') return out;
  const entry = element as Record<string, unknown>;
  if (entry.i === 'q' && typeof entry._id === 'string') out.push(entry._id);
  return out;
}

/** A referenced rem's own name, preferring its raw text (Remzot's lookup rems are plain rems). */
async function referencedRemName(plugin: RNPlugin, remId: string): Promise<string> {
  try {
    const target = await plugin.rem.findOne(remId);
    if (!target) return '';
    return flattenRawTitleText(target.text).trim();
  } catch {
    return '';
  }
}

/**
 * A slot value as one string: bare strings verbatim, references replaced by the name of the rem
 * they point at (Remzot stores Type / Publication / Date / Authors as references into its lookup
 * docs, and the DOI as a link rem whose display text is the bare DOI).
 */
async function flattenZoteroSlotValue(
  plugin: RNPlugin,
  element: unknown,
  depth = 0
): Promise<string> {
  if (depth > 8 || element === null || element === undefined) return '';
  if (typeof element === 'string') return element;
  if (Array.isArray(element)) {
    let out = '';
    for (const child of element) out += await flattenZoteroSlotValue(plugin, child, depth + 1);
    return out;
  }
  if (typeof element !== 'object') return '';
  const entry = element as Record<string, unknown>;
  if (entry.i === 'q' && typeof entry._id === 'string') {
    return referencedRemName(plugin, entry._id);
  }
  if (typeof entry.text === 'string' && (entry.i === 'm' || entry.i === undefined)) {
    return entry.text;
  }
  return '';
}

/**
 * Authors, one per reference. Flattening the slot to a string would be ambiguous: Remzot separates
 * the references with a single SPACE and each author rem is named `Last, First`, so three authors
 * read back as `Ke, Xu Smith, Jane Doe, John`. The role suffixes Remzot appends for non-author
 * creators (` (editor)`) are dropped — a numeric bibliography lists the names.
 */
async function splitZoteroAuthors(plugin: RNPlugin, element: unknown): Promise<string[]> {
  const ids = collectReferenceIds(element);
  if (ids.length > 0) {
    const names: string[] = [];
    for (const id of ids) {
      const name = await referencedRemName(plugin, id);
      if (name) names.push(name);
    }
    if (names.length > 0) return names;
  }
  // Hand-typed authors (no references): best effort on a plain string.
  const plain = (await flattenZoteroSlotValue(plugin, element)).trim();
  if (!plain) return [];
  return plain
    .split(/\s*;\s*|\s+and\s+/i)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/** Remzot's lookup docs under the `Zotero` root, mapped to the slot they are referenced from. */
const ZOTERO_LOOKUP_DOC_SLOTS: Record<string, keyof typeof ZOTERO_SLOTS> = {
  Authors: 'authors',
  Publications: 'publication',
  Dates: 'date',
};

/**
 * Which lookup doc under `Zotero` a referenced rem lives in (`Zotero/Authors/Doe, Jane` -> `Authors`,
 * and `Zotero/Dates/2022/07` -> `Dates`, since the date tree is nested). '' when it is somewhere else.
 */
async function zoteroLookupDocNameFor(plugin: RNPlugin, remId: string): Promise<string> {
  try {
    let candidate = await plugin.rem.findOne(remId);
    if (!candidate) return '';
    let parent: Rem | undefined = candidate.parent ? await plugin.rem.findOne(candidate.parent) : undefined;
    let hops = 0;
    while (parent && hops < ZOTERO_ANCESTOR_WALK_MAX) {
      if (rawTitleEquals(parent, ZOTERO_ROOT_TITLE)) return flattenRawTitleText(candidate.text).trim();
      candidate = parent;
      parent = parent.parent ? await plugin.rem.findOne(parent.parent) : undefined;
      hops += 1;
    }
    return '';
  } catch {
    return '';
  }
}

/** A bare DOI and nothing else, as Remzot stores it in the DOI link rem's display text. */
const BARE_DOI = /^10\.[\d.]+\/\S+$/;
/** A doi.org address and nothing else, with or without its scheme. */
const DOI_ADDRESS = /^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\/(10\.[\d.]+\/[^\s?#]+)(?:[?#]\S*)?$/i;
const WEB_ADDRESS = /^https?:\/\//i;

/** The DOI `text` spells out — bare, after `doi:`, or as a doi.org address — or '' when it is something else. */
function doiIn(text: string): string {
  const written = text.trim().replace(/^doi:\s*/i, '');
  if (BARE_DOI.test(written)) return written;
  const inAddress = DOI_ADDRESS.exec(written)?.[1] ?? '';
  try {
    return decodeURIComponent(inAddress);
  } catch {
    return inAddress; // a stray `%` that encodes nothing
  }
}

/** The built-in Link powerup (`b`) and the slot holding a link rem's real address. */
const LINK_POWERUP = 'b';
const LINK_URL_SLOT = 'URL';

/** True when this rem is a RemNote link rem, i.e. it actually carries an address. */
async function linkRemUrl(plugin: RNPlugin, remId: string): Promise<string> {
  try {
    const linkRem = await plugin.rem.findOne(remId);
    if (!linkRem) return '';
    return (await linkRem.getPowerupProperty(LINK_POWERUP, LINK_URL_SLOT))?.trim() ?? '';
  } catch {
    return '';
  }
}

/**
 * The URL behind Remzot's Link slot. Its value is a reference to a RemNote *link rem*, whose visible
 * text is a PRETTIFIED address (scheme dropped, `-` shown as a space) that is not a usable URL — so
 * the real one is read from the link rem's built-in `b`/`URL` slot, falling back to that text.
 */
async function resolveZoteroLinkUrl(plugin: RNPlugin, element: unknown): Promise<string> {
  for (const id of collectReferenceIds(element)) {
    const url = await linkRemUrl(plugin, id);
    if (url) return url;
    const text = (await referencedRemName(plugin, id)).trim();
    if (text) return text;
  }
  // Remzot writes the bare URL when the link rem could not be created.
  return (await flattenZoteroSlotValue(plugin, element)).trim();
}

/**
 * The DOI in Remzot's DOI slot, or '' when the slot holds none. Its value is a reference to a link rem
 * for `https://doi.org/<doi>` whose visible text is the bare DOI — but that text can change (one work
 * showed the article's title, and its entry read `doi: <title>`, 2026-12-22), and an address shown as
 * text is prettified. So only a bare DOI is taken from the text; otherwise the link's address says.
 */
async function resolveZoteroDoi(plugin: RNPlugin, element: unknown): Promise<string> {
  const shown = (await flattenZoteroSlotValue(plugin, element)).trim();
  if (BARE_DOI.test(shown)) return shown;
  for (const id of collectReferenceIds(element)) {
    const doi = doiIn(await linkRemUrl(plugin, id));
    if (doi) return doi;
  }
  return doiIn(shown);
}

/**
 * Fallback read path, for when the powerup route reads nothing — which is the norm whenever Remzot
 * is not installed in this knowledge base: the slot VALUES are still on the item doc, but the host
 * cannot resolve the slot definitions, so `getPowerupProperty…` throws.
 *
 * A powerup property's value lives in the property rem's `backText`. Naming the slot is the hard
 * part: on the builds seen here the property rem's own `text` is EMPTY and `getTagRems()` returns
 * nothing, so neither the documented text-reference nor IE's tag-matching identifies it. What does
 * survive is where the value POINTS: Remzot references its deduped lookup docs, so a value whose
 * first reference sits under `Zotero/Authors` is the Authors slot, `Zotero/Publications` is
 * Publication, `Zotero/Dates` is Date. The rest are identified by shape — a value with no references
 * at all is the Title, and a reference to a link rem is the DOI or the Link(s), by what the link shows
 * and where it leads.
 */
async function readZoteroSlotsByChildWalk(
  plugin: RNPlugin,
  itemDoc: Rem
): Promise<Map<string, unknown>> {
  const found = new Map<string, unknown>();
  let children: Rem[] = [];
  try {
    children = await itemDoc.getChildrenRem();
  } catch {
    return found;
  }

  for (const child of children) {
    const value = child.backText;
    if (!hasRichTextContent(value)) continue;
    if (!(await isBookkeepingRem(child))) continue;

    // 1. The documented layout: the property rem's own text references its slot definition.
    let field: keyof typeof ZOTERO_SLOTS | '' = '';
    for (const id of collectReferenceIds(child.text)) {
      const label = (await referencedRemName(plugin, id)).toLowerCase().replace(/\(s\)$/, '').trim();
      const matched = (Object.keys(ZOTERO_SLOT_LABELS) as Array<keyof typeof ZOTERO_SLOTS>).find(
        (key) => ZOTERO_SLOT_LABELS[key] === label
      );
      if (matched) {
        field = matched;
        break;
      }
    }

    // 2. Otherwise classify by what the value points at.
    if (!field) {
      const refs = collectReferenceIds(value);
      if (refs.length === 0) {
        // Plain text: the Title, unless it is a DOI or URL written without a link rem.
        const plain = (await flattenZoteroSlotValue(plugin, value)).trim();
        field = WEB_ADDRESS.test(plain) ? 'link' : doiIn(plain) ? 'doi' : 'title';
      } else {
        const lookupDoc = await zoteroLookupDocNameFor(plugin, refs[0]);
        if (lookupDoc) {
          // Under a `Zotero/*` lookup doc. Only three of them are fields this bibliography prints;
          // Types / Collections / Statuses resolve to '' and the property is skipped. Falling
          // through to the link test here would file `Zotero/Types/Book` as the item's URL.
          field = ZOTERO_LOOKUP_DOC_SLOTS[lookupDoc] ?? '';
        } else {
          // Not under a lookup doc, so a link rem: DOI or Link(s). Remzot overrides the DOI rem's
          // text to the BARE DOI, which is what tells the two apart; a link is only a link when it
          // really carries an address. One that leads to doi.org without showing its address is the
          // DOI too, with that text changed since.
          const shown = (await referencedRemName(plugin, refs[0])).trim();
          if (BARE_DOI.test(shown)) {
            field = 'doi';
          } else {
            const url = await linkRemUrl(plugin, refs[0]);
            if (url) field = doiIn(url) && !/doi\.org\//i.test(shown) ? 'doi' : 'link';
          }
        }
      }
    }

    if (field && !found.has(ZOTERO_SLOT_LABELS[field])) {
      found.set(ZOTERO_SLOT_LABELS[field], value);
    }
  }
  return found;
}

/** Read Remzot's bibliographic slots off an item doc. Never throws — a bad read reads as empty. */
async function readZoteroItemMetadata(
  plugin: RNPlugin,
  citekey: string,
  itemDoc: Rem | undefined
): Promise<Rem2TexBibliographyEntry> {
  const empty: Rem2TexBibliographyEntry = {
    citekey,
    title: '',
    authors: [],
    publication: '',
    dateParts: [],
    doi: '',
    link: '',
    itemDocFound: Boolean(itemDoc),
  };
  if (!itemDoc) return empty;

  let walked: Map<string, unknown> | undefined;
  const readSlot = async (field: keyof typeof ZOTERO_SLOTS): Promise<unknown> => {
    try {
      const direct = await itemDoc.getPowerupPropertyAsRichText(ZOTERO_ITEM_POWERUP, ZOTERO_SLOTS[field]);
      if (hasRichTextContent(direct)) return direct;
    } catch {
      /* the powerup may be absent, hidden or unreadable on this build — fall through */
    }
    if (!walked) walked = await readZoteroSlotsByChildWalk(plugin, itemDoc);
    return walked.get(ZOTERO_SLOT_LABELS[field]);
  };

  const [titleRich, authorsRich, publicationRich, doiRich, linkRich, dateRich] = [
    await readSlot('title'),
    await readSlot('authors'),
    await readSlot('publication'),
    await readSlot('doi'),
    await readSlot('link'),
    await readSlot('date'),
  ];

  // The Date slot is a nested reference PATH (‹2008›-‹07›-‹31›), so the parts come from the refs.
  let dateParts = (await Promise.all(collectReferenceIds(dateRich).map((id) => referencedRemName(plugin, id))))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (dateParts.length === 0) {
    // Docs synced before the Date rework hold plain text here.
    dateParts = (await flattenZoteroSlotValue(plugin, dateRich))
      .split(/[^0-9A-Za-z]+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }

  const doi = await resolveZoteroDoi(plugin, doiRich);
  let link = await resolveZoteroLinkUrl(plugin, linkRich);
  if (!doi && !link) {
    // An address in the DOI slot that is no DOI is still the only way to the work.
    const address = await resolveZoteroLinkUrl(plugin, doiRich);
    if (WEB_ADDRESS.test(address)) link = address;
  }

  return {
    citekey,
    title: (await flattenZoteroSlotValue(plugin, titleRich)).trim(),
    authors: await splitZoteroAuthors(plugin, authorsRich),
    publication: (await flattenZoteroSlotValue(plugin, publicationRich)).trim(),
    dateParts,
    doi,
    link,
    itemDocFound: true,
  };
}

/** True when nothing citable was read — the only case the bibliography flags as missing metadata. */
function isEmptyBibliographyEntry(entry: Rem2TexBibliographyEntry): boolean {
  return (
    entry.title.length === 0 &&
    entry.authors.length === 0 &&
    entry.publication.length === 0 &&
    entry.doi.length === 0 &&
    entry.link.length === 0 &&
    entry.dateParts.length === 0
  );
}

/** Remzot stores `Last, First`; biblatex's numeric style prints given-family. Institutions pass. */
function toGivenFamilyName(name: string): string {
  const comma = name.indexOf(',');
  if (comma === -1) return name.trim();
  const family = name.slice(0, comma).trim();
  const given = name.slice(comma + 1).trim();
  if (!family || !given) return name.replace(',', ' ').replace(/\s+/g, ' ').trim();
  return `${given} ${family}`;
}

/**
 * biblatex defaults: `maxbibnames = 3`, `minbibnames = 1`. More than three names truncate to the
 * first and `et al.`; otherwise every name prints, with the serial comma before `and` from three up.
 */
function formatAuthorList(names: string[]): string {
  const printed = names.map(toGivenFamilyName).filter((name) => name.length > 0);
  if (printed.length === 0) return '';
  if (printed.length > 3) return `${printed[0]} et al.`;
  if (printed.length === 1) return printed[0];
  if (printed.length === 2) return `${printed[0]} and ${printed[1]}`;
  return `${printed.slice(0, -1).join(', ')}, and ${printed[printed.length - 1]}`;
}

/** English short month names (`dateabbrev=true`, the biblatex default). Note `Sept.`, not `Sep.`. */
const BIBLATEX_SHORT_MONTHS = [
  'Jan.',
  'Feb.',
  'Mar.',
  'Apr.',
  'May',
  'June',
  'July',
  'Aug.',
  'Sept.',
  'Oct.',
  'Nov.',
  'Dec.',
];

/** `['2008','07','31']` → `31 July 2008`; `['2008','07']` → `July 2008`; `['2008']` → `2008`. */
function formatBiblatexDate(dateParts: string[]): string {
  const [year, month, day] = dateParts;
  if (!year || !/^\d{3,4}$/.test(year)) return dateParts.join(' ').trim();
  const monthIndex = month ? Number(month) - 1 : -1;
  const monthName =
    monthIndex >= 0 && monthIndex < 12 ? BIBLATEX_SHORT_MONTHS[monthIndex] : month && !/^\d+$/.test(month) ? month : '';
  if (!monthName) return year;
  const dayNumber = day && /^\d{1,2}$/.test(day) ? String(Number(day)) : '';
  return dayNumber ? `${dayNumber} ${monthName} ${year}` : `${monthName} ${year}`;
}

/**
 * biblatex buffers separators instead of concatenating them: an absent field leaves the buffer
 * untouched, a later `\setunit` overwrites a pending one, and `\addperiod` is a no-op after
 * punctuation. Reproducing that is the difference between `), p. 1` and `). . p. 1`.
 */
class BiblatexEntryBuilder {
  private out = '';
  private pending = '';
  /** biblatex's `\ifpunct`: whether what was last printed ENDS a sentence. Tracked rather than
   *  re-read off `out`, because a quoted title ends in `''` while its punctuation sits inside. */
  private endsSentence = false;

  emit(text: string, endsSentence?: boolean): void {
    if (!text) return;
    this.out += this.flush();
    this.out += text;
    this.pending = '';
    this.endsSentence = endsSentence ?? /[.!?,;:]$/.test(text);
  }

  private flush(): string {
    // Nothing printed yet: biblatex's buffer only ever separates, so an entry never OPENS with one.
    if (!this.out) return '';
    if (this.pending.startsWith('.') && this.endsSentence) return this.pending.slice(1);
    return this.pending;
  }

  newunit(): void {
    this.pending = '. ';
  }

  setunit(separator: string): void {
    this.pending = separator;
  }

  finish(): string {
    this.pending = '.';
    return (this.out + this.flush()).trimEnd();
  }
}

const BIBLIOGRAPHY_HEADING = '% ---------------- Bibliography ----------------';

/**
 * One `[n] …` entry in biblatex's `numeric` shape, reduced to the fields Remzot stores (it keeps no
 * volume, issue, pages or ISSN, so those parts of a full biblatex entry can never appear here).
 */
/**
 * A DOI or an address as plain text that prints exactly as written: the plain escaper, plus a `~`
 * (a tie, which prints as a space) and `--` (an en dash) made literal (2026-11-25).
 */
function escapeAddressForBibliography(address: string): string {
  return escapePlainTextSegment(address)
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/-(?=-)/g, '-{}');
}

function formatBibliographyEntry(number: number, entry: Rem2TexBibliographyEntry): string {
  if (isEmptyBibliographyEntry(entry)) {
    // Both halves are escaped: this note is visible document text, not a comment, so a citekey
    // with an underscore (`smith_2020`) must not reach LaTeX bare.
    const key = escapeLatex(entry.citekey);
    const why = entry.itemDocFound
      ? 'its Zotero properties are empty; sync the item in Remzot to fill them in'
      : `no item titled "${key}" was found under Zotero/Items`;
    return `[${number}] ${key}. [Rem2Tex: no metadata — ${why}.]`;
  }

  const builder = new BiblatexEntryBuilder();
  const authors = formatAuthorList(entry.authors);
  if (authors) {
    builder.emit(escapeLatex(authors));
    builder.setunit('. ');
  }
  if (entry.title) {
    // `\isdot`: a title that already ends in sentence punctuation never takes another period —
    // whatever field comes next, or the closing period of the entry.
    builder.emit(`"${escapeLatex(entry.title)}"`, /[.!?]$/.test(entry.title.trim()));
    builder.newunit();
  }
  if (entry.publication) {
    builder.emit('In:');
    builder.setunit(' ');
    builder.emit(escapeLatex(entry.publication));
  }
  const date = formatBiblatexDate(entry.dateParts);
  if (date) {
    builder.setunit(' ');
    builder.emit(`(${escapeLatex(date)})`);
  }
  // An item with no DOI falls back to its URL, which is the only locator it has (2026-09-17).
  // Neither goes through `escapeLatex`, which would read a `\` or `$` in an address as LaTeX; the
  // plain escaper keeps the literal intact while still making `_`, `%` and `&` compile.
  if (entry.doi) {
    builder.newunit();
    builder.emit(`doi: ${escapeAddressForBibliography(entry.doi)}`);
  } else if (entry.link) {
    builder.newunit();
    builder.emit(`url: ${escapeAddressForBibliography(entry.link)}`);
  }
  return `[${number}] ${builder.finish()}`;
}

/**
 * The whole block appended under the body: a comment heading, then one blank-line-separated entry.
 * Entries are PLAIN text, not LaTeX markup (2026-09-17): straight quotes, an unstyled journal
 * name and a lowercase `doi:` / `url:`, so the block reads as written rather than as source.
 */
function formatBibliography(entries: Rem2TexBibliographyEntry[]): string {
  if (entries.length === 0) return '';
  const lines = [BIBLIOGRAPHY_HEADING, ''];
  entries.forEach((entry, index) => {
    lines.push(formatBibliographyEntry(index + 1, entry));
    if (index < entries.length - 1) lines.push('');
  });
  return lines.join('\n');
}

/**
 * Commands whose argument TeX reads verbatim, so a `%` in it is a character rather than a comment:
 * `\url{https://example.org/data%20set}` (2026-11-25). `\href` reads only its FIRST argument so.
 */
const VERBATIM_ARGUMENT_COMMANDS = new Set(['url', 'path', 'nolinkurl', 'href']);

/** The `}` closing the group opened at `open`: braces counted, backslashes not (the text is verbatim). */
function verbatimGroupEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Index of the first `%` that really opens a LaTeX comment. A `\%` written by the escaper does not,
 * and neither does one inside a verbatim argument (`\url{…}`, `\href{…}`, `\verb|…|`): until
 * 2026-11-25 such a `%` hid every citation and reference after it on the line.
 */
function firstCommentIndex(line: string): number {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\' && !isEscaped(line, i)) {
      let end = i + 1;
      while (end < line.length && /[A-Za-z]/.test(line[end])) end += 1;
      const name = line.slice(i + 1, end);
      let skipTo = -1;
      if (name === 'verb') {
        const open = line[end] === '*' ? end + 1 : end;
        const delimiter = line[open];
        if (delimiter && !/[\sA-Za-z*]/.test(delimiter)) skipTo = line.indexOf(delimiter, open + 1);
      } else if (VERBATIM_ARGUMENT_COMMANDS.has(name) && line[end] === '{') {
        skipTo = verbatimGroupEnd(line, end);
      }
      if (skipTo !== -1) i = skipTo;
      else if (end > i + 1) i = end - 1;
      continue;
    }
    if (line[i] === '%' && !isEscaped(line, i)) return i;
  }
  return -1;
}

/**
 * Citation commands that print an AUTHOR, a YEAR or a TITLE rather than a label. Replacing these
 * with `[n]` would delete the word the sentence is built around ("As \citeauthor{k} showed" →
 * "As [1] showed"), so they are left exactly as typed. Their keys are still registered, so the work
 * they name does get a bibliography entry.
 */
const NON_NUMERIC_CITE_COMMANDS = new Set([
  'citeauthor',
  'citeyear',
  'citeyearpar',
  'citedate',
  'citetitle',
  'Citeauthor',
  'Citeyear',
  // A whole bibliography entry in the text, not a label: kept as typed too (2026-11-25).
  'fullcite',
  'footfullcite',
]);

/**
 * Commands that print the AUTHOR and the number in a numeric style ("Doe [1]"; `\citealt` without
 * the brackets), mapped to the author command that stands in for the name. Each becomes, per key,
 * `\citeauthor{key} [n]`, so the name the sentence is built around stays — kept as typed LaTeX, as
 * `NON_NUMERIC_CITE_COMMANDS` keeps `\citeauthor`. Until 2026-11-25 they printed a bare `[1]`.
 */
const AUTHOR_NUMBER_CITE_COMMANDS = new Map([
  ['textcite', 'citeauthor'],
  ['Textcite', 'Citeauthor'],
  ['citet', 'citeauthor'],
  ['Citet', 'Citeauthor'],
  ['citealt', 'citeauthor'],
  ['Citealt', 'Citeauthor'],
]);

/** `\textcite[see][p. 3]{a, b}` → `\citeauthor{a} [see 1]; \citeauthor{b} [2, p. 3]`. */
function renderAuthorNumberCitation(
  command: string,
  starred: boolean,
  cited: Array<{ key: string; number: number }>,
  options: string[]
): string {
  const author = `\\${AUTHOR_NUMBER_CITE_COMMANDS.get(command) ?? 'citeauthor'}${starred ? '*' : ''}`;
  const prenote = options.length > 1 ? options[0].trim() : '';
  const postnote = options.length > 0 ? options[options.length - 1].trim() : '';
  return cited
    .map(({ key, number }, index) => {
      let label = String(number);
      if (index === 0 && prenote) label = `${prenote} ${label}`;
      if (index === cited.length - 1 && postnote) label = `${label}, ${postnote}`;
      return `${author}{${key}} ${command.toLowerCase() === 'citealt' ? label : `[${label}]`}`;
    })
    .join('; ');
}

/** What a citation command becomes once its keys are numbers. */
function renderCitationNumbers(command: string, numbers: number[], options: string[]): string {
  // `\nocite` puts a work in the bibliography without printing anything.
  if (command === 'nocite') return '';
  const joined = numbers.join(', ');
  // `\citenum` prints the bare number, without the brackets.
  if (command === 'citenum') return joined;
  // biblatex renders the notes inside the brackets: `\cite[see][p. 3]{k}` -> `[see 1, p. 3]`.
  const prenote = options.length > 1 ? options[0].trim() : '';
  const postnote = options.length > 0 ? options[options.length - 1].trim() : '';
  let label = joined;
  if (prenote) label = `${prenote} ${label}`;
  if (postnote) label = `${label}, ${postnote}`;
  // `\supercite` is the superscripted form of the numeric citation.
  return command === 'supercite' ? `\\textsuperscript{[${label}]}` : `[${label}]`;
}

/** A masked comment character (see `maskLatexComments`). */
const COMMENT_MASK = '';
/** A paragraph break: no argument of `\cite` (not `\long`) runs across one. */
const BLANK_LINE = /(?:\r\n?|\n)[ \t]*(?:\r\n?|\n)/;

/**
 * `latex` with every comment — from its line's first real `%` to the end of the line, a line ending
 * at LF, CRLF or a lone CR — masked character for character, and where each comment sits. Offsets in
 * the masked text are offsets in `latex`. Splitting at `\n` alone let `% note⏎\cite{k}` written with
 * a lone CR hide the citation after it (2026-11-25, r2-08).
 */
function maskLatexComments(latex: string): { masked: string; comments: Array<[number, number]> } {
  const comments: Array<[number, number]> = [];
  let masked = '';
  let offset = 0;
  latex.split(/(\r\n?|\n)/).forEach((piece, index) => {
    const commentAt = index % 2 === 0 ? firstCommentIndex(piece) : -1;
    if (commentAt === -1) {
      masked += piece;
    } else {
      masked += piece.slice(0, commentAt) + COMMENT_MASK.repeat(piece.length - commentAt);
      comments.push([offset + commentAt, offset + piece.length]);
    }
    offset += piece.length;
  });
  return { masked, comments };
}

type CitationReplacement = { start: number; end: number; replacement: string };

/**
 * Every citation command in `text` that becomes numbers: the span it covers and its replacement.
 * `numberFor` returns undefined to decline a key, and a command with any declined key is left as
 * typed. `inBody` is false in a comment, which never numbers anything new. A masked comment inside
 * an argument is ignored, so a key list may wrap across one. Verbatim material (`\verb|…|`, `\url{…}`
 * and the other `VERBATIM_ARGUMENT_COMMANDS`) is skipped whole, and an argument running across a
 * blank line is no argument: `\verb|\cite{|` … `\verb|}|` was read as one key list, deleting the
 * prose between (2026-11-25, r2-14).
 */
function citationReplacements(
  text: string,
  numberFor: (key: string) => number | undefined,
  inBody = true
): CitationReplacement[] {
  const replacements: CitationReplacement[] = [];
  if (!text.includes('\\')) return replacements;
  const unmasked = (part: string) => part.split(COMMENT_MASK).join('');
  let cursor = 0;

  while (cursor < text.length) {
    const slash = text.indexOf('\\', cursor);
    if (slash === -1) break;

    let nameEnd = slash + 1;
    while (nameEnd < text.length && /[A-Za-z]/.test(text[nameEnd])) nameEnd += 1;
    const name = text.slice(slash + 1, nameEnd);
    if (isEscaped(text, slash)) {
      cursor = slash + 1;
      continue;
    }
    if (name === 'verb') {
      const open = text[nameEnd] === '*' ? nameEnd + 1 : nameEnd;
      const delimiter = text[open];
      const close = delimiter && !/[\sA-Za-z*]/.test(delimiter) ? text.indexOf(delimiter, open + 1) : -1;
      cursor = close === -1 ? nameEnd : close + 1;
      continue;
    }
    if (VERBATIM_ARGUMENT_COMMANDS.has(name) && text[nameEnd] === '{') {
      const close = verbatimGroupEnd(text, nameEnd);
      cursor = close === -1 ? nameEnd : close + 1;
      continue;
    }
    if (!CITATION_WRAPPER_COMMANDS.has(name)) {
      cursor = Math.max(nameEnd, slash + 1);
      continue;
    }

    let argStart = nameEnd;
    const starred = text[argStart] === '*';
    if (starred) argStart += 1;
    const options: string[] = [];
    while (text[argStart] === '[') {
      const optionEnd = findMatchingGroup(text, argStart, '[', ']');
      if (optionEnd === -1) break;
      options.push(unmasked(text.slice(argStart + 1, optionEnd - 1)));
      argStart = optionEnd;
    }
    if (text[argStart] !== '{') {
      cursor = argStart;
      continue;
    }
    const argEnd = findMatchingGroup(text, argStart, '{', '}');
    if (argEnd === -1 || BLANK_LINE.test(text.slice(slash, argEnd))) {
      cursor = argStart + 1;
      continue;
    }

    const cited = unmasked(text.slice(argStart + 1, argEnd - 1))
      .split(',')
      .map((key) => key.trim())
      .filter((key) => key.length > 0);
    // `\cite{}` — an author-typed wrapper whose pin never resolved — stays visible as typed.
    if (cited.length === 0) {
      cursor = argEnd;
      continue;
    }

    // `\nocite{*}` asks for EVERY entry of a bibliography database, which this export does not
    // have: it prints nothing, and `*` is no citekey to number (2026-11-25: it took [1] and an entry
    // of its own). A `*` anywhere else is LaTeX Rem2Tex does not understand: left as typed.
    const seen = new Set<string>();
    const numbered: Array<{ key: string; number: number }> = [];
    let declined = cited.includes('*') && !(inBody && name === 'nocite');
    for (const key of cited) {
      if (declined) break;
      if (key === '*' || seen.has(key)) continue;
      seen.add(key);
      const number = numberFor(key);
      if (number === undefined) {
        declined = true;
        break;
      }
      numbered.push({ key, number });
    }
    // A declined key (comment pass, key not cited in the body) or a command that prints words:
    // the author's text stays exactly as typed.
    if (!declined && !NON_NUMERIC_CITE_COMMANDS.has(name)) {
      replacements.push({
        start: slash,
        end: argEnd,
        replacement: AUTHOR_NUMBER_CITE_COMMANDS.has(name)
          ? renderAuthorNumberCitation(name, starred, numbered, options)
          : renderCitationNumbers(
              name,
              numbered.map((citation) => citation.number),
              options
            ),
      });
    }
    cursor = argEnd;
  }
  return replacements;
}

/**
 * Replace every `\cite{key}` in the assembled document with `[n]`, numbering keys in order of first
 * appearance.
 *
 * A `%` comment never CREATES a number: commenting a paragraph out must not put a work in the
 * bibliography, and a `% TODO` reminder to read something is not a citation. A comment does follow
 * one, though — a key that the body cites anyway is shown as its number there too, so the comment
 * reads like the rest of the document. Keys only ever cited in comments keep their `\cite{key}`.
 */
export function renumberCitations(latex: string): { latex: string; keys: string[] } {
  const numbers = new Map<string, number>();
  const keys: string[] = [];
  const assignNumber = (key: string): number => {
    const existing = numbers.get(key);
    if (existing !== undefined) return existing;
    numbers.set(key, keys.length + 1);
    keys.push(key);
    return keys.length;
  };
  const existingNumber = (key: string): number | undefined => numbers.get(key);

  // Two passes: every body citation is numbered first — over the whole document with its comments
  // masked, so a key list may wrap across lines, and even across a comment, as LaTeX allows — and
  // then each comment that no replaced command swallowed shows the numbers the body gave.
  const { masked, comments } = maskLatexComments(latex);
  const body = citationReplacements(masked, assignNumber);
  const swallowed = ([start, end]: [number, number]) =>
    body.some((replacement) => start >= replacement.start && end <= replacement.end);
  const inComments = comments
    .filter((comment) => !swallowed(comment))
    .flatMap(([start, end]) =>
      citationReplacements(latex.slice(start, end), existingNumber, false).map((replacement) => ({
        ...replacement,
        start: replacement.start + start,
        end: replacement.end + start,
      }))
    );
  let result = '';
  let cursor = 0;
  for (const replacement of [...body, ...inComments].sort((a, b) => a.start - b.start)) {
    result += latex.slice(cursor, replacement.start) + replacement.replacement;
    cursor = replacement.end;
  }
  return { latex: result + latex.slice(cursor), keys };
}

/**
 * The `Items` doc to resolve hand-typed citekeys against. Preferred source is an item doc the
 * flattener already resolved from a pin — its parent IS `Items`. Only when the selection contains no
 * pinned citation at all do we go looking by name, and a knowledge base can hold more than one rem
 * titled `Zotero` (`findByName` returns just one, which may be the empty one).
 */
async function findZoteroItemsDoc(
  plugin: RNPlugin,
  knownItemDocs: Iterable<Rem>
): Promise<Rem | undefined> {
  for (const itemDoc of knownItemDocs) {
    if (!itemDoc.parent) continue;
    const parent = await plugin.rem.findOne(itemDoc.parent);
    if (parent && rawTitleEquals(parent, ZOTERO_ITEMS_TITLE)) return parent;
  }
  try {
    const zoteroRoot = await plugin.rem.findByName([ZOTERO_ROOT_TITLE], null);
    if (!zoteroRoot) return undefined;
    for (const child of await zoteroRoot.getChildrenRem()) {
      if (rawTitleEquals(child, ZOTERO_ITEMS_TITLE)) return child;
    }
  } catch {
    /* no Zotero tree reachable */
  }
  return undefined;
}

/** The item doc for a citekey nobody pinned — the author typed `\cite{key}` by hand. */
async function lookupZoteroItemByCitekey(
  plugin: RNPlugin,
  itemsDoc: Rem | undefined,
  citekey: string
): Promise<Rem | undefined> {
  if (!itemsDoc) return undefined;
  try {
    return await plugin.rem.findByName([citekey], itemsDoc._id);
  } catch {
    return undefined;
  }
}

/** One selected rem per exported subtree: no duplicates, no rem already inside another, in outline order. */
async function normalizeSelectionRems(plugin: RNPlugin, rems: Rem[]): Promise<Rem[]> {
  const byId = new Map<string, Rem>();
  for (const rem of rems) {
    if (!byId.has(rem._id)) byId.set(rem._id, rem);
  }
  const unique = [...byId.values()];

  // A rem inside another selected rem's subtree would otherwise be serialized twice.
  const covered = new Set<string>();
  for (const rem of unique) {
    for (const descendant of await rem.getDescendants()) {
      if (byId.has(descendant._id)) covered.add(descendant._id);
    }
  }
  const roots = unique.filter((rem) => !covered.has(rem._id));
  if (roots.length < 2) return roots;

  // `remIds` comes back in SELECTION order; when the rems are siblings, outline order is what the
  // author sees, so the exported document reads top to bottom.
  const parentId = roots[0].parent ?? null;
  if (parentId && roots.every((rem) => (rem.parent ?? null) === parentId)) {
    const parent = await plugin.rem.findOne(parentId);
    if (parent) {
      const order = (await parent.getChildrenRem()).map((child) => child._id);
      roots.sort((a, b) => order.indexOf(a._id) - order.indexOf(b._id));
    }
  }
  return roots;
}

/**
 * One rem → the export is its last child. Several rems → a sister, right after the last of them.
 * The position is always passed explicitly: the SDK documents `setParent` as PREPENDING by default.
 */
async function createSelectionLatexExport(
  plugin: RNPlugin,
  anchors: Rem[],
  latex: string
): Promise<string> {
  const outputTitle = `Rem2Tex selection ${toOutputTimestamp()}`;
  const outputRem = await plugin.rem.createRem();
  if (!outputRem) {
    throw new Error('Failed to create selection export rem.');
  }
  await outputRem.setText([outputTitle]);

  if (anchors.length === 1) {
    const children = await anchors[0].getChildrenRem();
    await outputRem.setParent(anchors[0], children.length);
  } else {
    const last = anchors[anchors.length - 1];
    const parentId = last.parent ?? null;
    const parent = parentId ? await plugin.rem.findOne(parentId) : undefined;
    if (parent) {
      const order = (await parent.getChildrenRem()).map((child) => child._id);
      const at = order.indexOf(last._id);
      await outputRem.setParent(parent, at === -1 ? order.length : at + 1);
    } else {
      await outputRem.setParent(null);
    }
  }

  const codeRem = await plugin.rem.createRem();
  if (!codeRem) {
    throw new Error('Failed to create selection export code rem.');
  }
  await codeRem.setParent(outputRem);
  await codeRem.setText(await plugin.richText.code(latex, 'latex').value());
  return outputTitle;
}

/**
 * Rems for the numbered export: the ids handed in (the command resolves the editor selection, which
 * the Omnibar can steal), else the focused rem, else the rem open in the focused pane.
 */
export async function resolveSelectionRems(
  plugin: RNPlugin,
  remIds?: string[]
): Promise<Rem[]> {
  const ids = remIds?.filter((id) => typeof id === 'string' && id.length > 0) ?? [];
  if (ids.length > 0) {
    const rems: Rem[] = [];
    for (const id of ids) {
      const rem = await plugin.rem.findOne(id);
      if (rem) rems.push(rem);
    }
    if (rems.length > 0) return rems;
    throw new Rem2TexConversionError({
      code: 'INACCESSIBLE_REM',
      headline: 'The selected rems are not accessible to this plugin',
      whatHappened: 'None of the selected rems could be read.',
      hints: ['Check the plugin permissions in Settings → Plugins, then select the rems again.'],
    });
  }
  return [await getFocusedParentRem(plugin)];
}

export type Rem2TexSelectionRunResult = {
  outputTitle: string;
  /** How many top-level rems were exported (after dropping rems nested inside other selected rems). */
  remCount: number;
  /** Distinct works cited, i.e. the length of the bibliography. */
  citationCount: number;
  /** Of those, how many had no usable Zotero metadata and say so in the bibliography. */
  missingMetadataCount: number;
  /** Titles of the rems actually exported, so the toast can name them (a stale selection shows up). */
  exportedTitles: string[];
};

export type Rem2TexSelectionRunOptions = {
  /** Ids from the editor selection; omitted, the focused rem is used. */
  selectedRemIds?: string[];
  todoExportMode?: Rem2TexTodoExportMode;
};

/**
 * Convert the selected rem(s) and their descendants into one LaTeX code block whose citations are
 * `[1]`-style numbers, followed by the matching numbered bibliography.
 */
export async function runSelectionToTexConversion(
  plugin: RNPlugin,
  options?: Rem2TexSelectionRunOptions
): Promise<Rem2TexSelectionRunResult> {
  try {
    const selected = await resolveSelectionRems(plugin, options?.selectedRemIds);
    const anchors = await normalizeSelectionRems(plugin, selected);
    if (anchors.length === 0) {
      throw new Rem2TexConversionError({
        code: 'NOTHING_TO_EXPORT',
        headline: 'Nothing to export',
        whatHappened: 'No rem was selected or focused.',
        hints: ['Select one or more rems (or click into one), then run the command again.'],
      });
    }

    const hierarchyRemIds = new Set<string>();
    const skipRemSubtreeIds = new Set<string>();
    for (const anchor of anchors) {
      hierarchyRemIds.add(anchor._id);
      for (const descendant of await anchor.getDescendants()) hierarchyRemIds.add(descendant._id);
      for (const id of await collectParagraphExportSkipRemIds(anchor)) skipRemSubtreeIds.add(id);
    }

    const citationItemDocs = new Map<string, Rem>();
    const context: Rem2TexConversionContext = {
      hierarchyRemIds,
      rootRemId: anchors[0]._id,
      todoExportMode: options?.todoExportMode ?? 'all',
      skipRemSubtreeIds,
      ignoredRemIds: await loadIgnoredRemIds(plugin),
      citationItemDocs,
      crossRefs: emptyCrossRefs(false),
    };

    const lines: string[] = [];
    for (const anchor of anchors) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      try {
        await serializeNode(plugin, anchor, 0, lines, context, undefined, undefined);
      } catch (error) {
        throw await enrichConversionErrorWithSourceRem(plugin, error, anchor, context);
      }
    }
    applyHeadingLabels(context);

    const body = lines.join('\n').trim();
    if (!body) {
      const title = flattenRawTitleText(anchors[0].text).trim() || '(untitled)';
      throw new Rem2TexConversionError({
        code: 'NOTHING_TO_EXPORT',
        headline: 'Nothing to export',
        whatHappened:
          anchors.length === 1
            ? `"${title}" and its descendants produced no LaTeX (empty rem, or everything under it is skipped).`
            : 'The selected rems produced no LaTeX (empty rems, or everything under them is skipped).',
        sourceRemId: anchors[0]._id,
        sourceRemTitle: title,
        hints: [
          `Select rems with content; remove the ${REM2TEX_IGNORE_TAG} tag if you meant to export them.`,
        ],
      });
    }

    const { latex: numbered, keys } = renumberCitations(body);
    const itemsDoc = await findZoteroItemsDoc(plugin, citationItemDocs.values());
    const entries: Rem2TexBibliographyEntry[] = [];
    for (const key of keys) {
      const itemDoc =
        citationItemDocs.get(key) ?? (await lookupZoteroItemByCitekey(plugin, itemsDoc, key));
      entries.push(await readZoteroItemMetadata(plugin, key, itemDoc));
    }

    const bibliography = formatBibliography(entries);
    const latex = bibliography ? `${numbered}\n\n${bibliography}` : numbered;
    const outputTitle = await createSelectionLatexExport(plugin, anchors, latex);

    return {
      outputTitle,
      remCount: anchors.length,
      citationCount: entries.length,
      missingMetadataCount: entries.filter(isEmptyBibliographyEntry).length,
      exportedTitles: await Promise.all(
        anchors.slice(0, 4).map(async (anchor) => {
          const title = (await getRemTitle(plugin, anchor, context)).replace(/\s+/g, ' ').trim();
          const label = title || '(untitled)';
          return label.length > 40 ? `${label.slice(0, 39)}…` : label;
        })
      ),
    };
  } catch (error) {
    if (isRem2TexConversionError(error)) throw error;
    throw new Error(normalizeUnknownError(error));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Pin -> citekey rewrite: write `\cite{key}` into the rem and KEEP the pin.
 *
 * A pin renders in Remnote as a bare icon, so the author cannot see which paper it is without
 * clicking. This writes the citekey out as visible text beside the pin; the pin survives, so it
 * still navigates to the exact passage. The exported LaTeX is unchanged, because
 * `dropCitationsCoveredByAdjacentCommand` makes the kept pin contribute nothing.
 *
 * THE INVARIANT, and the reason this is a splice rather than a re-render: every element of the
 * original array is carried through BY REFERENCE. A flatten-and-rebuild would silently drop bold,
 * italic, highlight, maths, images, cloze ids and the pin's own optional fields (`aliasId`,
 * `content`, `showFullName`) — the LaTeX would be identical while the author's document degraded.
 * `tests/citekeys.test.ts` asserts object identity of every surviving element.
 * ---------------------------------------------------------------------------------------------- */

/** A citation command found in the flattened projection of a rem's text. */
type ProjectedCommand = {
  name: string;
  /** Projection offsets. `argOpen` is the `{`, `argClose` the matching `}`. */
  start: number;
  argOpen: number;
  argClose: number;
  keys: string[];
  /** Only a plain key list can be read or extended; `\cite{\cite{k}}` cannot. */
  plainArg: boolean;
  /**
   * True when the command carries `[...]` prenote/postnote options. Such a command must never
   * ABSORB a neighbouring free pin: `\cite[p. 1]{keyB}` + a pin would silently extend "p. 1" to a
   * work it was never written for. A pin already inside its braces is fine — the author put it there.
   */
  hasOptions: boolean;
  /** `\cite*{…}`: a different command from `\cite{…}`, which nothing may be merged into. */
  starred: boolean;
};

const PIN_SENTINEL = '';

/** Stands for an element that is neither text nor a reference: maths, an image, audio, … */
const OBJECT_SENTINEL = '';

/**
 * Text elements contribute their text to the projection (a code run nothing), a reference one
 * PIN_SENTINEL, and anything else one OBJECT_SENTINEL. The last is load-bearing: until 2026-11-24
 * maths projected to nothing, so two pins either side of `$x$` looked adjacent, became one run, and
 * the run's new `\cite{…}` replaced everything between them — the maths included.
 */
function projectRichText(text: unknown[]): { proj: string; at: number[] } {
  let proj = '';
  const at: number[] = [];
  for (const element of text) {
    at.push(proj.length);
    if (typeof element === 'string') {
      proj += element;
      continue;
    }
    const entry = (element ?? {}) as Record<string, unknown>;
    if (entry.i === 'q' && typeof entry._id === 'string') {
      proj += PIN_SENTINEL;
      continue;
    }
    if (entry.i === 'm' || entry.i === undefined) {
      proj += typeof entry.text === 'string' && !isCodeTextElement(entry) ? entry.text : '';
      continue;
    }
    proj += OBJECT_SENTINEL;
  }
  return { proj, at };
}

/**
 * Every citation command in the projection, found with the same escape-aware scanner shape as
 * `citationReplacements` — deliberately not a `\{([^}]*)\}` regex, which mis-matches the outer
 * opener against inner content on `\cite{\cite{k}}`.
 */
function findProjectedCitationCommands(
  proj: string,
  names: Set<string> = CITATION_WRAPPER_COMMANDS
): ProjectedCommand[] | undefined {
  const found: ProjectedCommand[] = [];
  let cursor = 0;
  while (cursor < proj.length) {
    const slash = proj.indexOf('\\', cursor);
    if (slash === -1) break;
    let nameEnd = slash + 1;
    while (nameEnd < proj.length && /[A-Za-z]/.test(proj[nameEnd])) nameEnd += 1;
    const name = proj.slice(slash + 1, nameEnd);
    if (!names.has(name) || isEscaped(proj, slash)) {
      cursor = slash + 1;
      continue;
    }
    let argOpen = nameEnd;
    const starred = proj[argOpen] === '*';
    if (starred) argOpen += 1;
    let hasOptions = false;
    while (proj[argOpen] === '[') {
      const optionEnd = findMatchingGroup(proj, argOpen, '[', ']');
      if (optionEnd === -1) break;
      hasOptions = true;
      argOpen = optionEnd;
    }
    if (proj[argOpen] !== '{') {
      cursor = argOpen === nameEnd ? slash + 1 : argOpen;
      continue;
    }
    const argEnd = findMatchingGroup(proj, argOpen, '{', '}');
    if (argEnd === -1) {
      // The author is mid-edit with an unbalanced brace: leave the whole rem alone.
      return undefined;
    }
    // Pins inside the argument are sentinels, not keys — strip them before reading the key list,
    // or `\cite{<pin>}` would come back out as `\cite{<U+E000>, key}`.
    const inner = proj.slice(argOpen + 1, argEnd - 1).split(PIN_SENTINEL).join('');
    found.push({
      name,
      start: slash,
      argOpen,
      argClose: argEnd - 1,
      keys: inner.split(',').map((k) => k.trim()).filter((k) => k.length > 0),
      // Maths or an image inside the braces is not a key list either.
      plainArg: /^[^{}\\]*$/.test(inner) && !inner.includes(OBJECT_SENTINEL),
      hasOptions,
      starred,
    });
    cursor = argEnd;
  }
  return found;
}

/** The Zotero item a reference points at: its doc id (what we link to) and its citekey. */
export type Rem2TexCiteTarget = { itemDocId: string; key: string };

/**
 * Rewrite one rem's rich text so every Zotero pin is named by a citekey the author can read.
 * Returns the new array, or `undefined` when nothing changes — which is what makes a re-run a no-op.
 *
 * The invariant it establishes: **every Zotero pin ends up INSIDE a citation command's braces,
 * immediately after a reference to its item doc** — `\cite{⟨ref⟩⟨pin⟩, ⟨ref⟩⟨pin⟩}`. The citekey is
 * a rem reference, not plain text, matching how citations are typed by hand: it renders as the
 * key and stays clickable. Keeping each pin beside its own key is what makes a multi-work citation
 * readable — trailing pins after the `}` say nothing about which pin belongs to which paper.
 *
 * The original pin is never removed: it is the only thing that returns to the exact passage.
 *
 * `citeTargetFor` resolves any `i:'q'` element's target to its `Zotero/Items` doc, or undefined when
 * it is not a citation (a todo, a figure, a `Status` bookkeeping reference).
 */
export function rewriteRichTextWithCitekeys(
  text: unknown[],
  citeTargetFor: (remId: string) => Rem2TexCiteTarget | undefined,
  options: {
    /**
     * The rem is exported as a `%` comment (a todo, a `%` rem), where a pin to a todo or a figure
     * shows its target's text instead of vanishing: no pin is invisible there (2026-11-25, r2-04).
     */
    pinsRenderAsText?: boolean;
  } = {}
): unknown[] | undefined {
  if (!Array.isArray(text) || text.length === 0) return undefined;
  // A rem holding any code element is never touched: surgery is riskiest where code and prose mix,
  // and a code block's citations are the author's own literal text.
  if (text.some((e) => e && typeof e === 'object' && isCodeTextElement(e as Record<string, unknown>))) {
    return undefined;
  }

  const refs = new Map<number, { isPin: boolean; target?: Rem2TexCiteTarget; recovered?: boolean }>();
  text.forEach((element, index) => {
    const entry = (element ?? {}) as Record<string, unknown>;
    if (entry.i !== 'q' || typeof entry._id !== 'string') return;
    const target = citeTargetFor(entry._id);
    // A reference to a DELETED Zotero item has no target, yet the exporter recovers its citation from
    // the breadcrumb (`resolveDeletedReference`), so it is visible text, never a gap (r2-03).
    const recovered = !target && entry.textOfDeletedRem !== undefined && !!deletedReferenceTarget(entry).citekey;
    refs.set(index, { isPin: entry.pin === true, target, recovered });
  });
  const allPins = [...refs.entries()].filter(([, r]) => r.isPin && r.target).map(([i]) => i);
  if (allPins.length === 0) return undefined;

  const { proj, at } = projectRichText(text);
  const commands = findProjectedCitationCommands(proj);
  // An unbalanced `{` means the author is mid-edit; touching the rem could mangle what they type.
  if (commands === undefined) return undefined;
  // A pin inside `\ref{…}` stands for a LABEL — the exporter fills it in from the pinned rem
  // (`substituteLabelPins`) — and writing a citation there would invent one. Leave those alone.
  const referenceCommands = findProjectedCitationCommands(proj, REFERENCE_WRAPPER_COMMANDS);
  // The same mid-edit guard for a reference command: with its braces unbalanced, a pin inside it
  // would look free and get a `\cite{…}` written into the `\ref{` (2026-11-24).
  if (referenceCommands === undefined) return undefined;
  const citePins = allPins.filter(
    (i) => !referenceCommands.some((c) => at[i] > c.argOpen && at[i] < c.argClose)
  );
  if (citePins.length === 0) return undefined;
  const projOf = (index: number) => at[index];
  const widthOf = (i: number) => (at[i + 1] ?? proj.length) - at[i];

  const hostOf = (index: number) =>
    commands.find((c) => projOf(index) > c.argOpen && projOf(index) < c.argClose);
  const indicesInside = (c: ProjectedCommand) =>
    [...refs.keys()].filter((i) => projOf(i) > c.argOpen && projOf(i) < c.argClose);

  const refElement = (target: Rem2TexCiteTarget) => ({ i: 'q', _id: target.itemDocId });
  const isBlankElement = (i: number) =>
    !refs.has(i) && /^\s*$/.test(proj.slice(at[i], at[i] + widthOf(i)));

  type Edit =
    | { kind: 'insertBefore'; index: number; elements: unknown[] }
    | { kind: 'appendInside'; command: ProjectedCommand; elements: unknown[] }
    | { kind: 'prependInside'; command: ProjectedCommand; elements: unknown[] }
    | { kind: 'replaceRange'; from: number; to: number; elements: unknown[] }
    | { kind: 'deleteText'; from: number; to: number };
  const edits: Edit[] = [];
  const moved = new Set<number>();

  // ---- pins already inside a command: ONE reference per paper, before that paper's first pin -----
  // Grouped by paper so the same work pinned twice gets a single citekey with both pins beside it.
  const insideByHost = new Map<ProjectedCommand, Map<string, number[]>>();
  for (const index of citePins) {
    const host = hostOf(index);
    // A non-plain argument (`\cite{\textbf{x}⟨pin⟩}`) is something else entirely — splicing a key
    // into it would change what the author wrote. Leave the rem's pin where it is.
    if (!host || !host.plainArg) continue;
    const key = refs.get(index)!.target!.key;
    const byKey = insideByHost.get(host) ?? new Map<string, number[]>();
    byKey.set(key, [...(byKey.get(key) ?? []), index]);
    insideByHost.set(host, byKey);
  }
  for (const [host, byKey] of insideByHost) {
    for (const [key, indices] of byKey) {
      // Already converted when the argument names this work as TEXT or as a REFERENCE. Other pins
      // of the same paper do not count — they are what we are naming.
      const named =
        host.keys.includes(key) ||
        indicesInside(host).some((i) => !refs.get(i)!.isPin && refs.get(i)?.target?.key === key);
      if (named) continue;
      const first = indices[0];
      // `\supercite{⟨pin⟩}` takes no leading comma, but anything already inside the braces does —
      // typed text (`\cite{other2000⟨pin⟩}`) or an earlier pin/reference, which would otherwise run
      // the two citekeys together as `\cite{smith2020⟨pin⟩jones2019⟨pin⟩}`.
      const beforeText = proj.slice(host.argOpen + 1, projOf(first)).split(PIN_SENTINEL).join('');
      const anythingBefore =
        !/^\s*$/.test(beforeText) || indicesInside(host).some((i) => projOf(i) < projOf(first));
      // ...unless the author already typed the separator, which would give `\cite{a📌, , b📌}`.
      const separated = /,\s*$/.test(beforeText);
      const lead = anythingBefore && !separated ? [', '] : [];
      edits.push({
        kind: 'insertBefore',
        index: first,
        elements: [...lead, refElement(refs.get(first)!.target!)],
      });
    }
  }

  // ---- free pins group into whitespace-transparent runs and move INSIDE a command ---------------
  const free = citePins.filter((index) => !hostOf(index));
  type Run = { indices: number[] };
  const runs: Run[] = [];
  for (const index of free) {
    const last = runs[runs.length - 1];
    const previous = last && last.indices[last.indices.length - 1];
    const contiguous =
      previous !== undefined &&
      text.slice(previous + 1, index).every((_, k) => {
        const idx = previous + 1 + k;
        return refs.has(idx) ? false : isBlankElement(idx);
      });
    if (contiguous) last.indices.push(index);
    else runs.push({ indices: [index] });
  }

  // What a free pin may be moved across on its way into a command: whitespace, and pins that render
  // as NOTHING in prose (a pin to a todo or a figure is dropped). Not words, not maths, not an inline
  // reference (it reads as its target's text), not a Zotero reference (its own \cite): moving a pin
  // across any of those moves its citation in the PDF (2026-11-24).
  const invisibleAt = new Set<number>();
  if (!options.pinsRenderAsText) {
    for (const [index, r] of refs) if (r.isPin && !r.target && !r.recovered) invisibleAt.add(projOf(index));
  }
  const gapBlank = (from: number, to: number) => {
    for (let k = from; k < to; k += 1) {
      if (/\s/.test(proj[k]) || invisibleAt.has(k)) continue;
      return false;
    }
    return true;
  };
  // Only a plain `\cite{…}` may take a free pin in — no star, no options, no other command. It is the
  // only one the exporter itself merges a neighbouring citation into (normalizeAdjacentCitations),
  // so only there is the move output-neutral. `\nocite{a}` + a pin is an invisible citation beside
  // a visible one, `\citeauthor{a}` + a pin a name and a number, `\citep{a}` + a pin two citations:
  // folding the pin into any of them changed the PDF (2026-11-24). `[...]` options were already
  // excluded: absorbing would stretch a prenote/postnote over a work it was never written for.
  const canAbsorb = (c: ProjectedCommand) => c.name === 'cite' && !c.starred && c.plainArg && !c.hasOptions;

  for (const run of runs) {
    const first = run.indices[0];
    const last = run.indices[run.indices.length - 1];
    const before = [...commands]
      .reverse()
      .find((c) => c.argClose < projOf(first) && gapBlank(c.argClose + 1, projOf(first)) && canAbsorb(c));
    const after = commands.find(
      (c) => c.start > projOf(last) && gapBlank(projOf(last) + widthOf(last), c.start) && canAbsorb(c)
    );
    let anchor = before ?? after;
    // A run that sits BEFORE its command keeps its place in the key list.
    const prepend = !before && !!after;
    // A run BEFORE its command that holds a pin the command already names as TEXT (which stays put)
    // and pins it does not (which would move in behind it) would come out reordered:
    // `⟨pin B⟩ ⟨pin A⟩ \cite{a}` exported `\cite{b, a}` and after the move `\cite{a, b}` (r2-06). Such a
    // run gets a `\cite{…}` of its own instead, which the exporter merges in reading order.
    if (anchor && prepend) {
      const keysOf = run.indices.map((i) => refs.get(i)!.target!.key);
      const named = anchor.keys;
      if (keysOf.some((key) => named.includes(key)) && keysOf.some((key) => !named.includes(key))) anchor = undefined;
    }

    // One reference per PAPER, carrying every pin of that paper — so a work pinned twice shows one
    // citekey with both pins beside it, while different works stay visually separated.
    const byKey = new Map<string, number[]>();
    for (const i of run.indices) {
      const key = refs.get(i)!.target!.key;
      byKey.set(key, [...(byKey.get(key) ?? []), i]);
    }
    const groups = [...byKey.values()];

    if (anchor) {
      // A paper the command already names by reference: the pin joins that reference rather than
      // creating a second citekey for the same work.
      const refFor = new Map<string, number>();
      for (const i of indicesInside(anchor)) {
        const r = refs.get(i)!;
        if (!r.isPin && r.target && !refFor.has(r.target.key)) refFor.set(r.target.key, i);
      }
      const wanted: number[] = [];
      for (const i of run.indices) {
        const key = refs.get(i)!.target!.key;
        const host = refFor.get(key);
        if (host !== undefined) {
          edits.push({ kind: 'insertBefore', index: host + 1, elements: [text[i]] });
          moved.add(i);
          continue;
        }
        if (anchor.keys.includes(key)) continue; // named as plain text; leave the pin where it is
        wanted.push(i);
      }
      if (wanted.length > 0) {
        const wantedByKey = new Map<string, number[]>();
        for (const i of wanted) {
          const key = refs.get(i)!.target!.key;
          wantedByKey.set(key, [...(wantedByKey.get(key) ?? []), i]);
        }
        const joined: unknown[] = [];
        for (const indices of wantedByKey.values()) {
          if (joined.length > 0) joined.push(', ');
          joined.push(refElement(refs.get(indices[0])!.target!), ...indices.map((i) => text[i]));
        }
        // An empty `\cite{}` takes the keys with no separator, which left `\cite{, key}` behind.
        const anchorEmpty = /^\s*$/.test(proj.slice(anchor.argOpen + 1, anchor.argClose));
        const elements = anchorEmpty ? joined : prepend ? [...joined, ', '] : [', ', ...joined];
        edits.push({ kind: prepend ? 'prependInside' : 'appendInside', command: anchor, elements });
        for (const i of wanted) moved.add(i);
      }
      // The whitespace between the command and the pins it took in goes with them, as the exporter's
      // merge drops exactly that whitespace between two citations. Leaving it put a space where the
      // export had none — `\cite{a, b} .` for `\cite{a, b}.` (2026-11-24). Only text is deleted: a
      // dropped pin in the gap stays where it is.
      if (run.indices.some((i) => moved.has(i))) {
        edits.push(
          prepend
            ? { kind: 'deleteText', from: projOf(first), to: anchor.start }
            : { kind: 'deleteText', from: anchor.argClose + 1, to: projOf(last) + widthOf(last) }
        );
      }
      continue;
    }

    const elements: unknown[] = ['\\cite{'];
    groups.forEach((indices, i) => {
      if (i > 0) elements.push(', ');
      elements.push(refElement(refs.get(indices[0])!.target!));
      for (const index of indices) elements.push(text[index]);
    });
    elements.push('}');
    // The run (pins and the whitespace between them) is replaced by the new command.
    edits.push({ kind: 'replaceRange', from: first, to: last, elements });
  }

  if (edits.length === 0) return undefined;
  return applyRichTextEdits(text, edits, moved, at, proj);
}

/** Slice a text element's text, keeping its formatting. A bare string stays a bare string. */
function sliceTextElement(element: unknown, from: number, to?: number): unknown {
  if (typeof element === 'string') return element.slice(from, to);
  const entry = element as Record<string, unknown>;
  return { ...entry, text: String(entry.text ?? '').slice(from, to) };
}

function elementIsEmptyText(element: unknown): boolean {
  if (typeof element === 'string') return element.length === 0;
  const entry = (element ?? {}) as Record<string, unknown>;
  return (entry.i === 'm' || entry.i === undefined) && entry.text === '';
}

/**
 * Build the new array from the planned edits. Every element not touched by an edit is pushed
 * BY REFERENCE — including each relocated pin, which is moved, never rebuilt. Only the element whose
 * text is split around a closing brace is cloned (keeping its formatting), plus the inserted strings
 * and reference elements.
 */
function applyRichTextEdits(
  text: unknown[],
  edits: Array<
    | { kind: 'insertBefore'; index: number; elements: unknown[] }
    | { kind: 'appendInside'; command: ProjectedCommand; elements: unknown[] }
    | { kind: 'prependInside'; command: ProjectedCommand; elements: unknown[] }
    | { kind: 'replaceRange'; from: number; to: number; elements: unknown[] }
    | { kind: 'deleteText'; from: number; to: number }
  >,
  moved: Set<number>,
  at: number[],
  proj: string
): unknown[] {
  const widthOf = (i: number) => (at[i + 1] ?? proj.length) - at[i];
  // Projection spans whose TEXT is removed; any non-text element inside one is kept.
  const deletions = edits.flatMap((edit) => (edit.kind === 'deleteText' && edit.to > edit.from ? [edit] : []));

  // Every insertion is a PROJECTION OFFSET, never an element index: two different commands can own
  // braces inside one text element (`\cite{a}` + a pin on each side), and keying by element index
  // made the second insertion overwrite the first one's offset — one key fused onto another and the
  // other duplicated. `order` breaks ties at the same offset so a prepend lands before anything
  // else written at the same point.
  const ORDER = { prependInside: 0, insertBefore: 1, appendInside: 2 } as const;
  const insertions: Array<{ at: number; order: number; seq: number; elements: unknown[] }> = [];
  const ranges: Array<{ from: number; to: number; elements: unknown[] }> = [];
  edits.forEach((edit, seq) => {
    if (edit.kind === 'deleteText') return;
    if (edit.kind === 'replaceRange') {
      ranges.push(edit);
      return;
    }
    const point =
      edit.kind === 'insertBefore'
        ? at[edit.index] ?? proj.length
        : edit.kind === 'prependInside'
        ? edit.command.argOpen + 1
        : edit.command.argClose;
    insertions.push({ at: point, order: ORDER[edit.kind], seq, elements: edit.elements });
  });
  insertions.sort((a, b) => a.at - b.at || a.order - b.order || a.seq - b.seq);

  let next = 0; // insertions are consumed in offset order as the walk advances
  const out: unknown[] = [];

  for (let i = 0; i < text.length; i += 1) {
    const range = ranges.find((r) => r.from === i);
    if (range) {
      // A replaced span swallows its own offsets, so drop any insertion inside it.
      const spanEnd = at[range.to] + widthOf(range.to);
      while (next < insertions.length && insertions[next].at < spanEnd) next += 1;
      out.push(...range.elements);
      i = range.to;
      continue;
    }
    if (ranges.some((r) => i > r.from && i <= r.to)) continue;

    const begin = at[i];
    const finish = begin + widthOf(i);
    const entry = (text[i] ?? {}) as Record<string, unknown>;
    const isText = typeof text[i] === 'string' || entry.i === 'm' || entry.i === undefined;

    // Insertions landing at this element's start come first, whatever the element is.
    while (next < insertions.length && insertions[next].at <= begin) {
      out.push(...insertions[next].elements);
      next += 1;
    }

    if (moved.has(i)) continue; // the pin travelled into a command's braces

    // Only a TEXT element can be cut. Landing inside a reference or a pin would mean cloning it, so
    // those insertions are emitted in front of the element instead.
    if (!isText) {
      out.push(text[i]);
      while (next < insertions.length && insertions[next].at < finish) {
        out.push(...insertions[next].elements);
        next += 1;
      }
      continue;
    }

    // Push this element's text from projection offset `from` to `to`, minus any deleted span.
    const overlapping = deletions.filter((d) => d.from < finish && d.to > begin);
    const keep = (from: number, to: number) => {
      let cursor = from;
      for (const d of overlapping) {
        const cutFrom = Math.max(d.from, from);
        const cutTo = Math.min(d.to, to);
        if (cutFrom >= cutTo) continue;
        if (cutFrom > cursor) {
          const piece = sliceTextElement(text[i], cursor - begin, cutFrom - begin);
          if (!elementIsEmptyText(piece)) out.push(piece);
        }
        cursor = Math.max(cursor, cutTo);
      }
      if (cursor < to) {
        const piece = sliceTextElement(text[i], cursor - begin, to - begin);
        if (!elementIsEmptyText(piece)) out.push(piece);
      }
    };

    // Cut this text element at every offset an insertion asks for, in order.
    let cut = begin;
    while (next < insertions.length && insertions[next].at < finish) {
      const here = insertions[next].at;
      keep(cut, here);
      // Several insertions can share one offset (a prepend and an append on the same brace).
      while (next < insertions.length && insertions[next].at === here) {
        out.push(...insertions[next].elements);
        next += 1;
      }
      cut = here;
    }
    // Untouched, the element goes through BY REFERENCE, formatting and all.
    if (cut === begin && overlapping.length === 0) out.push(text[i]);
    else keep(cut, finish);
  }

  // Anything addressed past the last element (an insertBefore at text.length).
  while (next < insertions.length) {
    out.push(...insertions[next].elements);
    next += 1;
  }
  return out;
}


async function getOrCreateRem2TexRoot(
  plugin: RNPlugin,
  parent: Rem
): Promise<Rem> {
  const children = await parent.getChildrenRem();
  for (const child of children) {
    const childTitle = (flattenRawTitleText(child.text).trim() || (await getRemTitle(plugin, child)).trim());
    if (childTitle === 'Rem2Tex') {
      return child;
    }
  }

  const rem2TexRoot = await plugin.rem.createRem();
  if (!rem2TexRoot) {
    throw new Error('Failed to create Rem2Tex exports root rem.');
  }
  await rem2TexRoot.setText(['Rem2Tex']);
  await rem2TexRoot.setParent(parent);
  return rem2TexRoot;
}

const LOG_CODE_LANGUAGE = 'text';
const LOG_REM_TITLE = 'Log';

/** A titled rem under `parent` holding one code-block child (`Paper` → latex, `Log` → text). */
async function createTitledCodeBlockRem(
  plugin: RNPlugin,
  parent: Rem,
  title: string,
  code: string,
  language: string,
  options: { collapsed?: boolean } = {}
): Promise<void> {
  const titledRem = await plugin.rem.createRem();
  if (!titledRem) {
    throw new Error(`Failed to create the "${title}" rem.`);
  }
  await titledRem.setText([title]);
  await titledRem.setParent(parent);

  const codeRem = await plugin.rem.createRem();
  if (!codeRem) {
    throw new Error(`Failed to create the "${title}" code block rem.`);
  }
  await codeRem.setParent(titledRem);
  await codeRem.setText(await plugin.richText.code(code, language).value());

  if (options.collapsed) {
    // `collapse(ctx)` takes the CONTEXT to collapse in, not an optional portal: collapse state is
    // per-view in RemNote, so passing `undefined` silently does nothing (measured 2026-10-12 — the
    // call resolved fine and the Log rendered fully expanded). Passing the parent is what folds it
    // in the outline the author is reading. Best effort: a log that will not fold is a nuisance, not
    // a reason to lose a finished export.
    try {
      await titledRem.collapse(parent);
    } catch {
      /* older build, or no collapse in this context */
    }
  }
}

/**
 * `Rem2Tex` folder (created once under the paper rem) → `Rem2Tex <timestamp>` export rem → the
 * `latex` code block DIRECTLY (omitted when the conversion failed) and a `Log` rem
 * with a `text` code block child — titled rems so the two are told apart at a glance.
 */
async function createOutputRem(
  plugin: RNPlugin,
  parent: Rem,
  latex: string | undefined,
  logText: string,
  startedAt: Date
): Promise<string> {
  const rem2TexRoot = await getOrCreateRem2TexRoot(plugin, parent);
  const outputTitle = `Rem2Tex ${toOutputTimestamp(startedAt)}`;
  const outputRem = await plugin.rem.createRem();
  if (!outputRem) {
    throw new Error('Failed to create output rem.');
  }
  await outputRem.setText([outputTitle]);
  await outputRem.setParent(rem2TexRoot);

  // The document goes straight under the timestamp rem, with no `Paper` wrapper (2026-10-12). The
  // pair is still easy to tell apart — which is why the wrapper existed in the first place —
  // because the bare code block is the paper and the titled one is the Log.
  if (latex !== undefined) {
    const codeRem = await plugin.rem.createRem();
    if (!codeRem) {
      throw new Error('Failed to create the LaTeX code block rem.');
    }
    await codeRem.setParent(outputRem);
    await codeRem.setText(await plugin.richText.code(latex, 'latex').value());
  }
  // Collapsed, so the export reads as the document plus a folded Log rather than a wall of log
  // text (2026-10-12).
  await createTitledCodeBlockRem(plugin, outputRem, LOG_REM_TITLE, logText, LOG_CODE_LANGUAGE, {
    collapsed: true,
  });

  return outputTitle;
}

/* ------------------------------------------------------------------------------------------------
 * Planning and applying the pin -> citekey rewrite across a tree of rems.
 *
 * Planning never writes. It walks exactly the rems the export will read as prose — mirroring
 * `serializeNode`'s guard order — and returns one row per rem that would change, each carrying the
 * before/after arrays so the popup can show a diff and the apply step can verify nothing moved
 * underneath it.
 * ---------------------------------------------------------------------------------------------- */

/** Titles that are load-bearing structure: renaming one breaks the export or Remzot's sync. */
const REWRITE_FORBIDDEN_TITLES = new Set([
  REQUIRED_PREAMBLE_NAME,
  REQUIRED_END_NAME,
  'Rem2Tex',
  REM2TEX_IGNORE_TAG,
  ZOTERO_ROOT_TITLE,
  ZOTERO_ITEMS_TITLE,
]);

/** One rem the rewrite would change. */
export type Rem2TexPinRow = {
  remId: string;
  title: string;
  path: string;
  /** Citekeys that would be written into this rem — only those the rewrite really adds. */
  keys: string[];
  /** Zotero pins in this rem that the rewrite converts: given a key, or a key they share. */
  pins: number;
  before: unknown[];
  after: unknown[];
  /** Readable one-liners for the popup, pins shown as ⟨pin⟩ and written keys inline. */
  previewBefore: string;
  previewAfter: string;
};

export type Rem2TexPinPlan = {
  rows: Rem2TexPinRow[];
  /** Distinct works named across the whole plan. */
  keys: string[];
  /** Rems looked at. Diagnostic only — the popup branches on `rows.length`, not on this. */
  scanned: number;
};

/** The `Zotero/Items` doc a reference points at, with its citekey — or undefined if not a citation. */
async function resolveCiteTarget(
  plugin: RNPlugin,
  remId: string,
  context: Rem2TexConversionContext
): Promise<Rem2TexCiteTarget | undefined> {
  // A reference into the exported tree itself is never a citation (same rule as the flattener).
  if (context.hierarchyRemIds.has(remId)) return undefined;
  const linked = await plugin.rem.findOne(remId);
  if (!linked) return undefined;
  const itemDoc = await findZoteroItemDoc(plugin, linked);
  if (!itemDoc) return undefined;
  const key = flattenRawTitleText(itemDoc.text).trim();
  // Never write a key the exporter would not emit, nor a `rem_<id>` placeholder.
  const citation = toLatexCitation(key);
  const match = citation.match(/^\\cite\{(.+)\}$/);
  if (!match) return undefined;
  return { itemDocId: itemDoc._id, key: match[1] };
}

/** A rem whose text must never be rewritten, whatever it contains. */
async function isRewriteForbidden(
  plugin: RNPlugin,
  rem: Rem,
  context: Rem2TexConversionContext
): Promise<boolean> {
  if (isRem2TexOutputRem(rem)) return true;
  if (context.skipRemSubtreeIds?.has(rem._id)) return true;
  // The raw-set test, not `isIgnoredRem` — that one logs as a side effect.
  if (context.ignoredRemIds?.has(rem._id) === true) return true;
  if (REWRITE_FORBIDDEN_TITLES.has(flattenRawTitleText(rem.text).trim())) return true;
  if (await isBookkeepingRem(rem)) return true;
  // Anything inside the Zotero tree: rewriting an item doc would change that work's citekey
  // library-wide and fight Remzot's sync.
  if (await findZoteroItemDoc(plugin, rem)) return true;
  return false;
}

/** A readable one-line preview: pins as ⟨pin⟩, references as their target's key. */
function previewRichText(text: unknown[], keyOf: (remId: string) => string | undefined): string {
  return text
    .map((e) => {
      if (typeof e === 'string') return e;
      const entry = (e ?? {}) as Record<string, unknown>;
      if (entry.i === 'q' && typeof entry._id === 'string') {
        return entry.pin === true ? '⟨pin⟩' : keyOf(entry._id) ?? '⟨ref⟩';
      }
      if (entry.i === 'x' && typeof entry.text === 'string') return `$${entry.text}$`;
      if (entry.i === 'i') return '⟨image⟩';
      return typeof entry.text === 'string' ? entry.text : '';
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Plan the rewrite over `roots` and everything under them. Writes nothing.
 * The walk is recursive through `getChildrenRem` (not `getDescendants`) so a skipped rem takes its
 * subtree with it, exactly as the exporter does.
 */
/** How many key references — non-pin references to a work's own item doc — `rich` holds, per item doc. */
function keyReferenceCounts(
  rich: unknown[],
  targets: Map<string, Rem2TexCiteTarget | undefined>
): Map<string, number> {
  const itemDocIds = new Set([...targets.values()].flatMap((target) => (target ? [target.itemDocId] : [])));
  const counts = new Map<string, number>();
  for (const element of rich) {
    const entry = (element ?? {}) as Record<string, unknown>;
    if (entry.i !== 'q' || entry.pin === true || typeof entry._id !== 'string' || !itemDocIds.has(entry._id)) continue;
    counts.set(entry._id, (counts.get(entry._id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Zotero pins already converted: inside a citation command's braces that name their work, as text or
 * as a key reference — the test the rewrite itself applies. Counting only a pin right after its key
 * missed `\cite{⟨ref⟩⟨pin⟩ ⟨pin⟩}`'s second pin and a pin after an inline mention (r2-07).
 */
function convertedPinCount(rich: unknown[], targets: Map<string, Rem2TexCiteTarget | undefined>): number {
  const { proj, at } = projectRichText(rich);
  const commands = findProjectedCitationCommands(proj);
  if (!commands) return 0;
  const inside = (index: number, command: ProjectedCommand) => at[index] > command.argOpen && at[index] < command.argClose;
  let count = 0;
  rich.forEach((element, index) => {
    const entry = (element ?? {}) as Record<string, unknown>;
    if (entry.i !== 'q' || entry.pin !== true || typeof entry._id !== 'string') return;
    const target = targets.get(entry._id);
    const host = target ? commands.find((command) => inside(index, command)) : undefined;
    if (!target || !host) return;
    const named =
      host.keys.includes(target.key) ||
      rich.some((other, i) => {
        const o = (other ?? {}) as Record<string, unknown>;
        return o.i === 'q' && o.pin !== true && o._id === target.itemDocId && inside(i, host);
      });
    if (named) count += 1;
  });
  return count;
}

export async function planCitekeyRewrite(
  plugin: RNPlugin,
  roots: Rem[],
  context: Rem2TexConversionContext
): Promise<Rem2TexPinPlan> {
  const rows: Rem2TexPinRow[] = [];
  const keys: string[] = [];
  let scanned = 0;

  const visit = async (rem: Rem, path: string[]): Promise<void> => {
    scanned += 1;
    if (await isRewriteForbidden(plugin, rem, context)) return;

    // An image rem's own text is never exported and its children are figure/table code blocks.
    if (hasImageTokenInRichText(rem.text) || hasImageTokenInRichText(rem.backText)) return;

    // A code block's text is the author's LaTeX and is never rewritten: `rewriteRichTextWithCitekeys`
    // refuses a code element, and a block made in the editor has none to refuse.
    const text = rem.text;
    if (Array.isArray(text) && text.some(isRemReference) && !(await isEditorCodeBlock(rem))) {
      const targets = new Map<string, Rem2TexCiteTarget | undefined>();
      for (const element of text) {
        const entry = (element ?? {}) as Record<string, unknown>;
        if (entry.i !== 'q' || typeof entry._id !== 'string') continue;
        if (!targets.has(entry._id)) targets.set(entry._id, await resolveCiteTarget(plugin, entry._id, context));
      }
      // A todo or a `%` rem is exported as a comment, where a pin to a todo or a figure reads as text.
      const hasCitePin = text.some((element) => {
        const entry = (element ?? {}) as Record<string, unknown>;
        return entry.i === 'q' && entry.pin === true && typeof entry._id === 'string' && !!targets.get(entry._id);
      });
      const pinsRenderAsText =
        hasCitePin && (startsWithPercent(rem) || ((await rem.isTodo()) && (await rem.getFontSize()) === undefined));
      const after = rewriteRichTextWithCitekeys(text, (id) => targets.get(id), { pinsRenderAsText });
      if (after) {
        const keyOf = (id: string) => targets.get(id)?.key;
        // What the rewrite really adds: a key reference to each work it writes a citekey for. Every
        // target of the rem used to be listed, so a pin already converted, or a plain mention of a
        // work, showed as "+ key" with nothing written for it (2026-11-25).
        const before = keyReferenceCounts(text, targets);
        const added = keyReferenceCounts(after, targets);
        const written: string[] = [];
        for (const target of targets.values()) {
          if (!target || written.includes(target.key)) continue;
          if ((added.get(target.itemDocId) ?? 0) > (before.get(target.itemDocId) ?? 0)) written.push(target.key);
        }
        for (const key of written) if (!keys.includes(key)) keys.push(key);
        const title = (flattenRawTitleText(text).replace(/\s+/g, ' ').trim() || '(untitled)').slice(0, 80);
        rows.push({
          remId: rem._id,
          title,
          path: path.join(' › '),
          keys: written,
          pins: convertedPinCount(after, targets) - convertedPinCount(text, targets),
          before: text,
          after,
          previewBefore: previewRichText(text, keyOf),
          previewAfter: previewRichText(after, keyOf),
        });
      }
    }

    const label = (flattenRawTitleText(rem.text).replace(/\s+/g, ' ').trim() || '…').slice(0, 40);
    for (const child of await rem.getChildrenRem()) await visit(child, [...path, label]);
  };

  for (const root of roots) await visit(root, []);
  return { rows, keys, scanned };
}

export type Rem2TexPinApplyResult = {
  applied: Rem2TexPinRow[];
  /** Changed underneath us since the preview, so the newer edit is never clobbered. */
  skipped: Array<{ row: Rem2TexPinRow; reason: string }>;
  failed: Array<{ row: Rem2TexPinRow; error: string }>;
};

const SET_TEXT_TIMEOUT_MS = 6000;
const SET_TEXT_TRIES = 4;
/** Hand the host a macrotask between writes, so a long apply cannot starve the popup frame. */
const yieldToHost = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Apply the plan, one `setText` per rem.
 *
 * Every write races a timeout: the SDK's `setText` is documented in this project to occasionally
 * stall FOREVER, and a stall does not throw — a timeout race is the only way to see it. A rem that
 * fails is recorded and the rest continue, because a half-applied rewrite is only cosmetically
 * inconsistent: an un-rewritten rem still exports the same LaTeX from its untouched pin.
 */
export async function applyCitekeyRewrite(
  plugin: RNPlugin,
  rows: Rem2TexPinRow[],
  onProgress?: (done: number, total: number) => void
): Promise<Rem2TexPinApplyResult> {
  const result: Rem2TexPinApplyResult = { applied: [], skipped: [], failed: [] };

  for (const [index, row] of rows.entries()) {
    const rem = await plugin.rem.findOne(row.remId);
    if (!rem) {
      result.skipped.push({ row, reason: 'the rem no longer exists' });
      onProgress?.(index + 1, rows.length);
      continue;
    }
    // `setText` replaces the whole array, so a stale plan would destroy an edit made since the
    // preview. Compare against the snapshot and skip anything that moved.
    if (JSON.stringify(rem.text ?? []) !== JSON.stringify(row.before)) {
      result.skipped.push({ row, reason: 'edited since the preview' });
      onProgress?.(index + 1, rows.length);
      continue;
    }

    let lastError = '';
    let written = false;
    let skippedBecause: string | undefined;
    for (let attempt = 0; attempt < SET_TEXT_TRIES && !written; attempt += 1) {
      try {
        await Promise.race([
          rem.setText(row.after as never),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`setText timed out after ${SET_TEXT_TIMEOUT_MS} ms`)), SET_TEXT_TIMEOUT_MS)
          ),
        ]);
        written = true;
      } catch (error) {
        lastError = normalizeUnknownError(error);
        // A stalled write sometimes lands anyway; re-read before trying again.
        const fresh = await plugin.rem.findOne(row.remId);
        const freshText = JSON.stringify(fresh?.text ?? []);
        if (fresh && freshText === JSON.stringify(row.after)) {
          written = true;
        } else if (!fresh) {
          skippedBecause = 'the rem no longer exists';
          break;
        } else if (freshText !== JSON.stringify(row.before)) {
          // An edit landed while the write hung (typed in the app, or synced from another device).
          // Retrying would overwrite it with the plan made from the older text (2026-11-24).
          skippedBecause = 'edited since the preview';
          break;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }

    if (written) result.applied.push(row);
    else if (skippedBecause) result.skipped.push({ row, reason: skippedBecause });
    else result.failed.push({ row, error: lastError || 'setText did not complete' });
    onProgress?.(index + 1, rows.length);
    await yieldToHost();
  }

  return result;
}

const REWRITE_RECORD_TITLE_PREFIX = 'Rem2Tex rewrite';

/**
 * Record the before/after of everything written, under the paper's `Rem2Tex` folder, so a rewrite is
 * never unrecoverable. (Record only — there is no undo command, 2026-10-08.)
 */
export async function writeCitekeyRewriteRecord(
  plugin: RNPlugin,
  parent: Rem,
  applied: Rem2TexPinRow[],
  startedAt: Date
): Promise<string | undefined> {
  if (applied.length === 0) return undefined;
  const title = `${REWRITE_RECORD_TITLE_PREFIX} ${toOutputTimestamp(startedAt)}`;
  const payload = JSON.stringify(
    applied.map((row) => ({ remId: row.remId, title: row.title, path: row.path, before: row.before, after: row.after })),
    null,
    1
  );
  try {
    const folder = await getOrCreateRem2TexRoot(plugin, parent);
    const record = await plugin.rem.createRem();
    if (!record) return undefined;
    await record.setText([title]);
    await record.setParent(folder, (await folder.getChildrenRem()).length);
    const code = await plugin.rem.createRem();
    if (!code) return title;
    await code.setParent(record);
    await code.setText(await plugin.richText.code(payload, LOG_CODE_LANGUAGE).value());
    return title;
  } catch {
    // The record is a safety net, not the feature: never fail an export because it could not be written.
    return undefined;
  }
}

function describeTodoMode(mode: Rem2TexTodoExportMode): string {
  if (mode === 'none') return 'todos are not exported (a skipped todo takes its whole subtree with it)';
  if (mode === 'unfinished') return 'only unfinished todos are exported as % TODO comments';
  return 'all todos are exported as % TODO comments';
}

async function titlesForLog(plugin: RNPlugin, rems: Rem[], context: Rem2TexConversionContext): Promise<string> {
  const MAX = 12;
  const LABEL_MAX = 120;
  const titles: string[] = [];
  for (const rem of rems.slice(0, MAX)) {
    // Fold and cap like every other log label: a top-level code block would otherwise dump its
    // whole multi-line text into the Log's structure line.
    const raw = (await getRemTitle(plugin, rem, context)).replace(/\s+/g, ' ').trim() || '(untitled)';
    titles.push(`"${raw.length > LABEL_MAX ? `${raw.slice(0, LABEL_MAX - 1)}…` : raw}"`);
  }
  if (rems.length > MAX) titles.push(`… and ${rems.length - MAX} more`);
  return titles.join(', ');
}

/**
 * Convert the paper and write `Rem2Tex/Rem2Tex <timestamp>/{Paper, Log}` under the paper rem.
 * Phase A (finding the paper) throws typed errors for the command to toast — nothing is written.
 * Phase B (boundary blocks, body) never throws: a failure is recorded in the Log block and the
 * export rem is written with only that Log; the result says which happened.
 */
export async function runRem2TexConversion(
  plugin: RNPlugin,
  options?: Rem2TexRunOptions
): Promise<Rem2TexRunResult> {
  const log = new Rem2TexLog();
  const todoExportMode = options?.todoExportMode ?? 'all';

  // Phase A — find the paper.
  const focusedRem = options?.parentRem ?? (await getFocusedParentRem(plugin));
  const { paperRem, layout } = await resolvePaperRoot(plugin, focusedRem);

  const descendants = await paperRem.getDescendants();
  const context: Rem2TexConversionContext = {
    hierarchyRemIds: new Set([paperRem._id, ...descendants.map((rem) => rem._id)]),
    rootRemId: paperRem._id,
    todoExportMode,
    log,
    ignoredRemIds: await loadIgnoredRemIds(plugin),
    crossRefs: emptyCrossRefs(true),
  };

  const paperTitle = (await getRemTitle(plugin, paperRem, context)).trim() || '(untitled)';
  log.section('Setup');
  log.info(`Command: ${options?.commandLabel ?? 'Convert Paper to TeX'}`);
  log.info(`Todo mode: ${describeTodoMode(todoExportMode)}`);
  if (focusedRem._id === paperRem._id) {
    log.info(`Paper rem: "${paperTitle}"`);
  } else {
    const focusedTitle = (await getRemTitle(plugin, focusedRem, context)).trim() || '(untitled)';
    log.info(`Paper rem: "${paperTitle}" (command started on its child "${focusedTitle}")`);
  }

  log.section('Structure');
  const childCount =
    layout.ignoredBefore.length + layout.bodyRems.length + layout.ignoredAfter.length + 2;
  log.info(
    `Children of the paper rem: ${childCount}; "${REQUIRED_PREAMBLE_NAME}" is child ${layout.ignoredBefore.length + 1}, "${REQUIRED_END_NAME}" is child ${layout.ignoredBefore.length + layout.bodyRems.length + 2}`
  );
  // Two kinds of body rem are never converted: Rem2Tex's own earlier exports (§4.1, they sit between
  // Preamble and End whenever the folder was created before End) and anything tagged
  // `Rem2Tex-ignore`. Both are listed apart, so "Body rems" says exactly what was converted.
  // Membership is read straight off the set — `isIgnoredRem` would record a skip as a side effect.
  const isTaggedIgnored = (rem: Rem): boolean => context.ignoredRemIds?.has(rem._id) === true;
  const skippedBodyExports = layout.bodyRems.filter((rem) => isRem2TexOutputRem(rem));
  const skippedBodyTagged = layout.bodyRems.filter(
    (rem) => !isRem2TexOutputRem(rem) && isTaggedIgnored(rem)
  );
  const convertedBodyRems = layout.bodyRems.filter(
    (rem) => !isRem2TexOutputRem(rem) && !isTaggedIgnored(rem)
  );
  log.info(
    `Body rems (${convertedBodyRems.length}): ${await titlesForLog(plugin, convertedBodyRems, context)}`
  );
  if (skippedBodyExports.length > 0) {
    log.info(
      `Ignored inside the body — earlier Rem2Tex exports (${skippedBodyExports.length}): ${await titlesForLog(plugin, skippedBodyExports, context)}`
    );
  }
  if (skippedBodyTagged.length > 0) {
    log.info(
      `Ignored inside the body — tagged ${REM2TEX_IGNORE_TAG} (${skippedBodyTagged.length}): ${await titlesForLog(plugin, skippedBodyTagged, context)}`
    );
  }
  if (layout.ignoredBefore.length > 0) {
    log.info(
      `Ignored before ${REQUIRED_PREAMBLE_NAME} (${layout.ignoredBefore.length}): ${await titlesForLog(plugin, layout.ignoredBefore, context)}`
    );
  }
  if (layout.ignoredAfter.length > 0) {
    log.info(
      `Ignored after ${REQUIRED_END_NAME} (${layout.ignoredAfter.length}): ${await titlesForLog(plugin, layout.ignoredAfter, context)}`
    );
  }

  // Phase B — convert. Never throws; failures go into the log.
  let latex: string | undefined;
  let failure: unknown;
  try {
    log.section('Conversion');
    const preamble = await getBoundaryBlock(plugin, layout.preambleRem, REQUIRED_PREAMBLE_NAME, context);
    noteCrossReferences(layout.preambleRem, preamble, context);
    const meta = parsePreambleLatexMetadata(preamble);
    log.info(
      `${REQUIRED_PREAMBLE_NAME} block: ${preamble.split('\n').length} line(s)${meta.documentClass ? `, \\documentclass{${meta.documentClass}}` : ''}`
    );
    if (meta.title) log.info(`Title: ${meta.title}`);
    if (meta.author) log.info(`Author(s): ${meta.author}`);

    const endBlock = await getBoundaryBlock(plugin, layout.endRem, REQUIRED_END_NAME, context);
    noteCrossReferences(layout.endRem, endBlock, context);
    log.info(`${REQUIRED_END_NAME} block: ${endBlock.split('\n').length} line(s)`);

    const bodyLines: string[] = [];
    for (const bodyRem of layout.bodyRems) {
      try {
        await serializeNode(plugin, bodyRem, 0, bodyLines, context, undefined, undefined);
      } catch (error) {
        throw await enrichConversionErrorWithSourceRem(plugin, error, bodyRem, context);
      }
    }
    applyHeadingLabels(context);
    const body = bodyLines.join('\n').trim();
    log.info(
      `Body: ${body.split('\n').length} line(s) of LaTeX from ${convertedBodyRems.length} top-level rem(s)`
    );
    await reportCrossReferences(plugin, context);

    const outputLines = [preamble.trim(), '', body, '', endBlock.trim()].filter(
      (_line, index, lines) => !(index > 0 && lines[index - 1] === '' && lines[index] === '')
    );
    latex = outputLines.join('\n').trim();
  } catch (error) {
    failure = error;
  }

  const logText =
    failure !== undefined || latex === undefined
      ? log.toText({ status: 'failed', error: failure })
      : log.toText({ status: 'success', latexLineCount: latex.split('\n').length });
  const outputTitle = await createOutputRem(plugin, paperRem, latex, logText, log.startedAt);

  if (failure !== undefined || latex === undefined) {
    return {
      status: 'failed',
      outputTitle,
      warningCount: log.warnings.length,
      errorCode: isRem2TexConversionError(failure) ? failure.code : 'EXPORT_FAILED',
      errorHeadline: isRem2TexConversionError(failure) ? failure.headline : normalizeUnknownError(failure),
    };
  }
  return { status: 'success', outputTitle, warningCount: log.warnings.length };
}

/**
 * Serialize a single rem subtree (same rules as paper body conversion). Finished and unfinished
 * todos are always emitted as `% TODO …` comments. Writes a new export (titled rem + LaTeX code
 * child) under the source rem; prior `Rem2Tex paragraph …` exports are not re-included in output.
 */
export async function runParagraphToTexConversion(
  plugin: RNPlugin,
  options?: Rem2TexParagraphRunOptions
): Promise<string> {
  try {
    const paragraphRem = options?.paragraphRem ?? (await getFocusedParentRem(plugin));
    const descendants = await paragraphRem.getDescendants();
    const skipRemSubtreeIds = await collectParagraphExportSkipRemIds(paragraphRem);
    const context: Rem2TexConversionContext = {
      hierarchyRemIds: new Set([paragraphRem._id, ...descendants.map((r) => r._id)]),
      rootRemId: paragraphRem._id,
      todoExportMode: 'all',
      skipRemSubtreeIds,
      ignoredRemIds: await loadIgnoredRemIds(plugin),
      crossRefs: emptyCrossRefs(false),
    };

    const lines: string[] = [];
    try {
      await serializeNode(plugin, paragraphRem, 0, lines, context, undefined, undefined);
    } catch (error) {
      throw await enrichConversionErrorWithSourceRem(plugin, error, paragraphRem, context);
    }
    applyHeadingLabels(context);

    const latex = lines.join('\n').trim();
    if (!latex) {
      // Writing an empty code block and toasting success hides the reason (the focused rem is
      // Rem2Tex's own output, is ignore-tagged, or simply has nothing to export).
      const title = flattenRawTitleText(paragraphRem.text).trim() || '(untitled)';
      const reason = isRem2TexOutputRem(paragraphRem)
        ? `"${title}" is one of Rem2Tex's own export rems, which are never exported again.`
        : context.ignoredRemIds?.has(paragraphRem._id)
          ? `"${title}" carries the ${REM2TEX_IGNORE_TAG} tag, so it and its subtree are skipped.`
          : `"${title}" and its descendants produced no LaTeX (empty rem, or everything under it is skipped).`;
      throw new Rem2TexConversionError({
        code: 'NOTHING_TO_EXPORT',
        headline: 'Nothing to export',
        whatHappened: reason,
        sourceRemId: paragraphRem._id,
        sourceRemTitle: title,
        hints: [
          `Run the command on a rem with content; remove the ${REM2TEX_IGNORE_TAG} tag if you meant to export this one.`,
        ],
      });
    }
    return createParagraphLatexExport(plugin, paragraphRem, latex);
  } catch (error) {
    if (isRem2TexConversionError(error)) {
      throw error;
    }
    throw new Error(normalizeUnknownError(error));
  }
}

/* ------------------------------------------------------------------------------------------------
 * One entry point per phase, shared by the commands and the preview popup.
 *
 * `previewRem2TexConvert` writes NOTHING: it resolves the target, plans the pin rewrite and runs the
 * serialization once to collect warnings, so the popup can show what would change and what is wrong
 * before anything is committed. `runRem2TexConvert` then applies the pins (if asked) and delegates to
 * the existing export, which re-reads every rem — so what the export serialises is what the author
 * now sees in Remnote.
 * ---------------------------------------------------------------------------------------------- */

export type Rem2TexConvertKind = 'paper' | 'paragraph' | 'selection';

/** Session-storage key the command writes just before opening the conversion popup. */
export const REM2TEX_CONVERT_REQUEST_KEY = 'rem2tex-convert-request';
/** Widget file name — must match `src/widgets/rem2tex_convert.tsx`. */
export const REM2TEX_CONVERT_WIDGET = 'rem2tex_convert';
export type Rem2TexConvertRequest = {
  kind: Rem2TexConvertKind;
  selectedRemIds?: string[];
  /** The rem a preview already resolved (paper and paragraph); the popup converts exactly that one. */
  targetRemId?: string;
};

export type Rem2TexConvertIssue = {
  severity: 'error' | 'warning';
  /** The reason, on its own — the popup renders it as the issue's first line. */
  message: string;
  /** The rem it happened to, already quoted. */
  subject?: string;
  /** Outline path to that rem (segments already shortened). */
  path?: string;
  /** A short label introducing `quotes`. */
  quotesLabel?: string;
  /** Quoted content, each entry its own line. */
  quotes?: string[];
};

export type Rem2TexConvertPreview = {
  kind: Rem2TexConvertKind;
  /** What the export is about to run on, for the popup header. */
  targetTitle: string;
  todoExportMode: Rem2TexTodoExportMode;
  pinRows: Rem2TexPinRow[];
  /** Distinct works whose citekeys would be written. */
  pinKeys: string[];
  issues: Rem2TexConvertIssue[];
  /** True when the export cannot start at all — the popup shows the reason and offers no Convert. */
  blocked: boolean;
  /**
   * What this preview ran on, so the conversion can run on the SAME rems: the rem the focus chain
   * resolved (paper and paragraph) or the selected rems (selection). Unset when it was blocked first.
   */
  targetRemId?: string;
  selectedRemIds?: string[];
};

export type Rem2TexConvertOptions = {
  kind: Rem2TexConvertKind;
  todoExportMode?: Rem2TexTodoExportMode;
  /** Ids from the editor selection (the selection command); omitted elsewhere. */
  selectedRemIds?: string[];
  /** A preview's `targetRemId`: when set, the focus chain is not consulted at all. */
  targetRemId?: string;
};

/**
 * The rem a paper or paragraph conversion runs on. With `targetRemId` — the rem an earlier preview
 * resolved — it is that rem and nothing else: the popup previews one rem and must export the SAME
 * one, however long the author spends reading it. Resolving the focus chain again at Convert fell
 * through to the open document once the remembered caret had expired (120 s), and a Paragraph export
 * took that whole document instead (2026-11-24).
 */
async function resolveConvertTarget(plugin: RNPlugin, targetRemId?: string): Promise<Rem> {
  if (!targetRemId) return getFocusedParentRem(plugin);
  const rem = await plugin.rem.findOne(targetRemId);
  if (rem) return rem;
  throw new Rem2TexConversionError({
    code: 'INACCESSIBLE_REM',
    headline: 'The rem you previewed is gone',
    whatHappened: 'The rem this conversion was previewed on no longer exists, so nothing was written.',
    hints: ['Close this window, click into the rem you want to export, and run the command again.'],
  });
}

/** Roots the export will walk, plus the context it will use. Throws the same typed errors it does. */
async function resolveConvertScope(
  plugin: RNPlugin,
  options: Rem2TexConvertOptions,
  log: Rem2TexLog
): Promise<{
  roots: Rem[];
  context: Rem2TexConversionContext;
  targetTitle: string;
  outputParent: Rem;
  /** Paper and paragraph: the rem the target was resolved from. Selection: unset. */
  focused?: Rem;
  /** Paper only: where Preamble and End are. */
  layout?: PaperLayout;
  /** Selection only: the selected rems, as resolved. */
  selectedRemIds?: string[];
}> {
  const todoExportMode = options.todoExportMode ?? 'all';
  const ignoredRemIds = await loadIgnoredRemIds(plugin);

  if (options.kind === 'paper') {
    const focused = await resolveConvertTarget(plugin, options.targetRemId);
    const { paperRem, layout } = await resolvePaperRoot(plugin, focused);
    const descendants = await paperRem.getDescendants();
    return {
      focused,
      layout,
      roots: layout.bodyRems,
      context: {
        hierarchyRemIds: new Set([paperRem._id, ...descendants.map((r) => r._id)]),
        rootRemId: paperRem._id,
        todoExportMode,
        log,
        ignoredRemIds,
        crossRefs: emptyCrossRefs(true),
      },
      targetTitle: (await getRemTitle(plugin, paperRem)).trim() || '(untitled)',
      outputParent: paperRem,
    };
  }

  if (options.kind === 'paragraph') {
    const target = await resolveConvertTarget(plugin, options.targetRemId);
    const descendants = await target.getDescendants();
    return {
      focused: target,
      roots: [target],
      context: {
        hierarchyRemIds: new Set([target._id, ...descendants.map((r) => r._id)]),
        rootRemId: target._id,
        todoExportMode: 'all',
        skipRemSubtreeIds: await collectParagraphExportSkipRemIds(target),
        log,
        ignoredRemIds,
        crossRefs: emptyCrossRefs(false),
      },
      targetTitle: (await getRemTitle(plugin, target)).trim() || '(untitled)',
      outputParent: target,
    };
  }

  const selected = await resolveSelectionRems(plugin, options.selectedRemIds);
  const anchors = await normalizeSelectionRems(plugin, selected);
  if (anchors.length === 0) {
    throw new Rem2TexConversionError({
      code: 'NOTHING_TO_EXPORT',
      headline: 'Nothing to export',
      whatHappened: 'No rem was selected or focused.',
      hints: ['Select one or more rems (or click into one), then run the command again.'],
    });
  }
  const hierarchyRemIds = new Set<string>();
  const skipRemSubtreeIds = new Set<string>();
  for (const anchor of anchors) {
    hierarchyRemIds.add(anchor._id);
    for (const d of await anchor.getDescendants()) hierarchyRemIds.add(d._id);
    for (const id of await collectParagraphExportSkipRemIds(anchor)) skipRemSubtreeIds.add(id);
  }
  const titles = await Promise.all(anchors.slice(0, 3).map(async (a) => (await getRemTitle(plugin, a)).trim() || '(untitled)'));
  return {
    selectedRemIds: selected.map((rem) => rem._id),
    roots: anchors,
    context: {
      hierarchyRemIds,
      rootRemId: anchors[0]._id,
      todoExportMode: 'all',
      skipRemSubtreeIds,
      log,
      ignoredRemIds,
      crossRefs: emptyCrossRefs(false),
    },
    targetTitle: anchors.length === 1 ? titles[0] : `${anchors.length} rems (${titles.join(', ')}${anchors.length > 3 ? ', …' : ''})`,
    outputParent: anchors[0],
  };
}

/** Plan everything, write nothing. Safe to call from a command before deciding whether to show UI. */
export async function previewRem2TexConvert(
  plugin: RNPlugin,
  options: Rem2TexConvertOptions
): Promise<Rem2TexConvertPreview> {
  const todoExportMode = options.todoExportMode ?? 'all';
  const log = new Rem2TexLog();
  const issues: Rem2TexConvertIssue[] = [];
  const empty: Rem2TexConvertPreview = {
    kind: options.kind,
    targetTitle: '',
    todoExportMode,
    pinRows: [],
    pinKeys: [],
    issues,
    blocked: true,
  };

  let scope;
  try {
    scope = await resolveConvertScope(plugin, options, log);
  } catch (error) {
    issues.push({ severity: 'error', message: describeConvertError(error) });
    return empty;
  }

  // Serialize once to surface the warnings the exporter would record (an image rem with no figure
  // block, a skipped todo taking prose with it, plain text dropped under a boundary rem).
  try {
    const layout = scope.layout;
    if (options.kind === 'paper' && layout) {
      const preamble = await getBoundaryBlock(plugin, layout.preambleRem, REQUIRED_PREAMBLE_NAME, scope.context);
      noteCrossReferences(layout.preambleRem, preamble, scope.context);
      const endBlock = await getBoundaryBlock(plugin, layout.endRem, REQUIRED_END_NAME, scope.context);
      noteCrossReferences(layout.endRem, endBlock, scope.context);
    }
    const lines: string[] = [];
    for (const root of scope.roots) await serializeNode(plugin, root, 0, lines, scope.context, undefined, undefined);
    applyHeadingLabels(scope.context);
    await reportCrossReferences(plugin, scope.context);
    if (lines.join('\n').trim().length === 0) {
      issues.push({ severity: 'error', message: 'Nothing to export — this produced no LaTeX at all.' });
    }
  } catch (error) {
    issues.push({ severity: 'error', message: describeConvertError(error) });
  }
  for (const warning of log.warnings) {
    issues.push({
      severity: 'warning',
      message: warning.reason,
      subject: warning.subject,
      path: warning.path,
      quotesLabel: warning.quotesLabel,
      quotes: warning.quotes,
    });
  }

  const plan = await planCitekeyRewrite(plugin, scope.roots, scope.context);
  return {
    kind: options.kind,
    targetTitle: scope.targetTitle,
    todoExportMode,
    pinRows: plan.rows,
    pinKeys: plan.keys,
    issues,
    blocked: issues.some((i) => i.severity === 'error'),
    targetRemId: scope.focused?._id,
    selectedRemIds: scope.selectedRemIds,
  };
}

/** One readable sentence for any error, typed or not. */
export function describeConvertError(error: unknown): string {
  if (isRem2TexConversionError(error)) {
    const where = error.sourceRemTitle ? ` (at rem “${error.sourceRemTitle}”)` : '';
    return `${error.headline}. ${error.whatHappened}${where}`;
  }
  return normalizeUnknownError(error);
}

export type Rem2TexConvertResult = {
  kind: Rem2TexConvertKind;
  outputTitle: string;
  /**
   * Whether the EXPORT succeeded. A failed paper conversion still writes an export rem (Log only),
   * so `outputTitle` is set either way — without this the caller cannot tell the two apart and
   * would report a failure as a success.
   */
  status: 'success' | 'failed';
  errorCode?: string;
  errorHeadline?: string;
  /** Citekey rewrite outcome; all zero when the author declined it. */
  pinsWritten: number;
  pinsSkipped: number;
  pinsFailed: number;
  recordTitle?: string;
  /** Paper exports only. */
  warningCount: number;
  citationCount?: number;
  missingMetadataCount?: number;
};

/**
 * Apply the citekey rewrite (when asked) and then run the export. The export re-reads every rem, so
 * it serialises exactly what the author now sees — `setText` does not update the objects we hold.
 */
export async function runRem2TexConvert(
  plugin: RNPlugin,
  options: Rem2TexConvertOptions & { pinRows?: Rem2TexPinRow[] }
): Promise<Rem2TexConvertResult> {
  const startedAt = new Date();
  let pinsWritten = 0;
  let pinsSkipped = 0;
  let pinsFailed = 0;
  let recordTitle: string | undefined;

  // Resolve the target ONCE, so the citekey writes, their record and the export all land on the same
  // rem — and, given a preview's `targetRemId`, on the rem that preview showed.
  const target = options.kind === 'selection' ? undefined : await resolveConvertTarget(plugin, options.targetRemId);
  const resolved: Rem2TexConvertOptions = { ...options, targetRemId: target?._id };

  if (options.pinRows && options.pinRows.length > 0) {
    const log = new Rem2TexLog();
    const scope = await resolveConvertScope(plugin, resolved, log);
    const applied = await applyCitekeyRewrite(plugin, options.pinRows);
    pinsWritten = applied.applied.length;
    pinsSkipped = applied.skipped.length;
    pinsFailed = applied.failed.length;
    recordTitle = await writeCitekeyRewriteRecord(plugin, scope.outputParent, applied.applied, startedAt);
  }

  if (options.kind === 'paper') {
    const result = await runRem2TexConversion(plugin, {
      parentRem: target,
      todoExportMode: options.todoExportMode ?? 'all',
      commandLabel: 'Convert Paper to TeX',
    });
    return {
      kind: 'paper',
      outputTitle: result.outputTitle,
      status: result.status,
      errorCode: result.errorCode,
      errorHeadline: result.errorHeadline,
      pinsWritten,
      pinsSkipped,
      pinsFailed,
      recordTitle,
      warningCount: result.warningCount,
    };
  }

  if (options.kind === 'paragraph') {
    const outputTitle = await runParagraphToTexConversion(plugin, { paragraphRem: target });
    // This one throws on failure, so getting here IS the success case.
    return { kind: 'paragraph', outputTitle, status: 'success', pinsWritten, pinsSkipped, pinsFailed, recordTitle, warningCount: 0 };
  }

  const result = await runSelectionToTexConversion(plugin, { selectedRemIds: options.selectedRemIds });
  return {
    kind: 'selection',
    outputTitle: result.outputTitle,
    status: 'success', // also throws on failure
    pinsWritten,
    pinsSkipped,
    pinsFailed,
    recordTitle,
    warningCount: 0,
    citationCount: result.citationCount,
    missingMetadataCount: result.missingMetadataCount,
  };
}
