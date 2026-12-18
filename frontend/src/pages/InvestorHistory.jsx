import { useTranslation } from "react-i18next";

import AuditJournal from "../components/AuditJournal.jsx";

// Инвестор не держит каждое изменение (D-260), но видит все: кто, когда и что
// поменял в кассе, расходах, складе и настройках.
export default function InvestorHistory() {
  const { t } = useTranslation();
  return (
    <>
      <h1>{t("nav.audit")}</h1>
      <AuditJournal />
    </>
  );
}
