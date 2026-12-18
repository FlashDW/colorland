import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';
import { App } from './App';
import { ErrorBoundary } from './ErrorBoundary';
import { isApp } from './native';
import { keepPageInPlace } from './pageFix';
import { carryOverOldNames } from './renamed';
import { startupMark, startupWatch } from './startupLog';

// Before anything reads what was saved on this device.
try {
  carryOverOldNames([localStorage, sessionStorage]);
} catch {
  // (This browser has no storage for pages at all.)
}
startupMark('page script running');
startupWatch();

keepPageInPlace();
// The iPhone app behaves like an app, not a page (see .native-app in styles.css).
if (isApp) document.documentElement.classList.add('native-app');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
