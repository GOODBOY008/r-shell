import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { FontFamilySelect } from '../font-family-select';
import { TERMINAL_FONT_FAMILIES } from '@/lib/font-families';
import { addCustomFont, fontFamilyFromFileName, pickFontFile, removeCustomFont } from '@/lib/custom-fonts';

// jsdom has neither FontFace nor IndexedDB: keep the pure helpers, fake the font store.
const stored: string[] = [];
vi.mock('@/lib/custom-fonts', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/custom-fonts')>();
  return {
    ...actual,
    customFontFamilies: () => stored,
    pickFontFile: vi.fn(),
    addCustomFont: vi.fn((name: string) => {
      const family = actual.fontFamilyFromFileName(name);
      stored.push(family);
      return Promise.resolve(family);
    }),
    removeCustomFont: vi.fn((family: string) => {
      stored.splice(stored.indexOf(family), 1);
      return Promise.resolve();
    }),
  };
});

Element.prototype.scrollIntoView = vi.fn();

function Harness() {
  const [value, setValue] = useState(TERMINAL_FONT_FAMILIES[0].value);
  return <FontFamilySelect value={value} options={TERMINAL_FONT_FAMILIES} onValueChange={setValue} aria-label="Font Family" />;
}

const combobox = () => screen.getByRole('combobox', { name: 'Font Family' });
const chooseAddFont = () => {
  fireEvent.keyDown(combobox(), { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('option', { name: /Add custom font/ }));
};

afterEach(() => { cleanup(); stored.length = 0; vi.clearAllMocks(); });

describe('FontFamilySelect custom fonts', () => {
  it('uploads a font, selects it, and removes it back to the default', async () => {
    vi.mocked(pickFontFile).mockResolvedValue({ name: 'MesloLGS NF Regular.ttf', data: new ArrayBuffer(8) });
    render(<Harness />);
    expect(screen.queryByRole('button', { name: /Remove custom font/ })).toBeNull();

    chooseAddFont();
    await waitFor(() => expect(combobox().textContent).toContain('MesloLGS NF Regular'));
    expect(addCustomFont).toHaveBeenCalledWith('MesloLGS NF Regular.ttf', expect.any(ArrayBuffer));

    fireEvent.click(screen.getByRole('button', { name: 'Remove custom font MesloLGS NF Regular' }));
    await waitFor(() => expect(combobox().textContent).toContain('Menlo'));
    expect(removeCustomFont).toHaveBeenCalledWith('MesloLGS NF Regular');
    expect(screen.queryByRole('button', { name: /Remove custom font/ })).toBeNull();
  });

  it('keeps the current font when the file is not a usable font', async () => {
    vi.mocked(pickFontFile).mockResolvedValue({ name: 'bad.ttf', data: new ArrayBuffer(8) });
    vi.mocked(addCustomFont).mockRejectedValueOnce(new Error('Invalid font data'));
    render(<Harness />);

    chooseAddFont();
    await waitFor(() => expect(addCustomFont).toHaveBeenCalled());
    expect(combobox().textContent).toContain('Menlo');
  });

  it('derives a CSS-safe family name from the file name', () => {
    expect(fontFamilyFromFileName('MesloLGS NF Bold Italic.ttf')).toBe('MesloLGS NF Bold Italic');
    expect(fontFamilyFromFileName("x', monospace; } body { color: red.woff2")).toBe('x monospace  body  color red');
    expect(fontFamilyFromFileName('.ttf')).toBe('Custom Font');
  });
});
