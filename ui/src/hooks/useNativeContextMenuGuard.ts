import { useEffect } from "react";
import { isTextEntryElement } from "../interaction/textEntry";

/** The webview's own right-click menu ("Reload", "Inspect Element") is not Mosh's: a Reload
 *  there throws away the page state mid-session. Suppress it everywhere except a field you
 *  type into, where it is the system's cut / copy / paste / spelling menu.
 *
 *  Bubble phase on window, so every in-app handler (a clip's menu, the arrangement's) has
 *  already run and opened whatever it opens; this only stops the native one. */
export function suppressNativeContextMenu(e: Event): void {
  if (isTextEntryElement(e.target)) return;
  e.preventDefault();
}

export function useNativeContextMenuGuard(): void {
  useEffect(() => {
    window.addEventListener("contextmenu", suppressNativeContextMenu);
    return () => window.removeEventListener("contextmenu", suppressNativeContextMenu);
  }, []);
}
