import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SettingsModal } from '../settings-modal';
import { addCustomFont, customFontValue, ensureCustomFont, pickFontFile, removeCustomFonts, type CustomFont } from '@/lib/custom-fonts';
import { DEFAULT_EDITOR_CONFIG, loadEditorConfig } from '@/lib/editor-config';
import { defaultAppearanceSettings, loadAppearanceSettings } from '@/lib/terminal-config';
import { notify } from '@/lib/notifications';

// Exercise the actual settings dialog, both pickers, and the saved preferences.
// The browser font registry and file dialog are the boundaries jsdom lacks.
let fonts: readonly CustomFont[] = [];
const listeners = new Set<() => void>();
vi.mock('@/lib/custom-fonts', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/custom-fonts')>(),
  getCustomFonts: () => fonts,
  subscribeCustomFonts: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  ensureCustomFont: vi.fn().mockResolvedValue(undefined),
  pickFontFile: vi.fn(),
  addCustomFont: vi.fn(),
  removeCustomFonts: vi.fn(),
}));
vi.mock('@/lib/notifications', () => ({ notify: { error: vi.fn() } }));

const id = 'rshell-font-meslo';
const meslo: CustomFont = { id, label: 'MesloLGS NF Regular', value: customFontValue(id) };
const file = { name: 'MesloLGS NF Regular.ttf', data: new ArrayBuffer(8) };

function selectFontOption(name: string | RegExp, picker = screen.getByRole('combobox', { name: 'Font Family' })) {
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('option', { name }));
}

