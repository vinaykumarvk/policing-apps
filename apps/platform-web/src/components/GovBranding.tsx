import { useTranslation } from "react-i18next";
import { OFFICIALS, type Official } from "../officials";
import { LanguageSwitcher } from "./LanguageSwitcher";

/**
 * Neutral AP monogram (LLD FR-008 §11.4, D-13): no third-party emblem image until the operator supplies an approved
 * AP Police emblem asset and licence (O-4).
 */
export function StateEmblem({ size = 56 }: { size?: number }): JSX.Element {
  const { t } = useTranslation();
  return (
    <svg
      className="gov-emblem"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label={t("gov.state_emblem")}
    >
      <circle cx="32" cy="32" r="30" fill="#0b2e59" stroke="#c8a94b" strokeWidth="2.5" />
      <circle cx="32" cy="32" r="24" fill="none" stroke="#c8a94b" strokeWidth="1" />
      <text
        x="32"
        y="33"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#f3e7c3"
        fontFamily="Manrope, sans-serif"
        fontSize="20"
        fontWeight="800"
        aria-hidden="true"
      >
        {t("gov.monogram")}
      </text>
    </svg>
  );
}

function PortraitPlaceholder({ official }: { official: Official }): JSX.Element {
  return (
    <svg viewBox="0 0 96 112" role="img" aria-label={official.name ?? official.title}>
      <rect width="96" height="112" fill="#e8edf4" />
      <circle cx="48" cy="42" r="19" fill="#9fb2c8" />
      <path d="M16 112c3-24 15-33 32-33s29 9 32 33z" fill="#9fb2c8" />
    </svg>
  );
}

/** Not rendered since FR-008 D-13 (AP profile); kept until the operator decides on an officials row (O-4). */
export function OfficialsRow(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="officials-row" aria-label={t("gov.dignitaries")}>
      {OFFICIALS.map((official) => (
        <figure key={official.id} className="official-card">
          <div className="official-photo">
            {official.photoUrl ? (
              <img src={official.photoUrl} alt={official.name ?? official.title} />
            ) : (
              <PortraitPlaceholder official={official} />
            )}
          </div>
          <figcaption>
            {official.name ? <strong>{official.name}</strong> : null}
            <span>{official.title}</span>
            <span className="official-title-ml" lang="ml">
              {official.titleMl}
            </span>
          </figcaption>
        </figure>
      ))}
    </section>
  );
}

export function GovBanner(): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="gov-banner">
      <StateEmblem size={48} />
      <div className="gov-banner-text">
        <strong>{t("shell.gov")}</strong>
        <span>{t("shell.org")}</span>
      </div>
      <div className="gov-banner__actions">
        <LanguageSwitcher tone="dark" />
      </div>
    </div>
  );
}
