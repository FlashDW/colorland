import { Component, type ReactNode } from 'react';
import { Logo } from './icons';

/** If the interface crashes, show a way back instead of a blank page. Painted pixels are safe on the server. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="fatal">
        <Logo size={28} />
        <p>Something went wrong. Your pixels are safe.</p>
        <button className="primary" onClick={() => location.reload()}>
          Reload
        </button>
        <p className="small muted">{this.state.error.message}</p>
      </div>
    );
  }
}
