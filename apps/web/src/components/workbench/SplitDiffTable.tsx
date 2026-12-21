import { Fragment } from 'react';
import type { SplitDiffCell, SplitDiffRow } from './gitDiffParser.js';

function renderSplitCell(cell: SplitDiffCell, side: 'left' | 'right') {
  return (
    <>
      <span
        className="select-none border-e border-[color-mix(in_srgb,var(--wb-border)_45%,transparent)] px-[5px] text-right tabular-nums text-[var(--wb-muted)] opacity-[0.78] data-[kind=del]:bg-[var(--diff-del-bg)] data-[kind=del]:text-[var(--diff-del-ink)] data-[kind=add]:bg-[var(--diff-add-bg)] data-[kind=add]:text-[var(--diff-add-ink)] data-[kind=empty]:bg-[color-mix(in_srgb,var(--wb-elevated)_55%,transparent)]"
        data-kind={cell.kind}
        data-side={side}
      >
        {cell.lineNumber ?? ''}
      </span>
      <span
        className="select-none text-center text-[var(--wb-muted)] data-[kind=del]:bg-[var(--diff-del-bg)] data-[kind=del]:text-[var(--diff-del-ink)] data-[kind=add]:bg-[var(--diff-add-bg)] data-[kind=add]:text-[var(--diff-add-ink)] data-[kind=empty]:bg-[color-mix(in_srgb,var(--wb-elevated)_55%,transparent)]"
        data-kind={cell.kind}
        data-side={side}
      >
        {cell.marker}
      </span>
      <span
        className="min-w-0 ps-1 pe-2.5 whitespace-pre-wrap text-[var(--wb-ink)] [overflow-wrap:anywhere] data-[side=left]:border-e data-[side=left]:border-[var(--wb-border)] data-[kind=del]:bg-[var(--diff-del-bg)] data-[kind=del]:text-[var(--diff-del-ink)] data-[kind=add]:bg-[var(--diff-add-bg)] data-[kind=add]:text-[var(--diff-add-ink)] data-[kind=empty]:bg-[color-mix(in_srgb,var(--wb-elevated)_55%,transparent)]"
        data-kind={cell.kind}
        data-side={side}
      >
        {cell.kind === 'empty' ? '' : (cell.text || ' ')}
        {cell.noNewline && (
          <span
            className="ms-1 inline-block rounded-[4px] bg-[color-mix(in_srgb,var(--wb-elevated)_75%,transparent)] px-1 align-middle text-[10.5px] text-[var(--wb-muted)]"
            title="文件末尾无换行符"
          >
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
    <div className="overflow-x-auto overscroll-x-contain">
      <div className="grid min-w-[520px] grid-cols-[42px_16px_minmax(0,1fr)_42px_16px_minmax(0,1fr)] font-['JetBrainsMono_Nerd_Font','JetBrains_Mono',ui-monospace,monospace] text-[12px] leading-[1.5]">
        <div className="col-[1/4] border-e border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-elevated)_38%,var(--wb-surface))] px-2.5 py-[3px] text-[11px] font-[550] text-[var(--wb-muted)]">
          {leftHeader}
        </div>
        <div className="col-[4/7] border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-elevated)_38%,var(--wb-surface))] px-2.5 py-[3px] text-[11px] font-[550] text-[var(--wb-muted)]">
          {rightHeader}
        </div>
        {rows.map((row, idx) => {
          if (row.kind === 'hunk') {
            return (
              <div
                key={idx}
                className="col-span-full border-y border-[color-mix(in_srgb,var(--wb-border)_55%,transparent)] bg-[var(--diff-hunk-bg)] px-2.5 py-0.5 text-[11.5px] whitespace-pre-wrap text-[var(--diff-hunk-ink)] [overflow-wrap:anywhere]"
              >
                {row.text}
              </div>
            );
          }
          if (row.kind === 'meta') {
            return (
              <div
                key={idx}
                className="col-span-full border-y border-[color-mix(in_srgb,var(--wb-border)_55%,transparent)] bg-[var(--diff-hunk-bg)] px-2.5 py-0.5 text-[11.5px] whitespace-pre-wrap text-[var(--diff-hunk-ink)] [overflow-wrap:anywhere]"
              >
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
