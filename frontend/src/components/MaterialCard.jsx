import { useTranslation } from "react-i18next";

import Modal from "./Modal.jsx";

// Карточка материала: сверху — сколько есть и почём, ниже — всё, что с ним
// можно сделать. Раньше эти действия стояли в каждой строке списка, и список
// состоял в основном из кнопок.
export default function MaterialCard({ material, facts, actions, danger, onClose }) {
  const { t } = useTranslation();
  return (
    <Modal title={material.name} onClose={onClose}
      footer={<button type="button" className="ghost row-danger" onClick={danger}>{t("stock3.deleteMaterial")}</button>}>
      <div className="mat-facts">
        {facts.filter((f) => f && f[1] != null && f[1] !== "").map(([label, value]) => (
          <div className="crow" key={label}><span className="k">{label}</span><span>{value}</span></div>
        ))}
      </div>
      <div className="mat-actions">
        {actions.filter(Boolean).map(([label, onClick, title]) => (
          <button type="button" className="secondary" key={label} title={title} onClick={onClick}>{label}</button>
        ))}
      </div>
    </Modal>
  );
}
