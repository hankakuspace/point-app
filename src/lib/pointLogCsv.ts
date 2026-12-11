export function createPointLogCsv(rows: unknown[][]): string {
  const cell = (value: unknown) => {
    const text = value == null ? "" : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  return "\uFEFF" + rows.map(row => row.map(cell).join(",")).join("\n");
}
