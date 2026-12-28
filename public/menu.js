/**
 * The right-click menu: where it opens, what it offers and how its keys move. No DOM, so tests can
 * import it.
 */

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

/**
 * The item a key moves to from the one at `index`, or null for a key that doesn't move. Past
 * either end it wraps round. An `index` of -1 means no item has focus.
 * @param {string} key
 * @param {number} index
 * @param {number} count
 * @returns {number | null}
 */
export function nextMenuItem(key, index, count) {
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return index > 0 ? index - 1 : count - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
