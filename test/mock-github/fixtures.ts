// Test-only. Fixtures for the mock GitHub, in GitHub's own wire shapes (what the catalog's queries and REST paths return).
// Never imported by src/, worker/, vault/ or shared/.
import { encodeAnchorComment, encodeProposalComment, type AnchorMeta, type ProposalMeta } from '../../shared/metadata.ts';
import { MOCK_VIEWER } from './app.ts';
import { solidPng } from './image-fixtures.ts';
import {
  corpusBaseComments, corpusComments, corpusDocuments, corpusPaths, corpusText, corpusTitles, XSS_BASE_DOCUMENT, XSS_BASE_THREAD, XSS_COMMENT_FILE,
  XSS_COMMENT_TEXT, XSS_DOCUMENTS, XSS_REPO, xssBasePrNumber,
} from './xss-corpus.ts';

export const HEAD_OID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
export const BASE_OID = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
export const IMAGE_SHA = '9'.repeat(40);
/** A 1x1 transparent PNG. */
export const IMAGE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export const IMAGE_PR = { owner: 'acme', repo: 'image-docs', number: 1 };
export const IMAGE_DOCS = { formats: 'docs/images.md', cap: 'docs/image-cap.md', bomb: 'docs/image-bomb.md', wide: 'docs/image-wide.md' };
export const MAPPED_IMAGE = 'https://images.example.invalid/mapped.png';
export const UNMAPPED_IMAGE = 'https://images.example.invalid/unmapped.png';
export const CAMO_IMAGE = 'https://camo.githubusercontent.com/e2e-image';
export const BOMB_SHA = '8'.repeat(40);

const IMAGE_MD = [
  '![Relative PNG](assets/pixel.png)',
  '![Relative SVG](assets/diagram.svg)',
  `![Mapped external](${MAPPED_IMAGE})`,
  `![Unmapped external](${UNMAPPED_IMAGE})`,
  '![Escaping path](../../outside.png)',
  '<p align="center"><img alt="Centered logo" src="assets/pixel.png" width="48" height="48"></p>',
  '<div><picture><source media="(prefers-color-scheme: dark)" srcset="assets/dark.png 1x, assets/ignored.png 2x"><source media="(prefers-color-scheme: light)" srcset="assets/light.png 1x, assets/ignored.png 2x"><img alt="Responsive logo" src="assets/pixel.png" width="48" height="48"></picture></div>',
  '<p><img alt="Missing preview image" src="assets/missing.png" width="48" height="48"></p>',
].join('\n\n') + '\n';

/** F-21: a 3,000 px wide screenshot (in Markdown and in a preview) and an SVG that declares 60,000 px; F-44: an animated SVG. */
const IMAGE_WIDE_MD = [
  '![Wide screenshot](assets/wide.png)',
  '![Huge drawing](assets/huge.svg)',
  '<p><img alt="Wide preview image" src="assets/wide.png"></p>',
  '![Animated drawing](assets/animated.svg)',
].join('\n\n') + '\n';

const IMAGE_CAP_MD = Array.from({ length: 201 }, (_, i) => {
  const name = i === 199 ? 'last-allowed.png' : i === 200 ? 'over-cap.png' : 'pixel.png';
  return `Before ![Slot ${i + 1}](assets/${name}) after.\n\n`;
}).join('');

type ImageBlob = { path: string; sha: string; size: number; base64: string };
let imageBlobs: Promise<ImageBlob[]> | undefined;

