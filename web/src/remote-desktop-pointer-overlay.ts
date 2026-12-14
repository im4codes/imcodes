/**
 * Which pointer positions belong to the remote desktop, and which belong to a
 * window floating above it.
 *
 * The desktop forwards pointer movement from a WINDOW-level capture listener
 * that decides purely by coordinates, deliberately ignoring `event.target`:
 * pointer capture retargets events to whichever element is being dragged, so
 * target ownership cannot answer "is the pointer over the desktop?".
 *
 * That was fine while nothing of ours was painted on top. The file transfer
 * panel now covers the whole desktop while it is open, so without this guard
 * every pointer move over it would still be driving the remote cursor -- the
 * remote screen flickered and its window edges lit up.
 *
 * Hit-testing resolves both concerns at once: it is pure geometry, so it does
 * not inherit the pointer-capture problem, and it respects occlusion, so it
 * knows the window is in front.
 */

/**
 * Floating children painted over the presented desktop. Pointer input must not
 * fall through these into the remote machine.
 */
export const REMOTE_DESKTOP_OVERLAY_CLASS = 'remote-desktop-file-window';
export const REMOTE_DESKTOP_MENUBAR_RESTORE_CLASS = 'remote-desktop-menubar-restore';
export const REMOTE_DESKTOP_POINTER_OVERLAY_CLASS = 'remote-desktop-pointer-overlay';

const OVERLAY_CLASSES = [
  REMOTE_DESKTOP_POINTER_OVERLAY_CLASS,
  REMOTE_DESKTOP_OVERLAY_CLASS,
  REMOTE_DESKTOP_MENUBAR_RESTORE_CLASS,
] as const;

export function hasVisibleRemoteDesktopOverlay(
  doc: Pick<Document, 'getElementsByClassName'> | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc || typeof doc.getElementsByClassName !== 'function') return true;
  return OVERLAY_CLASSES.some((cls) => doc.getElementsByClassName(cls).length > 0);
}

export function isPointOverRemoteDesktopOverlay(
  clientX: number,
  clientY: number,
  elementAtPoint?: (x: number, y: number) => Element | null,
): boolean {
  if (!elementAtPoint && !hasVisibleRemoteDesktopOverlay()) {
    return false;
  }
  const resolveElement = elementAtPoint ?? ((x, y) => (
    typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
      ? document.elementFromPoint(x, y)
      : null
  ));
  const element = resolveElement(clientX, clientY);
  return Boolean(
    element
    && typeof element.closest === 'function'
    && OVERLAY_CLASSES.some((cls) => Boolean(element.closest(`.${cls}`))),
  );
}
