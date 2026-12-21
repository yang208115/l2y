import Database from 'better-sqlite3';
import { redactPrivacyAndSecrets } from './privacy-diff.js';
import type {
  ProfileArchiveHit,
  ProfileArchiveSearchParams,
  ProfileArchiveSearchResult,
} from './types.js';

function escapeFtsPhraseTokens(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/[\s"()*:,;!?{}[\]]+/)
    .map((tok) => tok.replace(/^[-+^~]+/, '').trim())
    .filter((tok) => tok.length > 0 && !/^(?:AND|OR|NOT|NEAR)$/i.test(tok));
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' ');
}

function isFtsSyntaxError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /fts5|syntax error|malformed MATCH|no such column|unterminated string/i.test(msg);
}

function clipExcerpt(text: string, maxChars = 480): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

export function readArchiveEntryCount(archiveDbPath: string): number | undefined {
  let db: Database.Database | undefined;
  try {
    db = new Database(archiveDbPath, { readonly: true, fileMustExist: true });
    const row = db
      .prepare('SELECT COUNT(*) AS count FROM entries')
      .get() as { count: number } | undefined;
    return typeof row?.count === 'number' ? row.count : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export function searchProfileArchive(params: {
  archiveDbPath: string;
  archiveAvailable: boolean;
  localTerms: readonly string[];
  search: ProfileArchiveSearchParams;
}): ProfileArchiveSearchResult {
  if (!params.archiveAvailable) {
    throw new Error('archive.db is not available.');
  }

  const rawQuery = params.search.query.trim();
  if (!rawQuery) {
    return { query: rawQuery, usedFallbackPhrase: false, hits: [] };
  }

  const limit = Math.min(20, Math.max(1, Math.round(params.search.limit ?? 6)));
  const sourceFilter = params.search.source?.trim() || undefined;
  const sinceMonth = params.search.sinceMonth?.trim() || undefined;
  const localTerms = params.localTerms;

  const db = new Database(params.archiveDbPath, { readonly: true, fileMustExist: true });
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tableRows.map((row) => row.name));
    if (!tableNames.has('entries_fts')) {
      throw new Error('archive.db 缺少 entries_fts 全文索引表');
    }

    const hasEntriesTable = tableNames.has('entries');
    const entryCols = hasEntriesTable
      ? new Set(
          (db.pragma('table_info(entries)') as Array<{ name: string }>).map((c) => c.name),
        )
      : new Set<string>();
    const ftsCols = new Set(
      (db.pragma('table_info(entries_fts)') as Array<{ name: string }>).map((c) => c.name),
    );

    const useJoin = hasEntriesTable && entryCols.size > 0;
    const prefix = useJoin ? 'e' : 'f';
    const activeCols = useJoin ? entryCols : ftsCols;

    const idExpr = activeCols.has('id') ? `${prefix}.id` : `CAST(${prefix}.rowid AS TEXT)`;
    const sourceCol = activeCols.has('source') ? `${prefix}.source` : undefined;
    const monthCol = activeCols.has('month')
      ? `${prefix}.month`
      : activeCols.has('year_month')
        ? `${prefix}.year_month`
        : activeCols.has('date')
          ? `${prefix}.date`
          : activeCols.has('created_at')
            ? `${prefix}.created_at`
            : undefined;
    const titleCol = activeCols.has('title')
      ? `${prefix}.title`
      : activeCols.has('topic')
        ? `${prefix}.topic`
        : ftsCols.has('title')
          ? 'f.title'
          : undefined;
    const contentCol = activeCols.has('content')
      ? `${prefix}.content`
      : activeCols.has('text')
        ? `${prefix}.text`
        : activeCols.has('body')
          ? `${prefix}.body`
          : ftsCols.has('content')
            ? 'f.content'
            : Array.from(ftsCols).find((c) => c !== 'id' && c !== 'source' && c !== 'month')
              ? `f.${Array.from(ftsCols).find((c) => c !== 'id' && c !== 'source' && c !== 'month')}`
              : "''";

    const whereClauses: string[] = ['entries_fts MATCH ?'];
    const extraArgs: Array<string | number> = [];
    if (sourceFilter && sourceCol) {
      whereClauses.push(`${sourceCol} = ?`);
      extraArgs.push(sourceFilter);
    }
    if (sinceMonth && monthCol) {
      whereClauses.push(`substr(${monthCol}, 1, 7) >= ?`);
      extraArgs.push(sinceMonth.slice(0, 7));
    }

    const fromClause = useJoin
      ? 'FROM entries_fts f JOIN entries e ON e.rowid = f.rowid'
      : 'FROM entries_fts f';
    const sql = `
      SELECT
        ${idExpr} AS row_id,
        ${sourceCol ? `${sourceCol}` : "''"} AS source_val,
        ${monthCol ? `${monthCol}` : "''"} AS month_val,
        ${titleCol ? `${titleCol}` : "''"} AS title_val,
        ${contentCol} AS content_val,
        bm25(entries_fts) AS rank_val
      ${fromClause}
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY rank_val ASC
      LIMIT ?
    `;

    const runQuery = (ftsQuery: string) =>
      db.prepare(sql).all(ftsQuery, ...extraArgs, limit) as Array<{
        row_id: unknown;
        source_val: unknown;
        month_val: unknown;
        title_val: unknown;
        content_val: unknown;
        rank_val: unknown;
      }>;

    let usedFallbackPhrase = false;
    let rows: ReturnType<typeof runQuery>;
    try {
      rows = runQuery(rawQuery);
    } catch (err) {
      if (!isFtsSyntaxError(err)) throw err;
      const safePhrase = escapeFtsPhraseTokens(rawQuery);
      if (!safePhrase) {
        return { query: rawQuery, usedFallbackPhrase: true, hits: [] };
      }
      usedFallbackPhrase = true;
      try {
        rows = runQuery(safePhrase);
      } catch (retryErr) {
        if (isFtsSyntaxError(retryErr)) {
          return { query: rawQuery, usedFallbackPhrase: true, hits: [] };
        }
        throw retryErr;
      }
    }

    const hits: ProfileArchiveHit[] = rows.map((row) => {
      const rawTitle = typeof row.title_val === 'string' ? row.title_val : '';
      const rawContent = typeof row.content_val === 'string' ? row.content_val : '';
      const rawSource = typeof row.source_val === 'string' ? row.source_val : '';
      const rawMonth = typeof row.month_val === 'string' ? row.month_val.slice(0, 10) : '';

      return {
        id: String(row.row_id ?? ''),
        source: redactPrivacyAndSecrets(rawSource, localTerms),
        month: rawMonth,
        title: redactPrivacyAndSecrets(rawTitle, localTerms),
        excerpt: clipExcerpt(redactPrivacyAndSecrets(rawContent, localTerms)),
        ...(typeof row.rank_val === 'number' && Number.isFinite(row.rank_val)
          ? { rank: Number(row.rank_val.toFixed(4)) }
          : {}),
      };
    });

    return {
      query: rawQuery,
      usedFallbackPhrase,
      hits,
    };
  } finally {
    db.close();
  }
}
