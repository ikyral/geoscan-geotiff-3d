import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/golos-text";

import App from "./App";
import "./styles/tokens.css";
import { applyTheme, initialTheme } from "./utils/theme";

// Before the first render, so the page never flashes in the other theme.
applyTheme(initialTheme());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
