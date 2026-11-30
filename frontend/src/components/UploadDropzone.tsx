import { useRef, useState, type DragEvent } from "react";

import { ApiError, apiClient, type UploadProgressHandler } from "../api/client";
import type { LayerSummary, UploadResponse } from "../types/api";
import { formatBytes } from "../utils/format";
import styles from "./UploadDropzone.module.css";
import ui from "./ui.module.css";

type UploadFn = (files: File[], onProgress: UploadProgressHandler) => Promise<UploadResponse>;

interface UploadDropzoneProps {
  onUploaded: (layers: LayerSummary[]) => void;
  upload?: UploadFn;
}

const TIFF_EXTENSION = /\.tiff?$/i;

function describeUploadError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 413) return `Файл превышает допустимый размер (413): ${err.message}`;
    if (err.status === 400) return `Файл отклонён сервером (400): ${err.message}`;
    if (err.status === 0) return err.message;
    return `Ошибка загрузки (${err.status}): ${err.message}`;
  }
  return err instanceof Error ? err.message : "Не удалось загрузить файл";
}

export function UploadDropzone({
  onUploaded,
  upload = (files, onProgress) => apiClient.uploadLayers(files, onProgress),
}: UploadDropzoneProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const uploading = progress !== null;

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0 || uploading) return;
    const accepted = files.filter((f) => TIFF_EXTENSION.test(f.name));
    const rejected = files.filter((f) => !TIFF_EXTENSION.test(f.name));
    const nextErrors = rejected.map((f) => `«${f.name}»: допускаются только .tif / .tiff`);
    setErrors(nextErrors);
    setNotice(null);
    if (accepted.length === 0) return;

    const totalBytes = accepted.reduce((sum, f) => sum + f.size, 0);
    setProgress(0);
    try {
      const result = await upload(accepted, (fraction) => setProgress(fraction));
      setNotice(
        `Загружено файлов: ${result.layers.length} (${formatBytes(totalBytes)}). Идёт подготовка COG…`,
      );
      onUploaded(result.layers);
    } catch (err) {
      setErrors([...nextErrors, describeUploadError(err)]);
    } finally {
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
    <div className={ui.section}>
      <div
        className={`${styles.dropzone} ${dragOver ? styles.dropzoneActive : ""}`}
        data-testid="upload-dropzone"
        onDragOver={(event) => {
          event.preventDefault();
          if (!uploading) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <span className={styles.icon} aria-hidden="true">
          ⇪
        </span>
        <p className={styles.title}>Перетащите GeoTIFF сюда</p>
        <p className={ui.hint}>Несколько файлов .tif / .tiff, до 10 ГБ каждый</p>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          Выбрать файлы
        </button>
        <input
          ref={inputRef}
          className={styles.hiddenInput}
          type="file"
          multiple
          accept=".tif,.tiff,image/tiff"
          aria-label="Файлы GeoTIFF"
          data-testid="upload-input"
          onChange={(event) => {
            if (event.target.files) void handleFiles(event.target.files);
          }}
        />
      </div>

      {progress !== null && (
        <div className={styles.progressRow} aria-live="polite">
          <progress className={styles.progress} max={1} value={progress} />
          <span className="tabular">{Math.round(progress * 100)}%</span>
        </div>
      )}

      {notice && (
        <p className={ui.hint} aria-live="polite">
          {notice}
        </p>
      )}

      {errors.length > 0 && (
        <ul className={styles.errorList} role="alert">
          {errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
