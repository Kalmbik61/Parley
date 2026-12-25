/** Стрелка раскрытия как в остальном Parley (`ShareDialog`): вместо маркера браузера. Родителю нужен класс `group`. */
import { ChevronDown } from 'lucide-react';

export const SUMMARY = 'flex w-fit max-w-full cursor-pointer list-none items-center gap-1 text-sm [&::-webkit-details-marker]:hidden';
export function Chevron(): JSX.Element {
  return <ChevronDown className="size-3.5 shrink-0 -rotate-90 transition-transform group-open:rotate-0" aria-hidden="true" />;
}
