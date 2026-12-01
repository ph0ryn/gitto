const dateTimeFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatDateTime(seconds: number) {
  return dateTimeFormat.format(new Date(seconds * 1000));
}

// Binary units match the "2 MiB" preview and "256 KiB" highlighting limits
// stated elsewhere in the UI.
const SIZE_UNITS = ["B", "KiB", "MiB", "GiB"] as const;

/** Content limit the server applies to previews and diff text. */
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

export function formatBytes(size: number | null) {
  if (size === null) return "";
  let value = size;
  let unit = 0;
  while (unit < SIZE_UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : Number(value.toFixed(1))} ${SIZE_UNITS[unit]}`;
}
