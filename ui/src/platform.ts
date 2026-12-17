/** On a Mac a ctrl-click is a right-click: its menu opens, and the press that comes with it
 *  must not select or drag anything. On the other systems ctrl-click adds to the selection. */
export const isMacCtrlClick = (e: { ctrlKey: boolean }): boolean =>
  e.ctrlKey && typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
