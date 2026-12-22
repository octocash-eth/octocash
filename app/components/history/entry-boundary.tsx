import { Component, type ReactNode } from "react";
import type { HistoryEntry } from "~/lib/history-entry";

interface EntryBoundaryProps {
  entry: HistoryEntry;
  /** Shown when the children throw while they draw or load, until the entry changes. */
  fallback: ReactNode;
  children: ReactNode;
}

interface EntryBoundaryState {
  hasFailed: boolean;
  entry?: HistoryEntry;
}

/** Keeps what goes wrong in one entry away from everything around it. */
export class EntryBoundary extends Component<EntryBoundaryProps, EntryBoundaryState> {
  state: EntryBoundaryState = { hasFailed: false };

  static getDerivedStateFromError() {
    return { hasFailed: true };
  }

  static getDerivedStateFromProps({ entry }: EntryBoundaryProps, state: EntryBoundaryState) {
    return entry === state.entry ? null : { hasFailed: false, entry };
  }

  render() {
    return this.state.hasFailed ? this.props.fallback : this.props.children;
  }
}
