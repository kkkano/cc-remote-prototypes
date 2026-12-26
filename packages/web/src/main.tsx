import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { conn } from './lib/conn.ts';
import { registerServiceWorker } from './lib/pwa.ts';
import { initTheme } from './lib/theme.ts';
import { trackTouchFeedback } from './lib/touch.ts';
import { trackViewport } from './lib/viewport.ts';
import './styles.css';

initTheme();
trackTouchFeedback();
trackViewport();
registerServiceWorker();
conn.start();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') conn.wake();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
