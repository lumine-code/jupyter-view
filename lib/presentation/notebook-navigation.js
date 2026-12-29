// Each observer owns its tree. Shared heading descriptions can be cached by
// the editor, while current and visible state stay local to each subscription.
class NotebookNavigation {
  constructor() {
    this.headings = null;
    this.headers = [];
  }

  update(headings, activeCellIndex, visibleCellIndexes) {
    const structural = this.headings !== headings;
    const visible = new Set(visibleCellIndexes);
    let stateChanges;
    if (structural) {
      this.headings = headings;
      this.byCell = new Map();
      this.headers = buildNavigationTree(headings, activeCellIndex, visible, this.byCell);
    } else {
      stateChanges = this.updateState(activeCellIndex, visible);
    }
    this.active = activeCellIndex;
    this.visible = visible;
    const scrollBoundary =
      this.headers.length &&
      visibleCellIndexes.length &&
      visibleCellIndexes[visibleCellIndexes.length - 1] < this.headers[0].cellIndex
        ? "start"
        : null;
    return { headers: structural ? this.headers : null, stateChanges, scrollBoundary };
  }

  // Scrolling only affects headings entering and leaving the viewport. A
  // change of active cell can additionally mark both sets of ancestors.
  updateState(active, visible) {
    const affected = new Set();
    const changes = [];
    for (const cell of this.visible)
      if (!visible.has(cell)) for (const entry of this.byCell.get(cell) || []) affected.add(entry);
    for (const cell of visible)
      if (!this.visible.has(cell))
        for (const entry of this.byCell.get(cell) || []) affected.add(entry);

    let activePath;
    if (active !== this.active) {
      activePath = new Set();
      for (const entry of this.byCell.get(this.active) || [])
        for (let node = entry; node; node = node.parent) affected.add(node);
      for (const entry of this.byCell.get(active) || [])
        for (let node = entry; node; node = node.parent) {
          affected.add(node);
          activePath.add(node);
        }
    }

    for (const entry of affected) {
      const { item } = entry;
      const currentCount = Number(item.cellIndex === active);
      const stackCount = activePath ? Number(activePath.has(entry)) : item.stackCount;
      const visibility = Number(visible.has(item.cellIndex));
      if (
        item.currentCount !== currentCount ||
        item.stackCount !== stackCount ||
        item.visibility !== visibility
      ) {
        Object.assign(item, { currentCount, stackCount, visibility });
        const path = [];
        for (let node = entry; node; node = node.parent) path.push(node.index);
        changes.push({ path: path.reverse(), currentCount, stackCount, visibility });
      }
    }
    // Preserve the reverse postorder of the original tree walk. Ancestors
    // expand before descendants and later siblings precede earlier ones.
    return changes.sort(({ path: a }, { path: b }) => {
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) return b[i] - a[i];
      }
      return a.length - b.length;
    });
  }
}

function buildNavigationTree(headings, activeCellIndex, visibleCellIndexes, byCell) {
  const headers = [];
  const stack = [];
  let lastItem = null;
  const visibleCells = new Set(visibleCellIndexes);

  headings.forEach((heading, index) => {
    const current = heading.cellIndex === activeCellIndex;
    const item = {
      ...heading,
      children: [],
      startPoint: { row: index, column: 0 },
      endPoint: { row: index, column: 0 },
      lastRow: headings.length,
      currentCount: current ? 1 : 0,
      stackCount: current ? 1 : 0,
      visibility: visibleCells.has(heading.cellIndex) ? 1 : 0,
    };

    while (stack.length && stack.at(-1).item.level >= item.level) stack.pop();
    const parent = stack.at(-1);
    const siblings = parent?.item.children ?? headers;
    const entry = { item, index: siblings.length, parent };
    siblings.push(item);
    if (byCell) {
      if (!byCell.has(item.cellIndex)) byCell.set(item.cellIndex, []);
      byCell.get(item.cellIndex).push(entry);
    }
    if (current) for (const ancestor of stack) ancestor.item.stackCount = 1;
    stack.push(entry);
    if (lastItem) lastItem.lastRow = item.startPoint.row - 1;
    lastItem = item;
  });

  return headers;
}

module.exports = { NotebookNavigation, buildNavigationTree };
