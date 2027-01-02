import { useEffect, useRef, useState } from "react";
import { linePath, scaleFor, type Line, type Period } from "../lib/analysis";
import { money } from "../lib/format";

function tick(value: number) {
  const abs = Math.abs(value);
  const divisor = abs >= 1e8 ? 1e8 : abs >= 1e4 ? 1e4 : 1;
  return (
    Number((value / divisor).toFixed(4)) +
    (divisor === 1 ? "" : divisor === 1e8 ? "亿" : "万")
  );
}

type Props = {
  months: Period[];
  lines: Line[];
  currency: string;
  active: number;
  select: (index: number) => void;
  label: string;
};
export default function AnalysisLines({
  months,
  lines,
  currency,
  active,
  select,
  label,
}: Props) {
  const parent = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(500);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      resize(Math.max(224, Math.floor(entry.contentRect.width))),
    );
    observer.observe(parent.current!);
    return () => observer.disconnect();
  }, []);
  const vals = lines.flatMap((line) => line.values);
  const ticks = scaleFor(vals);
  const left = Math.max(...ticks.map((t) => tick(t).length)) * 7 + 17;
  const height = width < 420 ? 192 : 222;
  const x = (i: number) =>
    left + ((width - left - 18) / (months.length - 1)) * i;
  const y = (v: number) =>
    height -
    28 -
    ((v - ticks[0]) / (ticks[ticks.length - 1] - ticks[0])) * (height - 46);
  const picked = hover ?? active;
  const jump = Math.ceil(
    (months.length - 1) / Math.max(1, Math.floor((width - left) / 46)),
  );
  const valueText = (i: number) =>
    lines
      .map(
        (l) =>
          l.name +
          " " +
          (l.values[i] === null ? "暂无数据" : money(l.values[i], currency)),
      )
      .join("，");
  return (
    <div className="vl-lines" ref={parent}>
      <div className="vl-plot" onMouseLeave={() => setHover(null)}>
        <svg
          viewBox={"0 0 " + width + " " + height}
          aria-hidden="true"
          width="100%"
          height={height}
        >
          {ticks.map((n) => (
            <g key={n}>
              <line
                x1={left - 1}
                x2={width - 14}
                y1={y(n)}
                y2={y(n)}
                stroke={n === 0 ? "#cbd4c9" : "#e3e9df"}
                strokeDasharray={n === 0 ? undefined : "3 4"}
              />
              <text x={left - 9} y={y(n) + 4} textAnchor="end">
                {tick(n)}
              </text>
            </g>
          ))}
          <rect
            x={x(picked) - 9}
            y="8"
            width="18"
            height={height - 29}
            rx="8"
            fill="#e8efe7"
          />
          {months.map(({ month }, i) => {
            const last = months.length - 1;
            if (i !== 0 && i !== last && (i % jump || last - i < jump))
              return null;
            return (
              <text x={x(i)} y={height - 5} key={month} textAnchor="middle">
                {month.slice(2).replace("-", "/")}
              </text>
            );
          })}
          {lines.map((line, k) => (
            <g key={line.id}>
              <path
                d={linePath(line.values, x, y)}
                fill="none"
                stroke={line.color}
                strokeWidth="2.5"
                strokeLinejoin="round"
                strokeLinecap="round"
                strokeDasharray={line.id === "surplus" || k === 2 ? "5 4" : undefined}
              />
              {line.values.map((v, i) =>
                v === null ? null : (
                  <circle
                    key={i}
                    cx={x(i)}
                    cy={y(Number(v))}
                    r={picked === i ? 5 : 3}
                    fill={line.color}
                    stroke="#fff"
                    strokeWidth="1.4"
                  />
                ),
              )}
            </g>
          ))}
        </svg>
        <div
          className="vl-hit"
          style={{ left: left - 10, right: 8 }}
          role="group"
          aria-label={label}
        >
          {months.map(({ month }, i) => (
            <button
              key={month}
              type="button"
              style={{
                left: x(i) - left + 10,
                width: Math.max(10, x(1) - x(0)),
                maxWidth: Math.min(70, i === months.length - 1 ? 34 : 60),
              }}
              aria-label={month + "，" + valueText(i)}
              aria-pressed={active === i}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
              onMouseEnter={() => setHover(i)}
              onClick={() => {
                setHover(null);
                select(i);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const target =
                    e.key === "ArrowLeft"
                      ? e.currentTarget.previousElementSibling
                      : e.currentTarget.nextElementSibling;
                  if (target instanceof HTMLElement) target.focus();
                }
              }}
            />
          ))}
          {!vals.some((v) => v !== null) && (
            <span>这段时间暂无可绘制的数据</span>
          )}
        </div>
      </div>
      <div className="vl-readout" aria-live="polite">
        <strong>{months[picked].month}</strong>
        {lines.map((line) => (
          <span key={line.id}>
            <i style={{ background: line.color }} />
            {line.name} <b>{money(line.values[picked], currency)}</b>
          </span>
        ))}
      </div>
      <details className="vl-data">
        <summary>逐月数据</summary>
        <div className="vl-scroll">
          <table>
            <thead>
              <tr>
                <th>月份</th>
                {lines.map((l) => (
                  <th key={l.id}>{l.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {months.map((m, i) => (
                <tr key={m.month}>
                  <td>
                    <button onClick={() => select(i)}>{m.month}</button>
                  </td>
                  {lines.map((l) => (
                    <td key={l.id}>{money(l.values[i], currency)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
