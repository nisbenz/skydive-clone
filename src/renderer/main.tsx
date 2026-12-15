import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { SkylineWidget } from "./components/SkylineWidget";
import { DesktopOverlay } from "./components/DesktopOverlay";

function App() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view") ?? "widget";

  document.body.classList.add("view-transparent");
  document.title = view === "overlay" ? "Skyline Overlay" : "Skyline Widget";

  if (view === "overlay") {
    return <DesktopOverlay />;
  }
  return <SkylineWidget />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
