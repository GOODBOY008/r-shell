import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { notify } from '@/lib/notifications';
import { normalizeFontFamily, type FontFamilyOption } from '@/lib/font-families';
import { addCustomFont, ensureCustomFont, pickFontFile, type CustomFont } from '@/lib/custom-fonts';
import { Button } from './ui/button';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from './ui/select';

export interface CustomFontPickerProps {
  customFonts: readonly CustomFont[];
  onRemoveFont: (font: CustomFont) => void;
  /** The returned callback accepts a completed upload if it still applies to these settings. */
  beginFontUpload?: () => (font: CustomFont) => boolean;
}

interface FontFamilySelectProps extends CustomFontPickerProps {
  value: string;
  options: readonly FontFamilyOption[];
  onValueChange: (value: string) => void;
  'aria-label': string;
}

const ADD_FONT = '__add-custom-font__';

export function FontFamilySelect({ value, options, customFonts, onRemoveFont, beginFontUpload, onValueChange, 'aria-label': label }: FontFamilySelectProps) {
  const { t } = useTranslation();
  // Old uploads used the same CSS family as installed presets. A saved
  // preference may use the preset's canonical spelling, with different quotes.
  const uploads = customFonts.map(font => ({ ...font, value: normalizeFontFamily(font.value, options) }));
  const presets = options.filter(option => !uploads.some(font => font.value === option.value));
  const choices = [...uploads.map(font => {
    const duplicate = presets.some(preset => preset.label === font.label)
      || uploads.some(other => other.id !== font.id && other.label === font.label);
    return { value: font.value, label: duplicate ? `${font.label} (${font.id.slice(-8)})` : font.label };
  }), ...presets];
  const currentValue = normalizeFontFamily(value, options);
  const selected = choices.find(option => option.value === currentValue);
  const selectedCustom = customFonts.find(font => normalizeFontFamily(font.value, options) === currentValue);

  // A slow picker or font load must not change a newer selection or a
  // different settings session after this control has unmounted.
  const selection = useRef(0);
  useEffect(() => () => { selection.current++; }, []);

  const chooseFont = async (next: string) => {
    const request = ++selection.current;
    try {
      if (next === ADD_FONT) {
        const acceptUpload = beginFontUpload?.();
        const file = await pickFontFile();
        if (!file || request !== selection.current) return;
        const font = await addCustomFont(file.name, file.data);
        if (request !== selection.current || acceptUpload?.(font) === false) return;
        next = font.value;
      } else {
        const upload = customFonts.find(font => normalizeFontFamily(font.value, options) === next);
        if (upload) {
          await ensureCustomFont(upload.value);
          next = upload.value;
        }
      }
      if (request === selection.current) onValueChange(next);
    } catch (error) {
      if (request === selection.current) {
        notify.error(t('fontFamilySelect.loadError'), {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  return (
    <div className="flex gap-2">
      <Select value={currentValue} onValueChange={next => { void chooseFont(next); }}>
        <SelectTrigger aria-label={label}>
          <SelectValue>{selected?.label ?? value}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ADD_FONT}>
            <span className="flex items-center gap-2"><Plus className="size-4" />{t('fontFamilySelect.add')}</span>
          </SelectItem>
          <SelectSeparator />
          {!selected && <SelectItem value={currentValue}>{value}</SelectItem>}
          {choices.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
      {selectedCustom && (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0 text-destructive hover:text-destructive"
          aria-label={t('fontFamilySelect.remove', { name: selectedCustom.label })}
          title={t('fontFamilySelect.remove', { name: selectedCustom.label })}
          onClick={() => onRemoveFont(selectedCustom)}
        >
          <Trash2 className="size-4" />
        </Button>
      )}
    </div>
  );
}