/** The image PR's tree and git blobs share these bytes and sizes. Generate the compressed PNGs once on demand. */
export function fixtureImageBlobs(): Promise<ImageBlob[]> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="7" onload="void(0)"><script>void(0)</script><rect width="5" height="7"/></svg>';
  const hugeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="60000" height="60000"><rect width="60000" height="60000" fill="#0969da"/></svg>';
  const animatedSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><style>.spin{fill:#cf222e;animation:spin 16ms infinite linear}'
    + '@keyframes spin{to{transform:rotate(360deg)}}</style><rect class="spin" width="40" height="40">'
    + '<animate attributeName="x" values="0;9" dur="16ms" repeatCount="indefinite"/></rect></svg>';
  const assets = [
    { name: 'pixel.png', sha: '1'.repeat(40), bytes: () => solidPng(2, 3) },
    { name: 'diagram.svg', sha: '2'.repeat(40), bytes: () => new TextEncoder().encode(svg) },
    { name: 'light.png', sha: '3'.repeat(40), bytes: () => solidPng(3, 2) },
    { name: 'dark.png', sha: '4'.repeat(40), bytes: () => solidPng(4, 2) },
    { name: 'last-allowed.png', sha: '5'.repeat(40), bytes: () => solidPng(5, 2) },
    { name: 'over-cap.png', sha: '6'.repeat(40), bytes: () => solidPng(6, 2) },
    { name: 'large.png', sha: BOMB_SHA, bytes: () => solidPng(8192, 4097) },
    { name: 'wide.png', sha: '9'.repeat(40), bytes: () => solidPng(3000, 40) },
    { name: 'huge.svg', sha: 'a1'.repeat(20), bytes: () => new TextEncoder().encode(hugeSvg) },
    { name: 'animated.svg', sha: 'a2'.repeat(20), bytes: () => new TextEncoder().encode(animatedSvg) },
  ];
  return imageBlobs ??= Promise.all(assets.map(async ({ name, sha, bytes }) => {
    const data = Buffer.from(await bytes());
    return { path: `docs/assets/${name}`, sha, size: data.length, base64: data.toString('base64') };
  }));
}

export type FixtureComment = {
  id: string; author: { login: string; avatarUrl: string } | null; authorAssociation: string; body: string; bodyHTML: string;
  createdAt: string; updatedAt: string; state: 'PENDING' | 'SUBMITTED'; editor: { login: string } | null;
  /** GitHub's number for the comment (a string, as GitHub sends a BigInt). */
  fullDatabaseId: string;
};
export type FixtureThread = {
  id: string; path: string; subjectType: 'LINE' | 'FILE'; line: number | null; startLine: number | null; originalLine: number | null;
  diffSide: 'LEFT' | 'RIGHT'; startDiffSide: 'LEFT' | 'RIGHT' | null;
  isResolved: boolean; isOutdated: boolean; viewerCanResolve: boolean; viewerCanUnresolve: boolean; viewerCanReply: boolean;
  comments: FixtureComment[];
};
export type FixtureFile = {
  filename: string; previous_filename?: string; status: 'added' | 'modified' | 'removed' | 'renamed'; sha: string;
  additions: number; deletions: number; patch?: string;
  /** The file at the head commit; absent for removed files. */
  content?: string;
};
export type FixturePr = {
  owner: string; repo: string; number: number; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean; locked: boolean; isArchived: boolean; headRefDeleted: boolean; isCrossRepository: boolean;
  viewerDidAuthor: boolean; author: string; isPrivate: boolean;
  /** What the viewer's key (or sign-in, where the app is installed) may do. */
  viewerPermission: 'ADMIN' | 'MAINTAIN' | 'WRITE' | 'TRIAGE' | 'READ'; viewerCanEditFiles: boolean;
  files: FixtureFile[]; threads: FixtureThread[];
  pendingReview: { id: string; commitOid: string } | null;
};

/** The comparison from a fixture PR's base to its original head, in GitHub's wire shape. */
export function fixtureComparison(pr: FixturePr) {
  return {
    commits: [{ sha: HEAD_OID, author: { login: pr.author }, commit: { message: pr.title } }],
    files: pr.files.map(({ filename, status }) => ({ filename, status })),
  };
}

// ---------- files ----------

/** CRLF on purpose: the repo must not normalise this away, so the line endings are spelled out. */
export const GUIDE_MD = [
  '# Contributor guide',
  '',
  'Welcome to the project. This guide explains how to contribute.',
  '',
  '## Setup',
  '',
  '1. Install the tools.',
  '2. Run the tests.',
  '',
  '## Review',
  '',
  'Every change gets a review before it merges.',
  '',
  'First-time contributors are welcome.',
  '',
].join('\r\n');

const LONG_1 =
  'This paragraph is one very long line that goes on and on, the way a language model writes: it never wraps, it keeps adding clauses, ' +
  'and a reviewer who wants to comment on one phrase in the middle of it has to be able to select exactly that phrase and no other. ' +
  'It carries on for several hundred characters so that anything that lays out comments by line has to cope with many of them landing on one line.';
