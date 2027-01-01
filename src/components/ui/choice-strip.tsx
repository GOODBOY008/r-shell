import { useId, type ReactNode } from 'react';
import '@/styles/choice-strip.css';

interface ChoiceStripProps<T extends string> {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; description?: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
  compact?: ReactNode;
  cards?: boolean;
}

/** The compact control and the radio buttons edit the same draft. */
export function ChoiceStrip<T extends string>({ label, value, options, onChange, disabled, compact, cards }: ChoiceStripProps<T>) {
  const group = useId();
  return <fieldset className="choice-strip" data-compact-control={compact ? true : undefined}>
    <legend className="sr-only">{label}</legend>
    {compact && <div className="choice-compact">{compact}</div>}
    <div className="choice-options" data-cards={cards || undefined}>
      {options.map(option => <label key={option.value}>
        <input type="radio" className="sr-only" name={group} value={option.value} checked={value === option.value}
          disabled={disabled} aria-label={option.label} onChange={() => onChange(option.value)} />
        <span>{option.label}</span>
        {option.description && <small>{option.description}</small>}
      </label>)}
    </div>
  </fieldset>;
}
