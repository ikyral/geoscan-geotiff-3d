import { useEffect, useState } from "react";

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
  // WCAG 2.2.1: a message being read (pointer over it) or reached by Tab must not vanish.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => onDismiss(toast.id), TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [toast.id, onDismiss, paused]);

  return (
    <div
      className={styles.toast}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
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
