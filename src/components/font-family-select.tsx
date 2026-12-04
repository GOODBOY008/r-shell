import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { notify } from '@/lib/notifications';
import type { FontFamilyOption } from '@/lib/font-families';
import { addCustomFont, customFontFamilies, customFontValue, pickFontFile, removeCustomFont } from '@/lib/custom-fonts';
import { Button } from './ui/button';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from './ui/select';

interface FontFamilySelectProps {
  value: string;
  options: readonly FontFamilyOption[];
  onValueChange: (value: string) => void;
  'aria-label': string;
}

const ADD_FONT = '__add-custom-font__';

export function FontFamilySelect({ value, options, onValueChange, 'aria-label': label }: FontFamilySelectProps) {
  const { t } = useTranslation();
  const [custom, setCustom] = useState(() => [...customFontFamilies()]);
  const all = [...custom.map(family => ({ value: customFontValue(family), label: family })), ...options];
  const selected = all.find(option => option.value === value);
  const selectedCustom = custom.find(family => customFontValue(family) === value);

  const addFont = async () => {
    try {
      const file = await pickFontFile();
      if (!file) return;
      const family = await addCustomFont(file.name, file.data);
      setCustom([...customFontFamilies()]);
      onValueChange(customFontValue(family));
    } catch (err) {
      notify.error(t('fontFamilySelect.loadError'), { description: String(err) });
    }
  };

  // ponytail: no confirm dialog; a removed font is one re-upload away.
  const removeFont = async (family: string) => {
    try {
      await removeCustomFont(family);
      setCustom([...customFontFamilies()]);
      onValueChange(options[0].value);
    } catch (err) {
      notify.error(t('fontFamilySelect.removeError'), { description: String(err) });
    }
  };

  return (
    <div className="flex gap-2">
      <Select value={value} onValueChange={next => { if (next === ADD_FONT) void addFont(); else onValueChange(next); }}>
        <SelectTrigger aria-label={label}>
          <SelectValue>{selected?.label ?? value}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ADD_FONT}>
            <span className="flex items-center gap-2"><Plus className="size-4" />{t('fontFamilySelect.add')}</span>
          </SelectItem>
          <SelectSeparator />
          {!selected && <SelectItem value={value}>{value}</SelectItem>}
          {all.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
      {selectedCustom && (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="shrink-0 text-destructive hover:text-destructive"
          aria-label={t('fontFamilySelect.remove', { name: selectedCustom })}
          title={t('fontFamilySelect.remove', { name: selectedCustom })}
          onClick={() => { void removeFont(selectedCustom); }}
        >
          <Trash2 className="size-4" />
        </Button>
      )}
    </div>
  );
}
