/** Календарный день там, где сидит человек: `toISOString` даёт день по UTC и ночью отстаёт или убегает. */
export function localDay(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
