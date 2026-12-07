import { useEffect, useState } from 'react';

/** Перерисовка раз в секунду, пока `active`; без активной записи таймера нет. */
export function useSecondTick(active: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
