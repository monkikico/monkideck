import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// The tokens first: `styles.css` paints the document with them, and a component
// stylesheet arriving before them would be ordered after in the bundle.
import "@monkideck/ui/theme.css";
import "./styles.css";
import { App } from "./App";

const container = document.getElementById("root");
if (!container) {
  throw new Error("#root not found in index.html");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
