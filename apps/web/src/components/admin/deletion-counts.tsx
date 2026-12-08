import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError } from '@/lib/api';

export interface CountRow {
  label: string;
  count: number;
}

/**
 * What a permanent deletion removes, one row per kind of record. Only kinds with something to
 * delete are listed; the caption says so, so the admin knows the list is complete.
 */
export function DeletionCountsTable({ rows, caption }: { rows: CountRow[]; caption: string }) {
  const shown = rows.filter((r) => r.count > 0);
  return (
    <div className="max-h-64 overflow-y-auto rounded-lg ring-1 ring-foreground/10">
      <Table>
        <caption className="px-3 py-2 text-left text-xs text-muted-foreground">{caption}</caption>
        <TableHeader>
          <TableRow>
            <TableHead>What</TableHead>
            <TableHead className="text-right">Deleted</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.length === 0 ? (
            <TableRow>
              <TableCell colSpan={2} className="text-muted-foreground">
                Nothing else is stored.
              </TableCell>
            </TableRow>
          ) : (
            shown.map((r) => (
              <TableRow key={r.label}>
                <TableCell>{r.label}</TableCell>
                <TableCell className="text-right tabular-nums">{r.count}</TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}

/** "Too many attempts. Try again in 5 minutes." from a 429 answer (`retryAfterSeconds`). */
export function tooManyAttemptsMessage(error: ApiError): string {
  const seconds = Number(error.data.retryAfterSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 'Too many attempts. Try again later.';
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1
    ? 'Too many attempts. Try again in a minute.'
    : `Too many attempts. Try again in ${minutes} minutes.`;
}
