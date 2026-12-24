import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/noto-sans-telugu/400.css";
import "@fontsource/noto-sans-telugu/600.css";
import "./i18n";
import "./app.css";
import App from "./App";
import { installApiFetch } from "./api";

installApiFetch();
ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
