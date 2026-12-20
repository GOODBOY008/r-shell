import { createContext, useContext, useLayoutEffect, useRef } from 'react';

export interface EditorHandle {
  isDirty: () => boolean;
  save: () => Promise<boolean>;
  focus: () => void;
}

interface EditorTabsContextValue {
  register: (tabId: string, editor: EditorHandle) => () => void;
  reportDirty: (tabId: string, dirty: boolean) => void;
  dirtyTabIds: ReadonlySet<string>;
  confirmCloseTabs: (tabIds: string[]) => Promise<boolean>;
  focusTab: (tabId: string) => void;
}

export const EditorTabsContext = createContext<EditorTabsContextValue | null>(null);

export function useEditorTabs() {
  return useContext(EditorTabsContext);
}

/** Registers a mounted editor without replacing its handle as the user types. */
export function useEditorTab(tabId: string | undefined, dirty: boolean, save: () => Promise<boolean>, focus: () => void) {
  const context = useEditorTabs();
  const register = context?.register;
  const reportDirty = context?.reportDirty;
  const latest = useRef({ dirty, save, focus });
  useLayoutEffect(() => { latest.current = { dirty, save, focus }; }, [dirty, save, focus]);
  useLayoutEffect(() => {
    if (!tabId || !register) return;
    return register(tabId, {
      isDirty: () => latest.current.dirty,
      save: () => latest.current.save(),
      focus: () => latest.current.focus(),
    });
  }, [tabId, register]);
  useLayoutEffect(() => {
    if (tabId) reportDirty?.(tabId, dirty);
  }, [tabId, dirty, reportDirty]);
}
