export type Hunk = {
  index: number;
  newStart: number;
  newCount: number;
  rightLines: number[];
  addedLines: number[];
};

export type LineIndex = {
  hunkOf(line: number): number | undefined;
  isAdded(line: number): boolean;
  sameHunk(start: number, end: number): boolean;
};

const HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parsePatch(patch: string): Hunk[] {
  if (patch === '') {
    return [];
  }

  const lines = patch.split(/\r?\n/);
  const hunks: Hunk[] = [];
  let currentHunk: Hunk | null = null;
  let inSkippedHunk = false;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const match = line.match(HEADER_REGEX);
      if (!match) {
        // Malformed header: skip this hunk's body until the next valid header.
        inSkippedHunk = true;
        currentHunk = null;
        continue;
      }

      inSkippedHunk = false;
      const newStart = parseInt(match[3], 10);
      const newCount = match[4] !== undefined ? parseInt(match[4], 10) : 1;

      currentHunk = {
        index: hunks.length,
        newStart,
        newCount,
        rightLines: [],
        addedLines: [],
      };
      hunks.push(currentHunk);
      continue;
    }

    if (inSkippedHunk || !currentHunk || line.length === 0) {
      continue;
    }

    const firstChar = line[0];

    if (firstChar === ' ' || firstChar === '+') {
      const lineNum = currentHunk.newStart + currentHunk.rightLines.length;
      currentHunk.rightLines.push(lineNum);
      if (firstChar === '+') {
        currentHunk.addedLines.push(lineNum);
      }
    }
    // '-' lines do not advance the new-side counter; '\' markers are ignored.
  }

  return hunks;
}

function buildLineIndex(hunks: Hunk[] | null): LineIndex {
  if (hunks === null) {
    return {
      hunkOf: () => undefined,
      isAdded: () => false,
      sameHunk: () => false,
    };
  }

  const lineToHunk = new Map<number, number>();
  const addedLines = new Set<number>();

  for (const hunk of hunks) {
    for (const line of hunk.rightLines) {
      lineToHunk.set(line, hunk.index);
    }
    for (const line of hunk.addedLines) {
      addedLines.add(line);
    }
  }

  return {
    hunkOf: (line: number): number | undefined => lineToHunk.get(line),
    isAdded: (line: number): boolean => addedLines.has(line),
    sameHunk: (start: number, end: number): boolean => {
      const startHunk = lineToHunk.get(start);
      const endHunk = lineToHunk.get(end);
      return startHunk !== undefined && endHunk !== undefined && startHunk === endHunk;
    },
  };
}

export { parsePatch, buildLineIndex };
