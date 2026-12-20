import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

// Ignore known benign browser/preview-iframe rejections (aborted requests, disabled HMR sockets)
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason as { name?: string; message?: string } | undefined;
  const message =
    typeof reason?.message === 'string'
      ? reason.message
      : typeof event.reason === 'string'
        ? event.reason
        : '';

  if (
    reason?.name === 'AbortError' ||
    reason?.name === 'NotAllowedError' ||
    /aborted|websocket|hmr|resizeobserver|play\(\) request was interrupted/i.test(
      message
    )
  ) {
    event.preventDefault();
  }
});

window.addEventListener('error', (event) => {
  if (
    typeof event.message === 'string' &&
    /resizeobserver loop|script error/i.test(event.message)
  ) {
    event.preventDefault();
  }
});

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
