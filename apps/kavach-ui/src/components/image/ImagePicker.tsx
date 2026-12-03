// CMP-011 DropZone + camera capture, preview (UX handoff SCR-004; LLD FR-006 §7; AT-FR006-E02/E03). Two real buttons
// with visible labels: "Take photo" opens <input type=file accept=JPEG/PNG/WebP capture=environment>, "Choose file" the
// same input without capture; drag-and-drop is an enhancement (hint shown ≥ 48rem). The parent runs the client
// pre-check; its error renders under the controls (role=alert, aria-describedby). Preview: <img> max-width 100%,
// max-height 70dvh, object-fit contain, alt = file name (never AI text), plus name, type, size and Remove.
import { forwardRef, useId, useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { ACCEPT_ATTR, type ClientRejectReason } from "../../api/images";

export interface ImagePickerProps {
  file: File | null;
  previewUrl: string | null;
  disabled: boolean;
  /** shown next to disabled controls (offline / restricted) */
  disabledReason: string | null;
  clientError: ClientRejectReason | null;
  onSelect: (file: File) => void;
  onRemove: () => void;
}

export function useFileSize(): (bytes: number) => string {
  const { t, i18n } = useTranslation();
  return (bytes: number) => {
    const nf = new Intl.NumberFormat(i18n.language === "te" ? "te-IN" : "en-IN", { maximumFractionDigits: 1 });
    return bytes >= 1048576 ? t("image.size_mb", { value: nf.format(bytes / 1048576) }) : t("image.size_kb", { value: nf.format(Math.max(bytes / 1024, 0.1)) });
  };
}

export const ImagePicker = forwardRef<HTMLButtonElement, ImagePickerProps>(function ImagePicker(
  { file, previewUrl, disabled, disabledReason, clientError, onSelect, onRemove },
  chooseRef,
) {
  const { t } = useTranslation();
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const errorId = useId();
  const formatSize = useFileSize();

  const pick = (list: FileList | null) => {
    const f = list?.[0];
    if (f) onSelect(f);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (!disabled) pick(e.dataTransfer.files);
  };

  return (
    <div className="kv-img-picker">
      <div
        className={`kv-img-drop${dragOver ? " kv-img-drop--over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <div className="kv-img-picker__buttons">
          <button
            type="button"
            className="kv-btn kv-btn--secondary kv-img-picker__btn kv-img-picker__btn--camera"
            disabled={disabled}
            aria-describedby={clientError ? errorId : undefined}
            onClick={() => cameraInput.current?.click()}
          >
            {t("image.take_photo")}
          </button>
          <button
            ref={chooseRef}
            type="button"
            className="kv-btn kv-btn--secondary kv-img-picker__btn"
            disabled={disabled}
            aria-describedby={clientError ? errorId : undefined}
            onClick={() => fileInput.current?.click()}
          >
            {t("image.choose_file")}
          </button>
        </div>
        <input
          ref={cameraInput}
          className="kv-img-picker__input"
          type="file"
          accept={ACCEPT_ATTR}
          capture="environment"
          tabIndex={-1}
          aria-hidden="true"
          disabled={disabled}
          data-testid="kv-img-camera-input"
          onChange={(e) => {
            pick(e.target.files);
            e.target.value = "";
          }}
        />
        <input
          ref={fileInput}
          className="kv-img-picker__input"
          type="file"
          accept={ACCEPT_ATTR}
          tabIndex={-1}
          aria-hidden="true"
          disabled={disabled}
          data-testid="kv-img-file-input"
          onChange={(e) => {
            pick(e.target.files);
            e.target.value = "";
          }}
        />
        <p className="kv-img-drop__hint">{t("image.drop_hint")}</p>
        {disabled && disabledReason ? <p className="kv-img-picker__disabled">{disabledReason}</p> : null}
      </div>

      {clientError ? (
        <p id={errorId} className="kv-img-picker__error" role="alert">
          {t(`image.reason.${clientError}`)}
        </p>
      ) : null}

      {file && previewUrl ? (
        <figure className="kv-img-preview">
          <img className="kv-img-preview__img" src={previewUrl} alt={t("image.preview_alt", { name: file.name })} />
          <figcaption className="kv-img-preview__meta">
            <span className="kv-img-preview__name">{file.name}</span>
            <span lang="en">{file.type}</span>
            <span>{formatSize(file.size)}</span>
          </figcaption>
          <button type="button" className="kv-btn kv-btn--ghost kv-img-preview__remove" disabled={disabled} onClick={onRemove}>
            {t("image.remove")}
          </button>
        </figure>
      ) : null}
    </div>
  );
});
