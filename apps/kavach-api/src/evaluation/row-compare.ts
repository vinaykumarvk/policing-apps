// Execution-accuracy row comparison (LLD FR-004 §13.3; TC-004-67). A response is correct when its rows equal the
// expected rows under one injective mapping of expected columns onto response columns — as a multiset, or as a
// sequence when the expected result is order-sensitive. Cells are normalised: numbers and numeric strings → Number
// rounded to 2 decimals; Date / ISO date-time strings → ISO string; other strings trimmed; null stays null.

export interface ExpectedResult { columns: string[]; rows: unknown[][]; orderSensitive: boolean }

const ISO_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/;
const NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const MAX_RESPONSE_COLUMNS = 10;

export function normalizeCell(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Math.round(v * 100) / 100;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") {
    const s = v.trim();
    if (NUM_RE.test(s)) return Math.round(Number(s) * 100) / 100;
    if (ISO_RE.test(s)) {
      const hasZone = /(Z|[+-]\d{2}(:?\d{2})?)$/.test(s) && s.length > 10;
      const d = new Date(hasZone ? s : s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(" ", "T")}Z`);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return s;
  }
  return JSON.stringify(v);
}

const key = (row: Array<string | number | null>) => JSON.stringify(row);

function permutations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const used = new Array<boolean>(n).fill(false);
  const cur: number[] = [];
  const rec = () => {
    if (cur.length === k) { out.push([...cur]); return; }
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      used[i] = true; cur.push(i); rec(); cur.pop(); used[i] = false;
    }
  };
  rec();
  return out;
}

export function rowsMatch(expected: ExpectedResult | null, response: { rows: Record<string, unknown>[] }): boolean {
  if (!expected) return false;
  const rows = response.rows ?? [];
  if (rows.length !== expected.rows.length) return false;
  const exp = expected.rows.map((r) => r.map(normalizeCell));
  const k = expected.columns.length;
  if (rows.length === 0) return true;
  const respCols = Object.keys(rows[0]);
  if (respCols.length > MAX_RESPONSE_COLUMNS || k > respCols.length) return false;
  const resp = rows.map((r) => respCols.map((c) => normalizeCell(r[c])));
  const expKeys = exp.map(key);
  const expSorted = [...expKeys].sort();
  for (const perm of permutations(respCols.length, k)) {
    const projected = resp.map((r) => key(perm.map((i) => r[i])));
    if (expected.orderSensitive) {
      if (projected.every((p, i) => p === expKeys[i])) return true;
    } else {
      const s = [...projected].sort();
      if (s.every((p, i) => p === expSorted[i])) return true;
    }
  }
  return false;
}
