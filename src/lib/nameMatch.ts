/** Same matching rule as the eval's hallucination scorer: case-insensitive substring either way. */
export function nameMatches(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return !!x && !!y && (x.includes(y) || y.includes(x));
}