const LONG_2 =
  'A second long paragraph follows the diagram and the raw HTML block below it, again on a single line, so that the line numbers a comment uses ' +
  'stay far apart from the number of rendered blocks, and the renderer cannot get away with counting paragraphs instead of lines of the file itself.';

export const SPEC_MD = [
  '---',
  'title: Review spec',
  'status: draft',
  '---',
  '',
  '# Review spec',
  '',
  LONG_1,
  '',
  '> [!NOTE]',
  '> Comments stay on GitHub.',
  '',
  '```mermaid',
  'graph TD',
  '  A[Open PR] --> B[Review]',
  '```',
  '',
  '<div class="callout" onclick="alert(1)">Raw <b>HTML</b> block</div>',
  '',
  LONG_2,
  '',
  '| Name | Role |',
  '| ---- | ---- |',
  '| Ada | Author |',
  '| Lin | Reviewer |',
  '',
  '```js',
  'const answer = 42; // highlighted',
  '```',
  '',
  'See [the guide](guide.md), [an outside page](https://example.com/page), [jump](#review-spec) and [a bad link](javascript:alert(1)).',
  '',
  '![A picture](https://images.example.invalid/pic.png)',
  '',
].join('\n');

const OLD_PATCH = '@@ -1,2 +0,0 @@\n-# Old doc\n-This file was removed.';
const GUIDE_PATCH = '@@ -1,3 +1,14 @@\n # Contributor guide\n+\n+Welcome to the project.';
const APP_PATCH = '@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;';
const lines = (s: string) => s.split(/\r?\n/).length;

const GUIDE_SHA = '1111111111111111111111111111111111111111';
const SPEC_SHA = '2222222222222222222222222222222222222222';
const OLD_SHA = '3333333333333333333333333333333333333333';
const APP_SHA = '4444444444444444444444444444444444444444';

const guideFile = (): FixtureFile => ({ filename: 'docs/guide.md', status: 'modified', sha: GUIDE_SHA, additions: 11, deletions: 0, patch: GUIDE_PATCH, content: GUIDE_MD });
const specFile = (): FixtureFile => ({ filename: 'docs/spec.md', status: 'added', sha: SPEC_SHA, additions: lines(SPEC_MD), deletions: 0, patch: '@@ -0,0 +1,3 @@\n+---\n+title: Review spec\n+status: draft', content: SPEC_MD });
const oldFile = (): FixtureFile => ({ filename: 'docs/old.md', status: 'removed', sha: OLD_SHA, additions: 0, deletions: 2, patch: OLD_PATCH });
const appFile = (): FixtureFile => ({ filename: 'src/app.ts', status: 'modified', sha: APP_SHA, additions: 1, deletions: 0, patch: APP_PATCH, content: 'export const a = 1;\nexport const b = 2;\n' });
const imageDoc = (filename: string, content: string, sha: string): FixtureFile => ({
  filename, content, sha: sha.repeat(40), status: 'added', additions: lines(content), deletions: 0,
});

// ---------- threads ----------

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const person = (login: string) => ({ login, avatarUrl: `https://example.invalid/${login}.png` });

let commentSeq = 0;
function comment(o: { author?: string | null; assoc?: string; body: string; state?: 'PENDING' | 'SUBMITTED'; at?: string; editor?: string }): FixtureComment {
  const at = o.at ?? '2026-12-01T10:00:00Z';
  return {
    id: `PRRC_${++commentSeq}`, author: o.author === null ? null : person(o.author ?? 'reviewer-a'), authorAssociation: o.assoc ?? 'COLLABORATOR',
    body: o.body, bodyHTML: `<p>${escapeHtml(o.body)}</p>`, createdAt: at, updatedAt: at, state: o.state ?? 'SUBMITTED',
    editor: o.editor ? { login: o.editor } : null, fullDatabaseId: String(4_900_000_000 + commentSeq),
  };
}
function thread(id: string, path: string, o: Partial<Omit<FixtureThread, 'id' | 'path' | 'comments'>> & { comments: FixtureComment[] }): FixtureThread {
  return {
    id, path, subjectType: 'LINE', line: 1, startLine: null, originalLine: null, isResolved: false, isOutdated: false,
    diffSide: 'RIGHT', startDiffSide: null,
    viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, ...o,
  };
}

