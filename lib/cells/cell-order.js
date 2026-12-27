// Build the final order and the old-to-new index map before publishing either.
// Each split can then remap its own selection without sorting the move again.
function markSelection(count, indices) {
  if (!indices?.length || indices.length > count) return null;
  const selected = new Uint8Array(count);
  for (const index of indices) {
    if (!Number.isInteger(index) || index < 0 || index >= count || selected[index]) return null;
    selected[index] = 1;
  }
  return selected;
}

function planCellMove(cells, indices, boundary) {
  if (!Number.isInteger(boundary) || boundary < 0 || boundary > cells.length) return null;
  const selected = markSelection(cells.length, indices);
  if (!selected) return null;

  // The drop boundary refers to the original document. Reserve a contiguous
  // gap there in the compacted order, then fill it in document order.
  let targetIndex = boundary;
  for (const index of indices) {
    if (index < boundary) targetIndex--;
  }
  const next = new Array(cells.length);
  const positions = new Uint32Array(cells.length);
  const ordered = [];
  let remaining = 0;
  for (let i = 0; i < cells.length; i++) {
    if (selected[i]) {
      positions[i] = targetIndex + ordered.length;
      ordered.push(i);
    } else {
      if (remaining === targetIndex) remaining += indices.length;
      positions[i] = remaining++;
    }
    next[positions[i]] = cells[i];
  }
  return { cells: next, indices: ordered, targetIndex, positions };
}

function planCellDeletion(cells, indices) {
  const selected = markSelection(cells.length, indices);
  if (!selected) return null;
  const next = [];
  const positions = new Int32Array(cells.length);
  const ordered = [];
  for (let i = 0; i < cells.length; i++) {
    if (selected[i]) {
      positions[i] = -1;
      ordered.push(i);
    } else {
      positions[i] = next.length;
      next.push(cells[i]);
    }
  }
  // Deleting every cell clears the first one and deselects it.
  if (next.length === 0) next.push(cells[0]);
  return { cells: next, indices: ordered.reverse(), positions };
}

module.exports = { planCellMove, planCellDeletion };
