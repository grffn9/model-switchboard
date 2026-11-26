/** The right-click menu: where it opens, and what it offers. No DOM, so tests can import it. */

const MARGIN = 4;

/** One axis: after the pointer if it fits, else before it, else against the far edge. */
function place(start, size, limit) {
  if (start + size <= limit - MARGIN) return start;
  if (start - size >= MARGIN) return start - size;
  return Math.max(MARGIN, limit - MARGIN - size);
}

/**
 * Where a menu opens: below and right of the pointer, flipped like a desktop menu when it would
 * spill past the window's edge, and always inside the window.
 * @param {{ x: number, y: number }} point
 * @param {{ width: number, height: number }} menu
 * @param {{ width: number, height: number }} view
 * @returns {{ left: number, top: number }}
 */
export function menuPosition(point, menu, view) {
  return {
    left: place(point.x, menu.width, view.width),
    top: place(point.y, menu.height, view.height),
  };
}

/**
 * What a session's menu offers. A running session can be renamed, but the server refuses to
 * archive or delete it until it is stopped.
 * @param {{ status: string, archived?: boolean }} session
 */
export function sessionMenuItems(session) {
  const running = session.status === "running";
  const item = (action, label, disabled = false, note = "") => ({
    action,
    label,
    danger: action === "delete",
    disabled,
    note,
  });
  return [
    item("rename", "Rename"),
    session.archived ? item("restore", "Restore") : item("archive", "Archive", running),
    item("delete", "Delete", running, running ? "Stop this session to archive or delete it." : ""),
  ];
}