const anchor = (line: number, exact: string, prefix: string, suffix: string): AnchorMeta => ({ v: 1, path: 'docs/spec.md', line, blobSha: SPEC_SHA, quote: { exact, prefix, suffix } });
const proposal: ProposalMeta = { v: 1, path: 'docs/spec.md', startLine: 6, endLine: 6, blobSha: SPEC_SHA, original: '# Review spec', replacement: '# Review specification' };

function mainThreads(): FixtureThread[] {
  const okProposal = encodeProposalComment('Rename the heading.', proposal);
  // Same metadata, but the visible diff no longer says what the metadata would produce: "inconsistent".
  const badProposal = okProposal.replace('+# Review specification', '+# Something else entirely');
  return [
    thread('PRRT_line', 'docs/guide.md', { line: 3, originalLine: 3, comments: [comment({ assoc: 'MEMBER', body: 'Could this say who the guide is for?' })] }),
    thread('PRRT_multi', 'docs/guide.md', {
      startLine: 5, line: 7, originalLine: 7,
      comments: [comment({ body: 'These steps need a note about versions.' }), comment({ author: 'writer-a', assoc: 'AUTHOR', body: 'Good point, adding it.' })],
    }),
    thread('PRRT_anchor', 'docs/spec.md', {
      line: 8, originalLine: 8,
      comments: [
        comment({ body: encodeAnchorComment('Is this the right word?', anchor(8, 'one very long line', 'This paragraph is ', ' that goes on'), { visibleQuote: true }) }),
        comment({ author: 'writer-a', assoc: 'AUTHOR', body: 'Yes, that is what we mean.' }),
      ],
    }),
    thread('PRRT_file_anchor', 'docs/spec.md', {
      subjectType: 'FILE', line: null,
      comments: [comment({ body: encodeAnchorComment('Whole-file note tied to a phrase.', anchor(8, 'never wraps', 'a language model writes: it ', ', it keeps'), { visibleQuote: false }) })],
    }),
    thread('PRRT_file_plain', 'docs/guide.md', { subjectType: 'FILE', line: null, comments: [comment({ body: 'Overall this reads well.' })] }),
    thread('PRRT_outdated', 'docs/guide.md', { line: null, originalLine: 9, isOutdated: true, comments: [comment({ body: 'This line moved in a later commit.' })] }),
    thread('PRRT_resolved', 'docs/spec.md', {
      line: 11, originalLine: 11, isResolved: true, comments: [comment({ body: 'Say "stays on GitHub" more clearly.' })],
    }),
    thread('PRRT_draft', 'docs/spec.md', {
      line: 20, originalLine: 20, comments: [comment({ author: MOCK_VIEWER.login, assoc: 'COLLABORATOR', body: 'My unsent thought.', state: 'PENDING' })],
    }),
    thread('PRRT_proposal_ok', 'docs/spec.md', { subjectType: 'FILE', line: null, comments: [comment({ body: okProposal })] }),
    thread('PRRT_proposal_bad', 'docs/spec.md', { subjectType: 'FILE', line: null, comments: [comment({ body: badProposal })] }),
    thread('PRRT_first_timer', 'docs/guide.md', {
      line: 14, originalLine: 14, comments: [comment({ author: 'newcomer-1', assoc: 'FIRST_TIME_CONTRIBUTOR', body: 'Is there a chat room I can join?' })],
    }),
  ];
}

// ---------- pull requests ----------

const MAIN: FixturePr = {
  owner: 'acme', repo: 'docs', number: 1, title: 'Rewrite the contributor guide', state: 'OPEN', isDraft: false, locked: false, isArchived: false,
  headRefDeleted: false, isCrossRepository: false, viewerDidAuthor: false, author: 'writer-a', isPrivate: true,
  viewerPermission: 'WRITE', viewerCanEditFiles: true,
  files: [guideFile(), specFile(), oldFile(), appFile()], threads: mainThreads(),
  pendingReview: { id: 'PRR_pending', commitOid: HEAD_OID },
};

