import { render } from "preact";
import { App } from "./App";
import { injectStoredPreconnects, loadBootstrap } from "./lib/client/bootstrap";
import "./styles/globals.css";

// Immediately open DNS/TCP/TLS connections to the user's Bluesky PDS and
// Mastodon instance using last-known origins before /api/bootstrap even returns.
injectStoredPreconnects();

// Start the single Edge-backed /api/bootstrap request on tick 0 (when not on /login).
if (window.location.pathname !== "/login") {
  void loadBootstrap();
}

render(<App />, document.getElementById("root")!);

// Register the Static App Shell Service Worker in production builds.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
