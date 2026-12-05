const TRAY_PREVIEW_LIMIT = 64;
const trayPreviews = new Map<string, string>();
/**
 * The small thumbnail the tray already decoded for a picked file, so the staged chip does not
 * decode the full original (possibly a 50 MP HEIC) a second time. In memory only, newest 64.
 */
export function trayPreviewUri(fileUri: string): string | undefined {
  return trayPreviews.get(fileUri);
}
export function rememberTrayPreview(fileUri: string, previewUri: string): void {
  if (fileUri === previewUri) return;
  trayPreviews.delete(fileUri);
  trayPreviews.set(fileUri, previewUri);
  const oldest = trayPreviews.keys().next();
  if (trayPreviews.size > TRAY_PREVIEW_LIMIT && !oldest.done) trayPreviews.delete(oldest.value);
}