const base = (o: Partial<FixturePr> & Pick<FixturePr, 'owner' | 'repo' | 'number' | 'title' | 'files'>): FixturePr => ({
  state: 'OPEN', isDraft: false, locked: false, isArchived: false, headRefDeleted: false, isCrossRepository: false, viewerDidAuthor: false,
  author: 'writer-a', isPrivate: true, viewerPermission: 'WRITE', viewerCanEditFiles: true, threads: [], pendingReview: null, ...o,
});

/** Built only for the corpus repo. Every displayed comment has a stable text marker, including earlier replies. */
export function fixtureXssPrs(): FixturePr[] {
  const ordinary = '# Corpus document\n\n' + XSS_COMMENT_TEXT + '\n';
  const file = (filename: string, content = ordinary): FixtureFile => imageDoc(filename, content, 'a');
  const comments = corpusComments();
  const documents = corpusDocuments();
  const titles = corpusTitles();
  return [
    base({ ...XSS_REPO, number: 1, title: 'Document corpus', files: [
      ...XSS_DOCUMENTS.map(({ path }, i) => file(path, documents[i])),
      file(XSS_BASE_DOCUMENT.path, corpusText('base.md')),
    ] }),
    base({ ...XSS_REPO, number: 2, title: 'Comment corpus', files: [file(XSS_COMMENT_FILE)], threads: comments.map((_, i) =>
      thread(`PRRT_xss_${i}`, XSS_COMMENT_FILE, { line: 3, comments: Array.from({ length: 5 }, (_, j) => {
        const body = `Corpus comment ${i + 1}.${j + 1}`;
        return {
          ...comment({ author: null, body }), id: `PRRC_xss_${i}_${j}`,
          bodyHTML: `<p>${body}</p>${comments[(i + j) % comments.length]!.html}`,
        };
      }) })),
    }),
    ...titles.map(({ title }, i) => base({ ...XSS_REPO, number: i + 3, title, files: [file('docs/title.md')] })),
    base({ ...XSS_REPO, number: titles.length + 3, title: 'Path corpus', files: corpusPaths().map(({ path }) => file(path)) }),
    base({ ...XSS_REPO, number: xssBasePrNumber(), title: 'Base comment corpus', files: [file(XSS_COMMENT_FILE)], threads: [
      thread(XSS_BASE_THREAD, XSS_COMMENT_FILE, { line: 3, comments: corpusBaseComments().map(({ html }, j) => {
        const body = `Base comment ${j + 1}`;
        return { ...comment({ author: null, body }), id: `PRRC_xss_base_${j}`, bodyHTML: `<p>${body}</p>${html}` };
      }) }),
    ] }),
  ];
}

export const COMMENT_PR = { owner: 'acme', repo: 'comment-docs', number: 1 };
export const COMMENT_FILE = 'docs/spec.md';
export const COMMENT_THREAD = 'PRRT_comment_docs';
const COMMENTING = base({
  ...COMMENT_PR, title: 'Update the review checklist',
  files: [{
    filename: COMMENT_FILE, status: 'modified', sha: '5'.repeat(40), additions: 1, deletions: 1,
    content: [
      '# Review spec',
      '',
      'The review starts with the published overview.',
      '',
      'Read the guide before reviewing.',
      '',
      'The checklist now has a second step.',
      '',
      'Check the remaining details before merging.',
      '',
    ].join('\n'),
    patch: [
      '@@ -4,6 +4,6 @@',
      ' ',
      ' Read the guide before reviewing.',
      ' ',
      '-The checklist has one step.',
      '+The checklist now has a second step.',
      ' ',
      ' Check the remaining details before merging.',
    ].join('\n'),
  }],
  threads: [thread(COMMENT_THREAD, COMMENT_FILE, {
    line: 9, originalLine: 9, comments: [comment({ body: 'Could you clarify the remaining details?' })],
  })],
});

// The submit spec's own PRs (the suite runs two workers against one mock, so no other spec opens these).
export const SUBMIT_FILE = 'docs/review.md';
export const SUBMIT_THREAD = 'PRRT_submit_docs';
/** One Markdown file and one open thread: moved heads, discarding, resolving. */
export const SUBMIT_PR = { owner: 'acme', repo: 'submit-docs', number: 1 };
/** One Markdown file and src/app.ts: Approve has a file the reviewer has not reviewed here. */
export const SUBMIT_APP_PR = { owner: 'acme', repo: 'submit-docs', number: 2 };
/** The signed-in test user opened this one. */
export const SUBMIT_AUTHOR_PR = { owner: 'acme', repo: 'submit-docs', number: 3 };

