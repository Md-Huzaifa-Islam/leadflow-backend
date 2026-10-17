import { parse } from 'csv-parse/sync';
import { AppException } from '../common/app-exception';

export const MAX_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_CSV_ROWS = 10_000;

/** Parses a CSV with a header row into objects keyed by header. */
export function parseCsv(buffer: Buffer): { headers: string[]; rows: Record<string, string>[] } {
  let rows: Record<string, string>[];
  try {
    rows = parse(buffer, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch (err) {
    throw AppException.badRequest(`Could not parse CSV: ${(err as Error).message}`);
  }
  if (rows.length > MAX_CSV_ROWS) throw AppException.badRequest(`CSV has more than ${MAX_CSV_ROWS} rows`);
  const headers = rows.length ? Object.keys(rows[0]!) : (parse(buffer, { to_line: 1, bom: true })[0] as string[] | undefined) ?? [];
  return { headers, rows };
}
