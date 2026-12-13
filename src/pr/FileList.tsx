import { isSafePath } from '../../shared/gateway/catalog';
import type { PrFile, PrRef } from '../../shared/gateway/types';
import { visibleControls } from '../doc/url';
import { hashForPr } from '../routes';
import { markdownFiles } from './states';

export type FileListProps = {
  pr: PrRef;
  files: PrFile[];
  /** Comments per path. Null when they could not be loaded: the list is still shown, without counts. */
  counts: Record<string, number> | null;
  /** The list may be missing files. */
  incomplete: boolean;
};

const plural = (n: number) => (n === 1 ? '1 comment' : `${n} comments`);

// Every path is GitHub's text: it is only ever rendered as React text, and a link is made only for a path the route accepts.
export function FileList({ pr, files, counts, incomplete }: FileListProps) {
  const { openable, removed, other } = markdownFiles(files);
  const notes = (
    <>
      {counts === null ? <p className="muted">Comment counts couldn't be loaded, so they aren't shown.</p> : null}
      {incomplete ? <p className="muted">This list may be incomplete: the pull request has more files than Review-MD could read.</p> : null}
    </>
  );

  return (
    <section className="files" aria-labelledby="files-title">
      {openable.length === 0 ? (
        <>
          <h2 id="files-title">This PR has no Markdown files to review</h2>
          {files.length > 0 ? <p className="muted">Here is what it changes instead.</p> : <p className="muted">It doesn't change any files.</p>}
        </>
      ) : (
        <h2 id="files-title">Markdown files</h2>
      )}
      {notes}
      <ul className="file-list">
        {openable.map((f) => {
          const count = counts === null ? null : Object.hasOwn(counts, f.path) ? counts[f.path]! : 0;
          const label = visibleControls(f.path);
          return (
            <li key={f.path}>
              {isSafePath(f.path) ? <a href={hashForPr(pr, f.path)}>{label}</a> : <span>{label}</span>}
              {f.status === 'renamed' && f.previousPath ? <span className="muted"> (renamed from {visibleControls(f.previousPath)})</span> : null}
              {count === null ? null : <span className="muted"> · {count === 0 ? 'No comments' : plural(count)}</span>}
            </li>
          );
        })}
        {removed.map((f) => (
          <li key={`removed:${f.path}`}>
            <span>{visibleControls(f.path)}</span>
            <span className="muted"> · removed, so it can't be opened</span>
          </li>
        ))}
        {other.map((f) => (
          <li key={`other:${f.path}`}>
            <span>{visibleControls(f.path)}</span>
            <span className="muted"> · not shown in Review-MD</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
