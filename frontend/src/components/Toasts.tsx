import { useEffect } from "react";

import type { Toast } from "../hooks/useLayerWorkspace";
import styles from "./Toasts.module.css";
import ui from "./ui.module.css";

const TOAST_TIMEOUT_MS = 6000;

interface ToastsProps {
  toasts: Toast[];
  onDismiss: (id: number) => void;
}

/** Short confirmations over the globe; errors stay in the persistent banner instead. */
export function Toasts({ toasts, onDismiss }: ToastsProps) {
  return (
    <section className={styles.stack} role="region" aria-label="Уведомления" aria-live="polite">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </section>
  );
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [toast.id, onDismiss]);

  return (
    <div className={styles.toast}>
      <span>{toast.text}</span>
      <button
        type="button"
        className={ui.iconBtn}
        aria-label="Закрыть уведомление"
        onClick={() => onDismiss(toast.id)}
      >
        ×
      </button>
    </div>
  );
}
