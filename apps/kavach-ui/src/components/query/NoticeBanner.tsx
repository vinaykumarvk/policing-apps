// SCR-002 non-fatal notices shown above the answer (LLD FR-005 §8, AMB-06): RETRIEVAL_UNAVAILABLE → info alert
// query.notice.RETRIEVAL_UNAVAILABLE (a BOTH question answered from CCTNS data only). Unknown notice codes are ignored.
import { useTranslation } from "react-i18next";

const KNOWN = new Set(["RETRIEVAL_UNAVAILABLE"]);

export function NoticeBanner({ notices }: { notices?: readonly string[] | null }): JSX.Element | null {
  const { t } = useTranslation();
  const shown = (notices ?? []).filter((n) => KNOWN.has(n));
  if (shown.length === 0) return null;
  return (
    <div className="kv-q-alert kv-q-alert--info" role="status">
      {shown.map((n) => (
        <p key={n}>{t(`query.notice.${n}`)}</p>
      ))}
    </div>
  );
}
