/**
 * A file's size as a person reads it (O-12): bytes under 1 KB, else KB, MB or GB to one truncated decimal with ".0"
 * dropped. 20,971,529 bytes is "20 MB". Whole-number arithmetic only; this is display, not a statutory figure.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} bytes`;
  const [unit, label] = bytes < 1024 ** 2 ? [1024, 'KB'] : bytes < 1024 ** 3 ? [1024 ** 2, 'MB'] : [1024 ** 3, 'GB'];
  const whole = Math.floor(bytes / unit);
  const tenth = Math.floor(((bytes % unit) * 10) / unit);
  return `${String(whole)}${tenth === 0 ? '' : `.${String(tenth)}`} ${label}`;
}
