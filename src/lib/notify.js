// Windows (OS) notifications + the close-to-tray switch.
// Everything here is best-effort: if a notification can't be shown, the
// in-app reminder card and chime still do their job.
import { invoke } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

let granted = null;

export async function ensureNotifyPermission() {
  try {
    let ok = await isPermissionGranted();
    if (!ok) ok = (await requestPermission()) === "granted";
    granted = ok;
    return ok;
  } catch {
    granted = false;
    return false;
  }
}

/** True when OverNote is the window the user is looking at. */
export function appIsInFront() {
  try {
    return document.visibilityState === "visible" && document.hasFocus();
  } catch {
    return false;
  }
}

export async function sendOsNotification(title, body) {
  try {
    if (granted === null) await ensureNotifyPermission();
    if (!granted) return false;
    sendNotification({ title, body });
    return true;
  } catch {
    return false;
  }
}

/** Tells the Rust side whether closing the window should hide it to the tray. */
export async function applyCloseToTray(enabled) {
  try {
    await invoke("set_close_to_tray", { enabled: !!enabled });
  } catch {
    // older build without the command — closing just quits as before
  }
}
