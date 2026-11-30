import { useEffect, useRef, useState, type DragEvent } from "react";

import { ApiError, apiClient, describeError, type UploadProgressHandler } from "../api/client";
import type { LayerSummary, UploadResponse } from "../types/api";
import { formatPercent } from "../utils/format";
import styles from "./UploadDropzone.module.css";
import ui from "./ui.module.css";

type UploadFn = (
  files: File[],
  onProgress: UploadProgressHandler,
  signal: AbortSignal,
) => Promise<UploadResponse>;

interface UploadDropzoneProps {
  onUploaded: (layers: LayerSummary[]) => void;
  upload?: UploadFn;
}

const TIFF_EXTENSION = /\.tiff?$/i;

/** Backend default `MAX_UPLOAD_SIZE_MB=10240` (MiB); nginx allows the same 10G. */
export const MAX_UPLOAD_BYTES = 10240 * 1024 * 1024;

const BUSY_NOTICE = "Дождитесь окончания текущей загрузки или отмените её.";

/** Why a file is refused before upload, or `null` when it may go to the server. */
function rejectReason(file: File): string | null {
  if (!TIFF_EXTENSION.test(file.name)) return "допускаются только .tif / .tiff";
  // The server would answer only after the whole file was streamed to it.
  if (file.size > MAX_UPLOAD_BYTES) return "больше 10 ГБ, сервер такой файл не примет";
  if (file.size === 0) return "файл пустой";
  return null;
}

const UPLOAD_ERROR: Record<number, string> = {
  400: "Файл повреждён или это не GeoTIFF.",
  413: "Файл слишком большой для сервера: допускается до 10 ГБ.",
  415: "Файл повреждён или это не GeoTIFF.",
  422: "Сервер не принял запрос. Проверьте файл и повторите.",
};

function describeUploadError(err: unknown): string {
  if (!(err instanceof ApiError) || err.status === 0) {
    return describeError(err, "Не удалось загрузить файл");
  }
  const text =
    UPLOAD_ERROR[err.status] ??
    (err.status >= 500
      ? `Сервер не смог принять файл (ошибка ${err.status}). Повторите чуть позже.`
      : `Не удалось загрузить файл (ошибка ${err.status}).`);
  // nginx answers 413 with an HTML page, which leaves only the bare "HTTP 413".
  const detail = /^HTTP \d+$/.test(err.message) ? null : err.message;
  return detail ? `${text} Ответ сервера: ${detail}` : text;
}

export function UploadDropzone({
  onUploaded,
  upload = (files, onProgress, signal) => apiClient.uploadLayers(files, onProgress, signal),
}: UploadDropzoneProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const uploading = progress !== null;

  // Unmounted (the API mode was switched): the answer would land in the wrong catalog.
  useEffect(() => () => abortRef.current?.abort(), []);

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    // The ref, not `uploading`: a second drop can arrive before React re-renders the zone.
    if (abortRef.current) {
      setNotice(BUSY_NOTICE);
      return;
    }
    const accepted = files.filter((f) => rejectReason(f) === null);
    const nextErrors = files.flatMap((f) => {
      const reason = rejectReason(f);
      return reason ? [`«${f.name}»: ${reason}`] : [];
    });
    setErrors(nextErrors);
    setNotice(null);
    if (accepted.length === 0) {
      // Otherwise picking the same file again does not fire `change`.
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setProgress(0);
    try {
      const result = await upload(accepted, (fraction) => setProgress(fraction), controller.signal);
      if (controller.signal.aborted) return;
      // The workspace confirms the upload with a toast; this zone only reports problems.
      onUploaded(result.layers);
    } catch (err) {
      if (controller.signal.aborted) {
        setNotice("Загрузка отменена.");
      } else {
        setErrors([...nextErrors, describeUploadError(err)]);
      }
    } finally {
      abortRef.current = null;
      setNotice((prev) => (prev === BUSY_NOTICE ? null : prev));
      setProgress(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    void handleFiles(event.dataTransfer.files);
  };

  return (
    <div className={styles.root}>
      <div
        className={`${styles.dropzone} ${dragOver ? styles.dropzoneActive : ""}`}
        data-testid="upload-dropzone"
        onDragOver={(event) => {
          event.preventDefault();
          if (!uploading) setDragOver(true);
        }}
        onDragLeave={(event) => {
          // Moving over a child element also fires dragleave on the zone itself.
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragOver(false);
          }
        }}
        onDrop={onDrop}
      >
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          Добавить GeoTIFF
        </button>
        <p className={styles.dropHint}>
          {dragOver ? "Отпустите, чтобы загрузить" : "или перетащите .tif сюда, до 10 ГБ"}
        </p>
        <input
          ref={inputRef}
          className={styles.hiddenInput}
          type="file"
          multiple
          accept=".tif,.tiff,image/tiff"
          // The visible button opens the picker; the bare input would be a second Tab stop.
          tabIndex={-1}
          aria-label="Файлы GeoTIFF"
          data-testid="upload-input"
          onChange={(event) => {
            if (event.target.files) void handleFiles(event.target.files);
          }}
        />
      </div>

      {progress !== null &&
        (progress < 1 ? (
          <div className={styles.progressRow}>
            <progress
              className={styles.progress}
              max={1}
              value={progress}
              aria-label="Загрузка файлов"
            />
            <span className="tabular">{formatPercent(progress * 100)}</span>
            <button type="button" className={ui.btn} onClick={() => abortRef.current?.abort()}>
              Отменить
            </button>
          </div>
        ) : (
          // All bytes are sent, the server is checking the header before it answers.
          <p className={ui.hint} aria-live="polite">
            Файл передан, сервер проверяет его…
          </p>
        ))}

      {notice && (
        <p className={ui.hint} aria-live="polite">
          {notice}
        </p>
      )}

      {errors.length > 0 && (
        <ul className={styles.errorList} role="alert">
          {errors.map((message, index) => (
            <li key={index}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