const submitFile = (): FixtureFile => ({
  filename: SUBMIT_FILE, status: 'modified', sha: '6'.repeat(40), additions: 1, deletions: 0,
  content: ['# Release notes', '', 'The notes list every change.', '', 'Check the upgrade steps.', ''].join('\n'),
  patch: ['@@ -2,3 +2,4 @@', ' ', '+The notes list every change.', ' ', ' Check the upgrade steps.'].join('\n'),
});
const submitThread = () => thread(SUBMIT_THREAD, SUBMIT_FILE, {
  line: 3, originalLine: 3, comments: [comment({ body: 'Should the notes mention the upgrade?' })],
});

// The live-updates spec's own PR (no other spec opens it): one Markdown file and one open thread.
export const LIVE_FILE = 'docs/live.md';
export const LIVE_THREAD = 'PRRT_live_docs';
export const LIVE_PR = { owner: 'acme', repo: 'live-docs', number: 1 };

const liveFile = (): FixtureFile => ({
  filename: LIVE_FILE, status: 'modified', sha: '7'.repeat(40), additions: 1, deletions: 0,
  content: ['# Status page', '', 'The status page shows the latest build.', '', 'Check it before you ship.', ''].join('\n'),
  patch: ['@@ -2,3 +2,4 @@', ' ', '+The status page shows the latest build.', ' ', ' Check it before you ship.'].join('\n'),
});
const liveThread = () => thread(LIVE_THREAD, LIVE_FILE, {
  line: 3, originalLine: 3, comments: [comment({ body: 'Should this name the build number?' })],
});

// The M1 end-to-end flow's own PR (m1-flow.spec.ts; no other spec opens it). Two Markdown files with patches, so both
// count as reviewed once opened; spec.md has a diagram, a repository image (the PR adds it, so its blob resolves) and an
// external image the mock's renderMarkdown does not map (a placeholder); one open thread; and src/app.ts plus the image,
// which Approve lists as not reviewed here.
export const M1_PR = { owner: 'acme', repo: 'm1-docs', number: 1 };
export const M1_SPEC = 'docs/spec.md';
export const M1_GUIDE = 'docs/guide.md';
export const M1_IMAGE = 'docs/assets/pixel.png';
export const M1_THREAD = 'PRRT_m1_docs';
export const M1_EXTERNAL_IMAGE = 'https://images.example.invalid/m1-outside.png';
/** spec.md line 3: outside the patch. */
export const M1_OUTSIDE_PHRASE = 'overview stays the same';
/** spec.md line 5: a line this PR changed. */
export const M1_PATCHED_PHRASE = 'approval step';

const M1_SPEC_MD = [
  '# Review flow spec', // 1
  '', // 2
  'This overview stays the same in this pull request.', // 3
  '', // 4
  'The flow now ends with an approval step.', // 5
  '', // 6
  '```mermaid', // 7
  'flowchart TD', // 8
  '  A[Open] --> B[Approve]', // 9
  '```', // 10
  '', // 11
  '![Flow chart](assets/pixel.png)', // 12
  '', // 13
  `![Outside picture](${M1_EXTERNAL_IMAGE})`, // 14
  '', // 15
  'Reviewers sign off at the end.', // 16
  '',
].join('\n');
const M1_SPEC_PATCH = [
  '@@ -5,2 +5,12 @@',
  '-The flow ends with a review.',
  ...M1_SPEC_MD.split('\n').slice(4, 15).map((line) => `+${line}`),
  ' Reviewers sign off at the end.',
].join('\n');
const M1_GUIDE_MD = ['# Reviewer guide', '', 'Open each file before you approve.', ''].join('\n');

