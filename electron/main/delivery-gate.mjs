// Serializes operations that can invalidate a delivery preview.
export function createDeliveryGate() {
  let merge = false;
  let mutations = 0;
  function acquire(kind) {
    if (kind !== 'merge' && kind !== 'mutation') throw new Error('Unknown operation');
    if (merge || mutations) return null;
    if (kind === 'merge') merge = true;
    else mutations++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === 'merge') merge = false;
      else mutations--;
    };
  }
  return { acquire };
}
