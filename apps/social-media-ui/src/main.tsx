import React from "react";
import ReactDOM from "react-dom/client";
import { initErrorReporting } from "@puda/shared/error-reporting";
import { ErrorBoundary } from "./ErrorBoundary";
import { ToastProvider } from "@puda/shared";
import App from "./App";
import "@fontsource/noto-sans-telugu/400.css";
import "@fontsource/noto-sans-telugu/600.css";
import "./i18n";
import "./design-system.css";

initErrorReporting({
  dsn: import.meta.env.VITE_SENTRY_DSN,
  environment: import.meta.env.MODE,
  app: "social-media-ui",
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
