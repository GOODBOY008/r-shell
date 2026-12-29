import type { ComponentProps } from 'react';
import { Select, SelectContent, SelectTrigger, SelectValue } from './ui/select';

type CredentialSelectProps = Pick<ComponentProps<typeof Select>, 'value' | 'onValueChange' | 'disabled' | 'children'>
  & Pick<ComponentProps<typeof SelectTrigger>, 'id' | 'aria-label' | 'aria-describedby' | 'aria-invalid'>;

/** Keep the trigger compact beside action buttons, but show full account names
 * and fingerprints in the menu, including on narrow screens. */
export function CredentialSelect({ value, onValueChange, disabled, children, ...trigger }: CredentialSelectProps) {
  return (
    <Select value={value} onValueChange={onValueChange} disabled={disabled}>
      <SelectTrigger {...trigger} className="min-w-0 flex-1 [&>[data-slot=select-value]]:truncate">
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        collisionPadding={8}
        className="w-(--radix-select-trigger-width) min-w-[min(16rem,calc(100vw-2rem))] [overflow-wrap:anywhere]"
      >
        {children}
      </SelectContent>
    </Select>
  );
}
