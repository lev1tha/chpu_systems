// Разделы статей расхода (D-259) — те же блоки, что в ОПиУ. Операционные — обычная
// работа цеха, уменьшают прибыль месяца; оборудование — инвестиция, в прибыль
// попадает износом.
export const SECTIONS = [
  { block: "FIXED", operating: true },
  { block: "VARIABLE", operating: true },
  { block: "MATERIALS", operating: true },
  { block: "BELOW" },
  { block: "INVESTMENT" },
];
export const sectionOf = (kind) => (SECTIONS.some((s) => s.block === kind.block) ? kind.block : "BELOW");
export const isOperating = (block) => !!SECTIONS.find((s) => s.block === block)?.operating;

/** «Операционные · переменные» — полное имя; `short` — только раздел. */
export const sectionName = (t, block, { short = false } = {}) => {
  const name = t(`fin3.section.${block}.name`);
  return !short && isOperating(block) ? t("fin3.section.operating", { name: name.toLowerCase() }) : name;
};
