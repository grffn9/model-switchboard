/** The sidebar's session grouping, kept free of the DOM so it can be tested in Node. */

/**
 * @template {{ folder: string | null }} T
 * @typedef {object} SessionGroup
 * @property {string} key Stable id for remembering whether the group is folded.
 * @property {string | null} folder Where a session started from the group works; null is a chat.
 * @property {string} name
 * @property {string} title
 * @property {T[]} list
 */

/**
 * A folder's last path segment, on any OS's separators.
 * @param {string} folder
 * @returns {string}
 */
export function folderLabel(folder) {
  return (
    folder
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? folder
  );
}

/**
 * The sessions one sidebar view lists: the main list or the archived ones, narrowed by a filter.
 * Every word of the filter must appear, ignoring case, in the session's title or its folder's name.
 * @template {{ title: string, folder: string | null, archived?: boolean }} T
 * @param {T[]} sessions
 * @param {string} query
 * @param {boolean} archived
 * @returns {T[]}
 */
export function filterSessions(sessions, query, archived) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter((session) => {
    if (Boolean(session.archived) !== archived) return false;
    const folder = session.folder ? folderLabel(session.folder) : "";
    const haystack = `${session.title}\n${folder}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Sessions under their folder, the most recently active folder first. Chats go last. Each group's
 * `folder` is where a new session started from it works, or null for a tool-free chat.
 * @template {{ folder: string | null }} T
 * @param {T[]} sessions
 * @returns {SessionGroup<T>[]}
 */
export function groupSessions(sessions) {
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const session of sessions) {
    const key = session.folder ?? "";
    const list = groups.get(key) ?? [];
    list.push(session);
    groups.set(key, list);
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const folder of groups.keys()) {
    if (folder) counts.set(folderLabel(folder), (counts.get(folderLabel(folder)) ?? 0) + 1);
  }
  const named = [...groups].map(([folder, list]) => {
    if (!folder) {
      const title = "No folder: models only write text";
      return { key: "", folder: null, name: "Chats", title, list };
    }
    const parts = folder.split(/[\\/]+/).filter(Boolean);
    // Two folders with the same name are told apart by their parent.
    const name =
      (counts.get(folderLabel(folder)) ?? 0) > 1 ? parts.slice(-2).join("/") : folderLabel(folder);
    return { key: folder, folder, name, title: folder, list };
  });
  return [...named.filter((group) => group.key), ...named.filter((group) => !group.key)];
}

/**
 * The accessible name of a group's + button, which starts a new session in its folder.
 * @param {{ folder: string | null, name: string }} group
 * @returns {string}
 */
export function newSessionLabel(group) {
  return group.folder ? `New session in ${group.name}` : "New chat with no folder";
}

/**
 * A control in the sidebar that can hold keyboard focus: a session's row or delete button, or a
 * folder group's heading or + button. `id` is the session's id or the group's key.
 * @typedef {{ kind: string, id: string, part: string }} FocusStop
 */

/**
 * Where keyboard focus goes after the sidebar is redrawn. `before` and `after` are the focusable
 * controls in order, before and after the redraw, and `focused` is the one that had focus. Focus
 * stays on the same control, or another control of the same session or folder. If that session or
 * folder is gone, it moves to the next one of the same kind, or the one before when there is no
 * next. Null means the list has nowhere for it, or focus wasn't on the list to begin with.
 * @template {FocusStop} T
 * @param {FocusStop[]} before
 * @param {T[]} after
 * @param {FocusStop} focused
 * @returns {T | null}
 */
export function focusAfterRedraw(before, after, focused) {
  /** @param {FocusStop} a @param {FocusStop} b */
  const sameOwner = (a, b) => a.kind === b.kind && a.id === b.id;
  const at = before.findIndex((stop) => sameOwner(stop, focused) && stop.part === focused.part);
  if (at === -1) return null;
  const exact = after.find((stop) => sameOwner(stop, focused) && stop.part === focused.part);
  if (exact) return exact;
  /** @param {FocusStop[]} stops */
  const firstSurviving = (stops) => {
    for (const stop of stops) {
      if (stop.kind !== focused.kind) continue;
      const found = after.find((next) => sameOwner(next, stop));
      if (found) return found;
    }
    return null;
  };
  return (
    firstSurviving([focused]) ??
    firstSurviving(before.slice(at + 1)) ??
    firstSurviving(before.slice(0, at).reverse())
  );
}

/**
 * Whether a poll of the session list returned anything the sidebar would draw differently.
 * @param {unknown[]} previous
 * @param {unknown[]} next
 * @returns {boolean}
 */
export function sessionsChanged(previous, next) {
  return JSON.stringify(previous) !== JSON.stringify(next);
}
