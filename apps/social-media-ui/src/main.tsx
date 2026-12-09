import React from "react";
import ReactDOM from "react-dom/client";
import { initErrorReporting } from "@puda/shared/error-reporting";
import { ErrorBoundary } from "./ErrorBoundary";
import { ToastProvider } from "@puda/shared";
import App from "./App";
import { installAppFetch } from "./platformAuth";
import "@fontsource/noto-sans-telugu/400.css";
import "@fontsource/noto-sans-telugu/600.css";
import "./i18n";
import "./design-system.css";

initErrorReporting({
  dsn: import.meta.env.VITE_SENTRY_DSN,
  environment: import.meta.env.MODE,
  app: "social-media-ui",
});

// ADR-006 D-P1-3: every API call refreshes an expired platform token once; a signed-out user goes to platform sign-in.
installAppFetch();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
