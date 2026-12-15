import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initPerf } from './lib/perf';
import './styles/tokens.css';

// Boot safety net: without an app-level boundary, a throw during the first
// render unmounts the whole tree and leaves a blank screen. Show a flat,
// theme-token surface (no glow, no shadow) with a reload path instead.
class BootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('Mark failed to start:', error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--bg)',
          color: 'var(--text-secondary)',
          fontFamily: 'var(--font-sans)',
          fontSize: 14,
          padding: 16,
        }}
      >
        <div
          style={{
            border: '1px solid var(--stroke-primary)',
            borderRadius: 22,
            padding: '20px 24px',
            textAlign: 'center',
          }}
        >
          <p style={{ margin: '0 0 12px' }}>Mark couldn&apos;t start.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              background: 'var(--fill-primary)',
              color: 'var(--fill-primary-on)',
              border: '1px solid var(--stroke-primary)',
              borderRadius: 999,
              padding: '8px 16px',
              font: 'inherit',
              cursor: 'pointer',
            }}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

// Decide the performance tier once, before first paint, so the app never
// starts at a fidelity the machine can't sustain. A probe failure must not
// abort boot — usePerf()/getPerf() fall back to computed defaults later.
try {
  initPerf();
} catch (err) {
  console.error('Perf probe failed; continuing with defaults.', err);
}

const rootEl = document.getElementById('root');
if (rootEl) {
  // Clear the static boot fallback from index.html before mounting (avoids
  // React's non-empty-container warning and any duplicate first paint).
  rootEl.replaceChildren();
  try {
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <BootErrorBoundary>
          <App />
        </BootErrorBoundary>
      </React.StrictMode>
    );
  } catch (err) {
    // Synchronous mount failure (render errors go to BootErrorBoundary):
    // restore the static fallback instead of leaving a cleared, blank #root.
    console.error('Mark failed to start:', err);
    const fallback = document.createElement('div');
    fallback.className = 'boot-fallback';
    fallback.setAttribute('role', 'status');
    fallback.textContent = 'Loading Mark…';
    rootEl.replaceChildren(fallback);
  }
} else {
  console.error('Mark boot failed: #root element not found.');
}
