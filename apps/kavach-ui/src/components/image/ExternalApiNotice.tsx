// CMP-013 ExternalApiNotice (UX handoff SCR-004; LLD FR-006 §7; AC-UX-009, AT-FR006-E01): warning alert, role="note",
// never dismissable or collapsed, rendered FIRST on the screen (before the upload controls) so screen readers hear it
// first. testing → image.notice_title + image.notice_body naming the configured vision model; restricted (uploads not
// allowed) → image.restricted_disabled; config loading → skeleton in the notice slot.
import { useTranslation } from "react-i18next";
import type { KavachClientConfig } from "../../api/images";

export interface ExternalApiNoticeProps {
  config: KavachClientConfig | null;
  loading: boolean;
}

export function uploadsAllowed(config: KavachClientConfig | null): boolean {
  if (!config) return false;
  return config.uploadsAllowed !== false && config.imagePolicy !== "restricted";
}

export function ExternalApiNotice({ config, loading }: ExternalApiNoticeProps): JSX.Element | null {
  const { t } = useTranslation();
  if (!config) {
    return loading ? (
      <div className="kv-img-notice kv-img-notice--loading" aria-busy="true">
        <div className="kv-q-skeleton" />
        <div className="kv-q-skeleton kv-q-skeleton--short" />
      </div>
    ) : null;
  }
  if (!uploadsAllowed(config)) {
    return (
      <div className="kv-img-notice kv-img-notice--restricted" role="note">
        <p className="kv-img-notice__body">{t("image.restricted_disabled")}</p>
      </div>
    );
  }
  return (
    <div className="kv-img-notice" role="note" aria-labelledby="kv-img-notice-title">
      <p id="kv-img-notice-title" className="kv-img-notice__title">
        {t("image.notice_title")}
      </p>
      <p className="kv-img-notice__body">{t("image.notice_body", { model: config.visionModel })}</p>
    </div>
  );
}
