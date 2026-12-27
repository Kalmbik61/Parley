/** Клавиша рядом с действием. Диктору её называет `aria-keyshortcuts` самой кнопки. */
export const KeyHint = ({ children }: { children: React.ReactNode }): JSX.Element =>
  <kbd aria-hidden="true" className="ml-1.5 rounded bg-foreground/10 px-1.5 font-sans text-[10px]">{children}</kbd>;
