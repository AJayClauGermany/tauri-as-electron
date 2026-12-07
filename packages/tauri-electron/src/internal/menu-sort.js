/**
 * Electron's ordering of menu templates (lib/browser/api/menu-utils.ts and
 * menu.ts): `before`, `after`, `beforeGroupContaining` and
 * `afterGroupContaining` move items, within their group (items between
 * separators) and groups among themselves; adjacent and edge separators are
 * folded away first.
 */

function splitArray(items, isSeparator) {
  const groups = items.reduce((multi, item) => {
    const current = multi[multi.length - 1]
    if (isSeparator(item)) {
      if (current.length > 0) multi.push([])
    } else {
      current.push(item)
    }
    return multi
  }, [[]])
  return groups[groups.length - 1].length === 0 ? groups.slice(0, -1) : groups
}

function joinArrays(groups, separators) {
  return groups.reduce((joined, group, i) => {
    if (i > 0 && group.length) joined.push(separators.length ? separators.shift() : { type: 'separator' })
    return joined.concat(group)
  }, [])
}

function push(map, key, value) {
  if (!map.has(key)) map.set(key, [])
  map.get(key).push(value)
}

function indexOfGroupContaining(groups, id, ignore) {
  return groups.findIndex((group) => group !== ignore && group.some((item) => item.id === id))
}

function sortTopologically(order, edges) {
  const sorted = []
  const marked = new Set()
  const visit = (mark) => {
    if (marked.has(mark)) return
    marked.add(mark)
    edges.get(mark)?.forEach(visit)
    sorted.push(mark)
  }
  order.forEach(visit)
  return sorted
}

function mergeOneGroup(groups) {
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    for (const item of group) {
      for (const id of [...(item.before ?? []), ...(item.after ?? [])]) {
        const index = indexOfGroupContaining(groups, id, group)
        if (index === -1) continue
        groups[index].push(...group)
        groups.splice(i, 1)
        return true
      }
    }
  }
  return false
}

function sortItemsInGroup(group) {
  const edges = new Map()
  const index = new Map(group.map((item, i) => [item.id, i]))
  group.forEach((item, i) => {
    for (const id of item.before ?? []) if (index.has(id)) push(edges, index.get(id), i)
    for (const id of item.after ?? []) if (index.has(id)) push(edges, i, index.get(id))
  })
  return sortTopologically(group.map((_, i) => i), edges).map((i) => group[i])
}

function findGroupEdges(groups, i, edges) {
  const group = groups[i]
  for (const item of group) {
    for (const id of item.beforeGroupContaining ?? []) {
      const to = indexOfGroupContaining(groups, id, group)
      if (to !== -1) return push(edges, to, i)
    }
    for (const id of item.afterGroupContaining ?? []) {
      const to = indexOfGroupContaining(groups, id, group)
      if (to !== -1) return push(edges, i, to)
    }
  }
}

function sortGroups(groups) {
  const edges = new Map()
  groups.forEach((_, i) => findGroupEdges(groups, i, edges))
  return sortTopologically(groups.map((_, i) => i), edges).map((i) => groups[i])
}

/** Electron's sortMenuItems(). */
export function sortMenuItems(items) {
  const isSeparator = (item) => item.type === 'separator' && !item.before && !item.after && !item.beforeGroupContaining && !item.afterGroupContaining
  const separators = items.filter(isSeparator)
  const groups = splitArray(items, isSeparator)
  while (mergeOneGroup(groups));
  return joinArrays(sortGroups(groups.map(sortItemsInGroup)), separators)
}

/** Electron's removeExtraSeparators(): no separator next to another one or at either end (hidden ones stay). */
export function removeExtraSeparators(items) {
  let result = items.filter((item, i, all) => item.visible === false || item.type !== 'separator' || i === 0 || all[i - 1].type !== 'separator')
  result = result.filter((item, i, all) => item.visible === false || item.type !== 'separator' || (i !== 0 && i !== all.length - 1))
  return result
}

/** Whether a template entry is one Electron accepts: an object with a label, role or type (or a MenuItem). */
export function isValidTemplateItem(item) {
  return typeof item === 'object' && item !== null && (item.label != null || item.role != null || item.type != null || item.submenu != null)
}
