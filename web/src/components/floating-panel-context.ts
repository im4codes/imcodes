import { createContext } from 'preact';
import { useContext } from 'preact/hooks';

export const FloatingPanelMinimizedContext = createContext(false);

export function useFloatingPanelMinimized(): boolean {
  return useContext(FloatingPanelMinimizedContext);
}
