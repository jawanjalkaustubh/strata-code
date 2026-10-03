import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';

/**
 * Without this, any render-phase throw unmounted the tree and left a black
 * frameless window: the app looked hung rather than crashed, so the natural
 * reaction was to force-quit. Inline styles only - the panel must not depend
 * on anything the crash may have taken with it.
 */
class RendererErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    // The editor buffers died with the tree, so main's unsaved-work flag now
    // guards edits that no longer exist and would prompt on quit.
    try { (window as any).api?.setDirty?.(false); } catch {}
    console.error('Strata renderer crashed:', error);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, fontFamily: 'system-ui, sans-serif', color: '#e2e8f0', background: '#0b0f14', height: '100vh' }}>
          <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>Strata Code hit an unexpected error</h1>
          <p style={{ fontSize: 13, color: '#94a3b8', margin: '0 0 16px', maxWidth: 560 }}>
            The window has to be reloaded. The transcript and any unsaved editor buffers are lost;
            files already written to disk are untouched.
          </p>
          <pre style={{ fontSize: 11, color: '#f87171', whiteSpace: 'pre-wrap', maxWidth: 720, margin: '0 0 16px' }}>
            {String(this.state.error?.message ?? this.state.error)}
          </pre>
          <button
            onClick={() => window.location.reload()}
            style={{ padding: '6px 14px', fontSize: 13, borderRadius: 6, border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer' }}
          >
            Reload Strata
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RendererErrorBoundary>
      <App />
    </RendererErrorBoundary>
  </React.StrictMode>
);
