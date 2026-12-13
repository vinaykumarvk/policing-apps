import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/noto-sans-telugu/400.css";
import "@fontsource/noto-sans-telugu/600.css";
import "./i18n";
import App from "./App";
import { installShellTraceparent } from "./trace";
import "./styles.css";

// D-P7-3: each shell API call carries a fresh traceparent.
installShellTraceparent();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