const m1Files = (): FixtureFile[] => [
  { filename: M1_GUIDE, status: 'added', sha: 'd'.repeat(40), additions: 3, deletions: 0, content: M1_GUIDE_MD,
    patch: '@@ -0,0 +1,3 @@\n+# Reviewer guide\n+\n+Open each file before you approve.' },
  { filename: M1_SPEC, status: 'modified', sha: 'e'.repeat(40), additions: 11, deletions: 1, content: M1_SPEC_MD, patch: M1_SPEC_PATCH },
  // The mock serves IMAGE_SHA's blob (a 1x1 PNG) for any repository.
  { filename: M1_IMAGE, status: 'added', sha: IMAGE_SHA, additions: 0, deletions: 0 },
  appFile(),
];
/**
 * One copy of the M1 PR per browser project (`acme/m1-docs#1` chromium, `#2` firefox, `#3` webkit), identical in content
 * with independent thread state, so projects running at once (one shared mock in GitHub mode) never touch each other's.
 */
export const M1_PROJECT_NUMBERS: Readonly<Record<string, number>> = { chromium: 1, firefox: 2, webkit: 3 };
/** `--repeat-each` runs repeats side by side (fullyParallel), so each of the first three repeats has its own copies too. */
export const M1_REPEAT_COPIES = 3;
/** The copy one run uses: its project's, shifted by 3 for each repeat (1–3, 4–6, 7–9). Never wraps: a repeat without a copy of its own fails. */
export function m1Number(project: string, repeatEachIndex = 0): number {
  const base = M1_PROJECT_NUMBERS[project];
  if (base === undefined) throw new Error(`No M1 pull request for the "${project}" project`);
  if (!Number.isInteger(repeatEachIndex) || repeatEachIndex < 0 || repeatEachIndex >= M1_REPEAT_COPIES) {
    throw new Error(`The M1 flow supports at most ${M1_REPEAT_COPIES} repeats (--repeat-each ${M1_REPEAT_COPIES}); repeat ${repeatEachIndex + 1} has no pull request of its own`);
  }
  return base + Object.keys(M1_PROJECT_NUMBERS).length * repeatEachIndex;
}
/** The open thread's id on copy `number` (thread ids are unique across the mock). */
export const m1ThreadId = (number: number) => (number === 1 ? M1_THREAD : `${M1_THREAD}_${number}`);
const m1Thread = (number = 1) => thread(m1ThreadId(number), M1_SPEC, {
  line: 16, originalLine: 16, comments: [comment({ body: 'Should the sign-off name a person?' })],
});

/**
 * F-57: the comment, submit and live specs change their pull requests (drafts, reviews, a moved head) and clean up after
 * each test, on the one mock every GitHub-mode spec shares. So each browser project gets its own copy, as m1-flow does:
 * chromium's keeps the names above; another project's adds its name to the repository (`acme/comment-docs-firefox#1`)
 * and to every thread and comment id, so two projects running at once never touch each other's.
 */
export const PROJECT_COPIES: readonly string[] = ['chromium', 'firefox', 'webkit'];
const copySuffix = (project: string) => {
  if (!PROJECT_COPIES.includes(project)) throw new Error(`No copy of the comment, submit and live pull requests for the "${project}" project`);
  return project === 'chromium' ? '' : `-${project}`;
};
/** The project's copy of one of the comment, submit or live pull requests. */
export function forProject<T extends { owner: string; repo: string; number: number }>(pr: T, project: string): T {
  return { ...pr, repo: `${pr.repo}${copySuffix(project)}` };
}
/** A thread id on the project's copy. */
export const threadForProject = (id: string, project: string) => `${id}${copySuffix(project).replace('-', '_')}`;
function projectCopies(prs: FixturePr[]): FixturePr[] {
  return PROJECT_COPIES.flatMap((project) => prs.map((pr) => {
    const copy = structuredClone(pr);
    copy.repo = forProject(pr, project).repo;
    for (const t of copy.threads) {
      t.id = threadForProject(t.id, project);
      for (const c of t.comments) c.id = threadForProject(c.id, project);
    }
    return copy;
  }));
}

