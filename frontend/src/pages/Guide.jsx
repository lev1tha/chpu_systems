import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router-dom";

import { useAuth } from "../auth/AuthContext.jsx";
import Tabs, { tabPanel } from "../components/Tabs.jsx";
import { GROUPS, image, PATHS, PROBLEMS, ROLE, WORDS } from "./guide/topics.js";

// «Инструкция»: каждому — про его экраны. Тема = что сделать, шаги, снимок и
// кнопка, которая открывает сам экран.
function Topic({ topic, role, open }) {
  const { t } = useTranslation();
  const base = `guide.topics.${topic.key}`;
  const steps = t(`${base}.steps`, { returnObjects: true });
  const note = t(`${base}.note`, { defaultValue: "" });
  const title = t(`${base}.title`);
  return (
    <details className="card guide-topic" open={open}>
      <summary><h2>{title}</h2></summary>
      <div className={topic.images ? "guide-body" : ""}>
        <div>
          <ol>{Array.isArray(steps) && steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          {note && <p className="fin-info">{note}</p>}
          <Link className="guide-open" to={PATHS[topic.to][role]}>{t("guide.open")} →</Link>
        </div>
        {topic.images && (
          <div className="guide-shots">
            {topic.images.map((name) => (
              <a key={name} href={image(name)} target="_blank" rel="noreferrer">
                <img src={image(name)} alt={t("guide.shot", { title })} loading="lazy" />
              </a>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

const Terms = ({ kind, rows }) => {
  const { t } = useTranslation();
  return (
    <dl className="card guide-terms">
      {rows.map((key) => (
        <div key={key}><dt>{t(`guide.${kind}.${key}.t`)}</dt><dd>{t(`guide.${kind}.${key}.d`)}</dd></div>
      ))}
    </dl>
  );
};

export default function Guide() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const role = ROLE[user?.role] || "s";
  const mine = (list) => list.filter(([, who]) => who.includes(role)).map(([key]) => key);
  const groups = GROUPS
    .map((g) => ({ ...g, topics: g.topics.filter((x) => x.for.includes(role)) }))
    .filter((g) => g.topics.length);
  const tabs = [...groups.map((g) => g.key), "words", "problems"];
  const tab = tabs.includes(params.get("tab")) ? params.get("tab") : tabs[0];
  const group = groups.find((g) => g.key === tab);

  return (
    <>
      <h1>{t("guide.title")}</h1>
      <p className="muted">{t("guide.intro")}</p>
      <Tabs id="guide" className="tabs-line" label={t("guide.title")} value={tab}
        onChange={(key) => setParams({ tab: key }, { replace: true })}
        tabs={tabs.map((key) => ({ key, label: t(`guide.tab.${key}`) }))} />
      <div className="guide-list" {...tabPanel("guide", tab)}>
        {group && group.topics.map((x, i) => <Topic key={x.key} topic={x} role={role} open={i === 0} />)}
        {tab === "words" && <Terms kind="words" rows={mine(WORDS)} />}
        {tab === "problems" && <Terms kind="problems" rows={mine(PROBLEMS)} />}
        {group && group.topics.some((x) => x.images) && (
          <p className="muted">{t("guide.shotsNote")}{i18n.language !== "ru" ? ` ${t("guide.shotsRu")}` : ""}</p>
        )}
      </div>
    </>
  );
}
