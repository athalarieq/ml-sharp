import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/globals.css";
import { App } from "./App";
import { PhoneRemotePage } from "./components/PhoneRemotePage";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

const isRemoteRoute =
  window.location.pathname === "/remote" ||
  window.location.pathname === "/remote/";

createRoot(rootEl).render(
  <StrictMode>{isRemoteRoute ? <PhoneRemotePage /> : <App />}</StrictMode>,
);
