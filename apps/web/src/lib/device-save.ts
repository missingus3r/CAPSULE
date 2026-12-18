/**
 * Saving a file inside the Android app (apps/android).
 *
 * A WebView does not handle `<a download>` with a blob URL: the click does
 * nothing. Inside the native app the file goes straight to the phone's
 * Downloads folder (the app's own DownloadSaver plugin, MediaStore on Android
 * 10+). If that is not possible it is handed to the share sheet instead. In a
 * browser this returns false and the caller keeps its ordinary download.
 */
type CapacitorGlobal = { isNativePlatform?: () => boolean };

export type DeviceSave = "downloads" | "shared" | false;

export function isNativeApp(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  return Boolean(cap?.isNativePlatform?.());
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

interface DownloadSaverPlugin {
  save(options: {
    filename: string;
    mimeType: string;
    data: string;
  }): Promise<{ uri: string }>;
}

export async function saveOnDevice(
  blob: Blob,
  filename: string,
): Promise<DeviceSave> {
  if (!isNativeApp()) return false;
  const safeName =
    filename.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_").trim() || "capsule";
  const data = await blobToBase64(blob);

  try {
    const { registerPlugin } = await import("@capacitor/core");
    const saver = registerPlugin<DownloadSaverPlugin>("DownloadSaver");
    await saver.save({
      filename: safeName,
      mimeType: blob.type || "application/octet-stream",
      data,
    });
    return "downloads";
  } catch {
    // Older Android, or Downloads refused: fall back to the share sheet.
  }

  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import("@capacitor/filesystem"),
    import("@capacitor/share"),
  ]);
  const { uri } = await Filesystem.writeFile({
    path: safeName,
    data,
    directory: Directory.Cache,
  });
  try {
    await Share.share({ title: safeName, files: [uri] });
  } catch {
    // Closing the share sheet is not a failure: the person changed their mind.
  }
  return "shared";
}
