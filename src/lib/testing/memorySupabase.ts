// fakeSupabase.ts answers every query with a canned result. This one keeps the
// rows, so a test can write through the real gameRepo, throw away the bot's
// memory, and read the game back - which is what "survives a restart" means.
//
// Same guard as fakeSupabase: every write goes through assertWritable, so an
// unknown column or a value a CHECK refuses throws here. It also enforces the
// two uniqueness rules a second game in one thread runs into. Only the query shapes gameRepo uses exist.

import { assertWritable } from './assertWritable.js';
import { buildSchema } from './schemaFromMigrations.js';

export type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string } | null };

const schema = buildSchema();

export function memorySupabase() {
  const tables: Record<string, Row[]> = {};
  const failures: { table: string; op: string }[] = [];
  let ids = 0;
  const rowsOf = (table: string) => (tables[table] ??= []);

  function brokenRule(table: string): string | null {
    if (table !== 'fractal_sessions') return null;
    const repeats = (values: unknown[]) => new Set(values).size !== values.length;
    const rows = rowsOf(table);
    if (repeats(rows.filter((r) => r.status === 'active' && r.thread_id).map((r) => r.thread_id))) {
      return 'fractal_sessions_one_active_per_thread';
    }
    // ZAO OS upserts on this column, which Postgres only allows if it is unique
    // (ZAOOS src/app/api/fractals/webhook/route.ts:266, and research doc 114).
    const linked = rows.filter((r) => r.discord_thread_id).map((r) => r.discord_thread_id);
    return repeats(linked) ? 'fractal_sessions discord_thread_id is not unique' : null;
  }

  function query(table: string, op: string, run: (match: (r: Row) => boolean) => Row[]) {
    const filters: ((r: Row) => boolean)[] = [];
    let orderBy: { column: string; ascending: boolean } | null = null;

    async function execute(): Promise<Result> {
      // A real round trip gives other work a turn. So does this.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const failure = failures.findIndex((f) => f.table === table && f.op === op);
      if (failure !== -1) {
        failures.splice(failure, 1);
        return { data: null, error: { message: `simulated ${op} failure on ${table}` } };
      }
      const before = structuredClone(rowsOf(table));
      const out = run((r) => filters.every((f) => f(r)));
      const broken = brokenRule(table);
      if (broken) {
        tables[table] = before;
        return { data: null, error: { message: broken } };
      }
      const rows = structuredClone(out);
      if (orderBy) {
        const { column, ascending } = orderBy;
        rows.sort((a, b) => {
          const [x, y] = [a[column] as string | number, b[column] as string | number];
          return (x < y ? -1 : x > y ? 1 : 0) * (ascending ? 1 : -1);
        });
      }
      return { data: rows, error: null };
    }

    async function one(required: boolean): Promise<Result> {
      const { data, error } = await execute();
      if (error) return { data: null, error };
      const rows = data as Row[];
      if (rows.length > 1 || (required && rows.length === 0)) {
        return { data: null, error: { message: `expected one row, got ${rows.length}` } };
      }
      return { data: rows[0] ?? null, error: null };
    }

    const self = {
      select: () => self,
      eq: (column: string, value: unknown) => {
        filters.push((r) => r[column] === value);
        return self;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((r) => values.includes(r[column]));
        return self;
      },
      order: (column: string, opts: { ascending?: boolean } = {}) => {
        orderBy = { column, ascending: opts.ascending ?? true };
        return self;
      },
      single: () => one(true),
      maybeSingle: () => one(false),
      then: (resolve: (v: Result) => unknown, reject?: (e: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return self;
  }

  const insertRow = (table: string, row: Row): Row => {
    // Postgres answers null, not undefined, for a column nobody set.
    const empty = Object.fromEntries(
      [...(schema.tables.get(table)?.columns.keys() ?? [])].map((c) => [c, null]),
    );
    const stored = { ...empty, id: `${table}-${++ids}`, ...structuredClone(row) };
    rowsOf(table).push(stored);
    return stored;
  };

  return {
    tables,
    rowsOf,
    /** Makes the next matching call fail, once. */
    failNext(table: string, op: string) {
      failures.push({ table, op });
    },
    from(table: string) {
      return {
        select: () => query(table, 'select', (match) => rowsOf(table).filter(match)),
        insert: (payload: Row | Row[]) => {
          assertWritable(table, payload, schema, 'insert');
          const list = Array.isArray(payload) ? payload : [payload];
          return query(table, 'insert', () => list.map((r) => insertRow(table, r)));
        },
        upsert: (payload: Row, opts: { onConflict: string }) => {
          assertWritable(table, payload, schema, 'insert');
          const keys = opts.onConflict.split(',');
          return query(table, 'upsert', () => {
            const found = rowsOf(table).find((r) => keys.every((k) => r[k] === payload[k]));
            return [found ? Object.assign(found, payload) : insertRow(table, payload)];
          });
        },
        update: (payload: Row) => {
          assertWritable(table, payload, schema, 'update');
          return query(table, 'update', (match) =>
            rowsOf(table)
              .filter(match)
              .map((r) => Object.assign(r, payload)),
          );
        },
        delete: () =>
          query(table, 'delete', (match) => {
            const gone = rowsOf(table).filter(match);
            tables[table] = rowsOf(table).filter((r) => !gone.includes(r));
            return gone;
          }),
      };
    },
  };
}
