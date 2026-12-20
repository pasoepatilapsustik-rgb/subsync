import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

// Global client-side handlers to prevent noisy unhandled promise rejections
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as { name?: string; message?: string } | undefined;
  // Ignore intentional request aborts
  if (reason?.name === 'AbortError') {
    event.preventDefault();
    return;
  }
  console.error(
    '[SUBSYNC:unhandledrejection]',
    reason?.message ?? String(event.reason ?? 'Unknown rejection')
  );
  event.preventDefault();
});

window.addEventListener('error', (event) => {
  // Ignore harmless ResizeObserver loop notices triggered by responsive media controls
  if (
    typeof event.message === 'string' &&
    event.message.includes('ResizeObserver loop')
  ) {
    return;
  }
  console.error('[SUBSYNC:error]', event.message);
});

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
