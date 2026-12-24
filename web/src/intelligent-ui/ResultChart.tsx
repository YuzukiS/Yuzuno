import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ChartProps } from "./spec";
import { chartTip } from "../Tip";
import { strings, useStrings } from "../i18n";
import { ResultTable } from "./ResultTable";
import { emptyView, useResult } from "./ResultContext";

// The chart's own words, in the user's language like the table's; its title, labels and unit as written. Where its
// rows cannot be marked (a reply's whole answer, R-118), it says only that its values are below.
const text = strings({
  plot: (title: string, selectable: boolean) =>
    `${title}; exact values${selectable ? " and selection controls" : ""} in the data table below`,
  data: (selectable: boolean): string => (selectable ? "Data & selection" : "Data"),
  dataTitle: (title: string) => `${title} data`,
  item: "Item",
  value: "Value",
}, {
  plot: (title, selectable) => `${title}；确切数值${selectable ? "和选择" : ""}在下方数据表中`,
  data: (selectable) => (selectable ? "数据与选择" : "数据"),
  dataTitle: (title) => `${title}数据`,
  item: "项",
  value: "数值",
});

export function ResultChart(props: ChartProps) {
  const t = useStrings(text);
  const { views, update, selectable } = useResult();
  const selected = (views[props.id] || emptyView).selected;
  const data = props.data.map((row) => ({
    resultRowKey: row.id,
    label: row.label,
    value: row.value,
    fill: selected.includes(row.id) ? "var(--green)" : "var(--result-bar)",
  }));
  return (
    <section className="result-chart" aria-label={props.title}>
      <h4>
        {props.title} <span>{props.unit}</span>
      </h4>
      <div
        className="result-chart-plot"
        aria-label={t.plot(props.title, selectable)}
      >
        <ResponsiveContainer
          width="100%"
          height={Math.max(160, data.length * 38)}
        >
          <BarChart
            data={data}
            layout="vertical"
            margin={{ top: 4, right: 18, bottom: 4, left: 0 }}
            accessibilityLayer
          >
            <CartesianGrid horizontal={false} stroke="var(--line)" />
            <XAxis
              type="number"
              tick={{ fill: "var(--muted)", fontSize: 12 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              type="category"
              dataKey="label"
              width={95}
              tick={{ fill: "var(--ink)", fontSize: 12 }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              {...chartTip}
              cursor={{ fill: "var(--cream)" }}
              formatter={(value) => [`${value} ${props.unit}`, t.value]}
            />
            <Bar
              dataKey="value"
              radius={[0, 4, 4, 0]}
              maxBarSize={20}
              isAnimationActive={false}
              onClick={selectable ? (row) => {
                const key = String(row.payload?.resultRowKey || "");
                if (props.data.some((item) => item.id === key))
                  update(props.id, {
                    selected: selected.includes(key)
                      ? selected.filter((id) => id !== key)
                      : [...selected, key],
                  });
              } : undefined}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <details className="result-chart-data" open>
        <summary>{t.data(selectable)}</summary>
        <ResultTable
          id={props.id}
          title={t.dataTitle(props.title)}
          columns={[
            { key: "label", label: t.item },
            { key: "value", label: props.unit || t.value },
          ]}
          rows={props.data.map((row) => ({
            id: row.id,
            cells: { label: row.label, value: row.value },
            sourceIds: row.sourceIds,
          }))}
          selectable={selectable}
        />
      </details>
    </section>
  );
}
