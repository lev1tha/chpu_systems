import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import Icon from "./Icon.jsx";

// Выбор из готового списка с поиском (D-258): статья расхода, материал. Обычный
// <select> годится до десятка пунктов; в полусотне без поиска не найти ничего.
// Клиентов ищет сервер — для них `ClientPicker`, вид и клавиши те же.
//
//   groups       [{ label, options: [{ value, label, hint }] }] или `options`
//   onChange(v)  значение выбранного пункта; "" — сняли выбор
//   emptyLabel   пункт «все / не выбрано»; без него снять выбор нельзя
//   onCreate(q)  «+ новая…» внизу списка, q — то, что успели набрать
const norm = (s) => String(s || "").toLowerCase().replace(/ё/g, "е");

export default function OptionPicker({
  value, onChange, options, groups, placeholder, emptyLabel, onCreate, createLabel,
  disabled = false, id: idProp, className = "", style, ...aria
}) {
  const { t } = useTranslation();
  const uid = useId().replace(/:/g, "");
  const inputId = idProp || `op${uid}`;
  const listId = `${inputId}-list`;
  const list = useRef(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const all = groups || [{ options: options || [] }];
  const same = (o) => value !== "" && value != null && String(o.value) === String(value);
  const chosen = all.flatMap((g) => g.options).find(same);
  // Слова в любом порядке: «акрил бел» находит «Белый акрил». Название раздела
  // тоже ищется: «владелец» покажет дивиденды и изъятие.
  const words = norm(query).split(/\s+/).filter(Boolean);
  const fits = (g, o) => { const text = norm(`${o.label} ${g.label || ""}`); return words.every((w) => text.includes(w)); };
  const shown = all.map((g) => ({ ...g, options: g.options.filter((o) => fits(g, o)) })).filter((g) => g.options.length);
  const rows = [
    ...(emptyLabel && !words.length ? [{ kind: "empty" }] : []),
    ...shown.flatMap((g) => g.options.map((o, i) => ({ kind: "option", o, head: i === 0 ? g.label : "" }))),
    ...(onCreate ? [{ kind: "create" }] : []),
  ];
  const found = shown.length > 0;

  // Список открылся у нижнего края окна — подвинуть, чтобы его было видно.
  useEffect(() => { if (open) list.current?.scrollIntoView({ block: "nearest" }); }, [open]);
  useEffect(() => { if (open) list.current?.querySelector(".picker-opt.active")?.scrollIntoView({ block: "nearest" }); }, [open, active]);

  const show = () => {
    if (open || disabled) return;
    setOpen(true);
    const at = rows.findIndex((r) => r.kind === "option" && same(r.o));
    setActive(Math.max(0, at));
  };
  const hide = () => { setOpen(false); setQuery(""); };
  function choose(row) {
    const typed = query.trim();
    hide();
    if (row.kind === "create") onCreate(typed);
    else onChange(row.kind === "empty" ? "" : row.o.value);
  }
  function onKeyDown(e) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) return show();
      setActive((a) => Math.min(a + 1, Math.max(0, rows.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" && open) {
      e.preventDefault();
      if (rows[active]) choose(rows[active]);
    } else if (e.key === "Escape" && open) {
      // Закрываем только список; окно под ним остаётся.
      e.stopPropagation();
      hide();
    }
    return undefined;
  }

  return (
    <div className={`picker option-picker ${className}`} style={style}>
      <input
        {...aria}
        id={inputId} type="text" role="combobox" autoComplete="off" disabled={disabled}
        aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={open && rows[active] ? `${inputId}-o${active}` : undefined}
        value={open ? query : chosen?.label || ""}
        placeholder={(open && chosen?.label) || (open ? t("picker.type") : placeholder || emptyLabel || t("picker.type"))}
        // Не по фокусу: окно само ставит его в первое поле, и список закрывал бы форму.
        onClick={show} onBlur={hide}
        onChange={(e) => { setOpen(true); setQuery(e.target.value); setActive(0); }}
        onKeyDown={onKeyDown}
      />
      <Icon name="chevron-down" size={16} className="picker-arrow" />
      {open && (
        <ul className="picker-list" id={listId} role="listbox" ref={list}
          // Полосу прокрутки тянут мышью: без этого поле теряло фокус и список закрывался.
          onMouseDown={(e) => e.preventDefault()}>
          {!found && <li className="picker-note" role="presentation">{t("picker.none")}</li>}
          {rows.map((r, i) => [
            r.head ? <li key={`h${i}`} className="picker-group" role="presentation">{r.head}</li> : null,
            <li
              key={r.kind === "option" ? r.o.value : r.kind} id={`${inputId}-o${i}`} role="option"
              aria-selected={r.kind === "option" ? same(r.o) : r.kind === "empty" && !chosen}
              className={`picker-opt${i === active ? " active" : ""}${r.kind === "create" ? " create" : ""}`}
              onClick={() => choose(r)} onMouseMove={() => i !== active && setActive(i)}
            >
              {r.kind === "option" ? (
                <><span className="picker-name">{r.o.label}</span>{r.o.hint && <span className="muted picker-phone">{r.o.hint}</span>}</>
              ) : r.kind === "empty" ? <span className="muted">{emptyLabel}</span>
                : <span>{createLabel(query.trim())}</span>}
            </li>,
          ])}
        </ul>
      )}
    </div>
  );
}
