import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/golos-text";

import App from "./App";
import "./styles/tokens.css";
import { applyTheme, initialTheme } from "./utils/theme";

// index.html already set it before the stylesheets; repeat in case that inline script was blocked.
applyTheme(initialTheme(), { remember: false });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
