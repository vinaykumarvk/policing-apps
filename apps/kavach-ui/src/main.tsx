import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/noto-sans-telugu/400.css";
import "@fontsource/noto-sans-telugu/600.css";
import "./i18n";
import "./design-system.css";
import "./app.css";
import App from "./App";
import { installKavachFetch } from "./auth/session";

// ADR-006 D-P1-3: every KAVACH API call refreshes an expired platform token once; a signed-out user goes to sign-in.
installKavachFetch();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
