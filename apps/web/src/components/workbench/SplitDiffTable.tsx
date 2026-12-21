import { Fragment } from 'react';
import type { SplitDiffCell, SplitDiffRow } from './gitDiffParser.js';

function renderSplitCell(cell: SplitDiffCell, side: 'left' | 'right') {
  return (
    <>
      <span className="wb-split-ln" data-kind={cell.kind} data-side={side}>
        {cell.lineNumber ?? ''}
      </span>
      <span className="wb-split-sign" data-kind={cell.kind} data-side={side}>
        {cell.marker}
      </span>
      <span className="wb-split-code" data-kind={cell.kind} data-side={side}>
        {cell.kind === 'empty' ? '' : (cell.text || ' ')}
        {cell.noNewline && (
          <span className="wb-split-eof" title="文件末尾无换行符">
            {' '}
            ↵ EOF
          </span>
        )}
      </span>
    </>
  );
}

interface Props {
  rows: readonly SplitDiffRow[];
  leftHeader?: string;
  rightHeader?: string;
}

export function SplitDiffTable({
  rows,
  leftHeader = '变更前',
  rightHeader = '变更后',
}: Props) {
  return (
    <div className="wb-split-table-wrap">
      <div className="wb-split-grid">
        <div className="wb-split-colhead wb-split-colhead-left">{leftHeader}</div>
        <div className="wb-split-colhead wb-split-colhead-right">{rightHeader}</div>
        {rows.map((row, idx) => {
          if (row.kind === 'hunk') {
            return (
              <div key={idx} className="wb-split-hunk">
                {row.text}
              </div>
            );
          }
          if (row.kind === 'meta') {
            return (
              <div key={idx} className="wb-split-meta">
                {row.text}
              </div>
            );
          }
          return (
            <Fragment key={idx}>
              {renderSplitCell(row.left, 'left')}
              {renderSplitCell(row.right, 'right')}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
