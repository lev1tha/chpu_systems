import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import Modal from "./Modal.jsx";

// Изменение ушло инвестору: экран его ещё не знает и показывать нечего. Окно
// одно на всю систему, после «Понятно» страница перечитывается.
export default function ApprovalSent() {
  const { t } = useTranslation();
  const [sent, setSent] = useState(null);
  useEffect(() => {
    const show = (e) => setSent(e.detail);
    window.addEventListener("approval-sent", show);
    return () => window.removeEventListener("approval-sent", show);
  }, []);
  if (!sent) return null;
  const close = () => window.location.reload();
  return (
    <Modal title={t("approve.sentTitle")} onClose={close} footer={<button className="op-save" onClick={close}>{t("approve.ok")}</button>}>
      <p style={{ marginTop: 0 }}>{t("approve.sentText")}</p>
      <p className="fin-info" style={{ whiteSpace: "pre-line" }}>{sent.summary}</p>
    </Modal>
  );
}
