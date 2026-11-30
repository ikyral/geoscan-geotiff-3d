/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Backend origin; empty means the same origin (nginx or the Vite proxy). */
  readonly VITE_API_BASE_URL?: string;
  /** "true" starts in demo mode with in-browser data and tiles. */
  readonly VITE_API_MOCK?: string;
}