/** R293: one thread longer than a thread read holds (its first comment and its latest 100). */
export const LONG_THREAD_PR = { owner: 'acme', repo: 'long-thread', number: 1 };
export const LONG_THREAD = 'PRRT_long';
export const LONG_THREAD_ROOT = 'Where should the guide start?';
function longThread(): FixtureThread {
  const at = (i: number) => `2026-12-01T11:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`;
  return thread(LONG_THREAD, 'docs/guide.md', {
    line: 3, originalLine: 3, comments: [
      comment({ body: LONG_THREAD_ROOT, at: at(0) }),
      ...Array.from({ length: 129 }, (_, i) => comment({
        author: i % 2 ? 'reviewer-a' : 'writer-a', assoc: i % 2 ? 'COLLABORATOR' : 'AUTHOR', body: `Reply ${i + 1}`, at: at(i + 1),
      })),
    ],
  });
}

/** The PR every spec opens, and the other PRs the states specs open. A fresh deep copy each call. */
export function fixturePrs(): FixturePr[] {
  return structuredClone([
    MAIN,
    ...projectCopies([
      COMMENTING,
      base({ ...SUBMIT_PR, title: 'Write the release notes', files: [submitFile()], threads: [submitThread()] }),
      base({ ...SUBMIT_APP_PR, title: 'Notes and an app change', files: [submitFile(), appFile()] }),
      base({ ...SUBMIT_AUTHOR_PR, title: 'My release notes', author: MOCK_VIEWER.login, viewerDidAuthor: true, files: [submitFile()] }),
      base({ ...LIVE_PR, title: 'Update the status page', files: [liveFile()], threads: [liveThread()] }),
    ]),
    ...Array.from({ length: Object.keys(M1_PROJECT_NUMBERS).length * M1_REPEAT_COPIES }, (_, i) => i + 1).map((number) =>
      base({ ...M1_PR, number, title: 'Describe the review flow', files: m1Files(), threads: [m1Thread(number)] })),
    base({ ...IMAGE_PR, title: 'Review image loading', files: [
      imageDoc(IMAGE_DOCS.formats, IMAGE_MD, 'a'), imageDoc(IMAGE_DOCS.cap, IMAGE_CAP_MD, 'b'),
      imageDoc(IMAGE_DOCS.bomb, '![Large compressed PNG](assets/large.png)\n', 'c'),
      imageDoc(IMAGE_DOCS.wide, IMAGE_WIDE_MD, 'd'),
    ] }),
    // Nothing to open: a source file and a removed Markdown file.
    base({ owner: 'acme', repo: 'docs', number: 2, title: 'Remove the old doc', files: [appFile(), oldFile()] }),
    base({ owner: 'acme', repo: 'docs', number: 3, title: 'Merged guide', state: 'MERGED', files: [guideFile()] }),
    base({ owner: 'acme', repo: 'locked', number: 1, title: 'Locked discussion', locked: true, viewerPermission: 'READ', viewerCanEditFiles: false, files: [guideFile()] }),
    // Public, and the app is not installed on its owner.
    base({ owner: 'outsider', repo: 'public-docs', number: 1, title: 'A public change', isPrivate: false, viewerPermission: 'READ', viewerCanEditFiles: false, files: [guideFile(), appFile()] }),
    // More than one page of files (the mock pages by 100).
    base({
      owner: 'acme', repo: 'big', number: 1, title: 'A very large change',
      files: Array.from({ length: 101 }, (_, i): FixtureFile => ({ filename: `docs/part-${String(i + 1).padStart(3, '0')}.md`, status: 'added', sha: (i + 1).toString(16).padStart(40, '0'), additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+x' })),
    }),
    // Private, and the app is not installed on its owner.
    base({ owner: 'secret', repo: 'private-docs', number: 1, title: 'A private change', files: [guideFile()] }),
    base({ ...LONG_THREAD_PR, title: 'A long discussion', files: [guideFile()], threads: [longThread()] }),
  ]);
}

export const MAIN_PR = { owner: MAIN.owner, repo: MAIN.repo, number: MAIN.number };

/** Comments per path for the main PR: every thread, resolved or not. */
export const FIXTURE_COUNTS: Record<string, number> = (() => {
  const counts: Record<string, number> = {};
  for (const t of MAIN.threads) counts[t.path] = (counts[t.path] ?? 0) + t.comments.length;
  return counts;
})();

/** Owners the GitHub App is installed on (`/user/installations`). */
export const INSTALLED_OWNERS = ['acme'];
