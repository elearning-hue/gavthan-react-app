// ============================================================================
// main.js — Vite entry point.
//
// app.js imports ./config-init.js first (which populates window.GH_CONFIG from
// env), so a plain static import here is safe — config is set before app.js's
// top-level code runs. We import Root and mount with the React 18 createRoot API.
// ============================================================================
import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { Root } from './app.js';

createRoot(document.getElementById('root')).render(React.createElement(Root, null));

// Keep a copy of the app for opening it with no connection (sw.js). Not in development,
// and not inside the Android app, which carries its own files.
if (import.meta.env.PROD && 'serviceWorker' in navigator && !window.Capacitor) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js').catch(function (e) { console.warn('[sw]', e); });
  });
}
