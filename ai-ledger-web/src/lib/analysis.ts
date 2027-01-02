export type Amount = string | null;
export type Breakdown = {
  id: string;
  net: Amount;
  count: number;
  share: Amount;
};
export type Change = {
  id: string;
  before: string;
  after: string;
  delta: string;
};
export type Period = {
  month: string;
  through: string;
  partial: boolean;
  snapshot: string;
  income_status: "missing" | "recorded" | "zero";
  income_count: number;
  income: Amount;
  net_spending: Amount;
  surplus: Amount;
  expenses: Amount;
  refunds: Amount;
  spending_count: number;
  missing_fx: number;
  categories: Breakdown[];
  positive_total: Amount;
  previous_through: string;
  previous_net: Amount;
  delta: Amount;
  average: Amount;
  changes: Change[];
  native: {
    currency: string;
    income: Amount;
    expenses: Amount;
    refunds: Amount;
    net_spending: Amount;
  }[];
};
export type Analysis = {
  reporting_currency: string;
  months: Period[];
  through: string;
  schedules_current_through: string;
};
export type Line = {
  id: string;
  name: string;
  color: string;
  values: Amount[];
};

export const colors = [
  "#36765f",
  "#cd8645",
  "#527faf",
  "#9a6597",
  "#88a651",
  "#cf6c68",
  "#3a969a",
  "#8c815d",
  "#6870ae",
  "#bf6584",
  "#437f87",
  "#a27963",
  "#6b866b",
  "#bb9449",
  "#797889",
];

export function categoryKeys(months: Period[]) {
  return Array.from(
    new Set(
      months
        .slice()
        .reverse()
        .flatMap((m) => m.categories.map((c) => c.id)),
    ),
  );
}

export function scaleFor(values: Amount[]) {
  const nums = values.filter((v) => v !== null).map(Number);
  const low = Math.min(0, ...nums),
    high = Math.max(0, ...nums);
  const rough = (high - low || 4) / 4;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step =
    ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((x) => x * unit >= rough) || 10) *
    unit;
  const from = Math.floor(low / step),
    to = high === low ? 4 : Math.ceil(high / step);
  return Array.from({ length: to - from + 1 }, (_, i) => (i + from) * step);
}

// Gaps split each line; the geometry is the only place amounts need floating point.
export function linePath(
  values: Amount[],
  x: (i: number) => number,
  y: (v: number) => number,
) {
  return values
    .map((v, i) =>
      v === null
        ? ""
        : (i === 0 || values[i - 1] === null ? "M" : "L") +
          x(i) +
          " " +
          y(Number(v)),
    )
    .join(" ");
}