function clickButton(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function expectSelection(label: string) {
  expect(screen.getByRole('combobox', { name: 'Font Family' }).textContent).toBe(label);
}

function seedSharedFont() {
  fonts = [meslo];
  for (const key of ['terminalAppearance', 'rshell-editor-config']) {
    localStorage.setItem(key, JSON.stringify({ fontFamily: meslo.value }));
  }
}

beforeEach(() => {
  fonts = [];
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.mocked(pickFontFile).mockResolvedValue(file);
  vi.mocked(addCustomFont).mockImplementation(async () => {
    fonts = [meslo];
    for (const listener of listeners) listener();
    return meslo;
  });
  vi.mocked(removeCustomFonts).mockImplementation(async ids => {
    fonts = fonts.filter(font => !ids.includes(font.id));
    for (const listener of listeners) listener();
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('custom fonts in settings', () => {
  it('shares an uploaded font across pickers and saves its identifier for both', async () => {
    const onClose = vi.fn();
    render(<SettingsModal open onOpenChange={onClose} />);
    selectFontOption(/Add custom font/);
    await waitFor(() => expectSelection(meslo.label));
    expect(addCustomFont).toHaveBeenCalledWith(file.name, file.data);
    clickButton('Editor');
    selectFontOption(meslo.label);
    await waitFor(() => expectSelection(meslo.label));
    expect(ensureCustomFont).toHaveBeenCalledWith(meslo.value);
    clickButton('Save Settings');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(loadAppearanceSettings().fontFamily).toBe(meslo.value);
    expect(loadEditorConfig().fontFamily).toBe(meslo.value);
  });

  it('distinguishes two uploads with the same name as a preset', async () => {
    fonts = ['rshell-font-11111111', 'rshell-font-22222222'].map(id => ({
      id, label: 'JetBrains Mono', value: customFontValue(id),
    }));
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Font Family' }), { key: 'ArrowDown' });
    const matches = screen.getAllByRole('option', { name: /^JetBrains Mono/ });
    expect(new Set(matches.map(option => option.textContent)).size).toBe(3);
    fireEvent.click(screen.getByRole('option', { name: /^JetBrains Mono.*22222222/ }));
    await waitFor(() => expect(ensureCustomFont).toHaveBeenCalledWith(fonts[1].value));
    clickButton('Save Settings');
    await waitFor(() => expect(loadAppearanceSettings().fontFamily).toBe(fonts[1].value));
  });

  it('keeps the current selection when font validation fails', async () => {
    vi.mocked(addCustomFont).mockRejectedValueOnce(new Error('Invalid font data'));
    render(<SettingsModal open onOpenChange={vi.fn()} />);
    selectFontOption(/Add custom font/);
    await waitFor(() => expect(notify.error).toHaveBeenCalled());
    expectSelection('Menlo');
    expect(screen.queryByRole('button', { name: /Remove custom font/ })).toBeNull();
  });

  it('cancels a staged removal and restores both font selections on reopen', async () => {
    seedSharedFont();
    const onClose = vi.fn();
    const view = render(<SettingsModal open onOpenChange={onClose} />);
    clickButton(`Remove custom font ${meslo.label}`);
    expectSelection('Menlo');
    clickButton('Editor');
    expectSelection('JetBrains Mono');
    clickButton('Cancel');
    expect(onClose).toHaveBeenCalledWith(false);
    expect(removeCustomFonts).not.toHaveBeenCalled();
    expect(loadAppearanceSettings().fontFamily).toBe(meslo.value);
    expect(loadEditorConfig().fontFamily).toBe(meslo.value);
    view.rerender(<SettingsModal open={false} onOpenChange={onClose} />);
    view.rerender(<SettingsModal open onOpenChange={onClose} />);
    await waitFor(() => expectSelection(meslo.label));
    clickButton('Terminal');
    expectSelection(meslo.label);
    expect(screen.getByRole('button', { name: `Remove custom font ${meslo.label}` })).toBeTruthy();
  });

  it('cancels a staged removal when the same content is uploaded again', async () => {
    // Content dedupe returns the same id for a re-import. If the pending
    // removal survived, Save would delete the family the user just selected.
    seedSharedFont();
    const onClose = vi.fn();
    render(<SettingsModal open onOpenChange={onClose} />);
    clickButton(`Remove custom font ${meslo.label}`);
    expectSelection('Menlo');

    selectFontOption(/Add custom font/);
    await waitFor(() => expectSelection(meslo.label));
    expect(addCustomFont).toHaveBeenCalledWith(file.name, file.data);

    clickButton('Save Settings');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(removeCustomFonts).not.toHaveBeenCalled();
    expect(loadAppearanceSettings().fontFamily).toBe(meslo.value);
  });

  it.each(['Terminal', 'Editor', 'search results'])('honors a later removal in %s while a re-import is pending', async section => {
    seedSharedFont();
    let finishUpload!: (font: CustomFont) => void;
    vi.mocked(addCustomFont).mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
    const onClose = vi.fn();
    render(<SettingsModal open onOpenChange={onClose} />);

    // Search shows both pickers at once. Start in the terminal picker and
    // remove from the editor picker while the terminal picker is still mounted.
    if (section === 'search results') {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Font Family' } });
    }
    const pickers = screen.getAllByRole('combobox', { name: 'Font Family' });
    selectFontOption(/Add custom font/, pickers[0]);
    await waitFor(() => expect(addCustomFont).toHaveBeenCalled());
    if (section === 'Editor') clickButton('Editor');
    const removeButtons = screen.getAllByRole('button', { name: `Remove custom font ${meslo.label}` });
    fireEvent.click(removeButtons[section === 'search results' ? 1 : 0]);
    await act(async () => { finishUpload(meslo); });

    clickButton('Save Settings');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(removeCustomFonts).toHaveBeenCalledWith([id]);
    expect(loadAppearanceSettings().fontFamily).toBe(defaultAppearanceSettings.fontFamily);
    expect(loadEditorConfig().fontFamily).toBe(DEFAULT_EDITOR_CONFIG.fontFamily);
  });

  it('keeps a font while a saved preference still references it after a write failure', async () => {
    seedSharedFont();
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'terminalAppearance') throw new Error('Storage unavailable');
      write.call(this, key, value);
    });
    const onClose = vi.fn();
    render(<SettingsModal open onOpenChange={onClose} />);
    clickButton(`Remove custom font ${meslo.label}`);
    clickButton('Save Settings');
    await waitFor(() => expect(notify.error).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(removeCustomFonts).not.toHaveBeenCalled();
    expect(loadAppearanceSettings().fontFamily).toBe(meslo.value);
  });

  it('saves both fallback selections and allows retry when font deletion fails', async () => {
    seedSharedFont();
    vi.mocked(removeCustomFonts).mockRejectedValueOnce(new Error('Storage unavailable'));
    const onClose = vi.fn();
    render(<SettingsModal open onOpenChange={onClose} />);
    clickButton('Editor');
    clickButton(`Remove custom font ${meslo.label}`);
    clickButton('Save Settings');
    await waitFor(() => expect(notify.error).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(fonts).toEqual([meslo]);
    expect(loadAppearanceSettings().fontFamily).toBe(defaultAppearanceSettings.fontFamily);
    expect(loadEditorConfig().fontFamily).toBe(DEFAULT_EDITOR_CONFIG.fontFamily);
    clickButton('Save Settings');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(removeCustomFonts).toHaveBeenLastCalledWith([id]);
    expect(fonts).toEqual([]);
    expect(loadAppearanceSettings().fontFamily).toBe(defaultAppearanceSettings.fontFamily);
    expect(loadEditorConfig().fontFamily).toBe(DEFAULT_EDITOR_CONFIG.fontFamily);
  });
});
