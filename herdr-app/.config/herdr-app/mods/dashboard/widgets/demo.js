// Demo widgets that exercise both job kinds end to end. Delete them (and
// jobs/demo*) once a real widget covers each kind.

import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

const row = (t, label, value) => h_flex().px(14).py(5).gap(8).text_size(12.5)
  .child(div().w(90).text_color(t.muted).child(label))
  .child(div().flex_1().text_color(t.foreground).child(String(value)));

export const demo = {
  id: "demo",
  title: "Demo · command job",
  icon: "mods/dashboard/icons/terminal.svg",
  job: { kind: "command", argv: ["jobs/demo.sh"], every: "1m", timeout: "20s" },
  badge: (data) => (data?.terminals ? data.terminals : null),
  render: (data, { t }) => v_flex().py(6)
    .child(row(t, "Host", data.host))
    .child(row(t, "Load (1m)", data.load))
    .child(row(t, "Terminals", data.terminals))
    .child(row(t, "Fetched at", data.time)),
};

export const demoLlm = {
  id: "demo-llm",
  title: "Demo · claude job",
  icon: "mods/dashboard/icons/refresh.svg",
  job: { kind: "claude", prompt: "jobs/demo-llm.md", schema: "jobs/demo-llm.schema.json", at: ["09:00"], days: "weekdays", model: "haiku", timeout: "5m" },
  render: (data, { t }) => v_flex().py(6).children((data.tips ?? []).map((tip, i) =>
    h_flex().px(14).py(5).gap(8).text_size(12.5)
      .child(div().text_color(t.dim).child(`${i + 1}.`))
      .child(div().flex_1().text_color(t.foreground).child(tip)))),
};
