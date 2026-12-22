const { appendFileSync } = require('node:fs');
const { MemoryStore } = require('../../src/store');

if (process.env.DETERMINISTIC === 'on') {
  const markers = process.env.SCHEDULE_LOG;
  const mark = (event) => { if (markers) appendFileSync(markers, `${event}\n`); };
  const getProduct = MemoryStore.prototype.getProduct;
  const gates = new WeakMap();

  // The test adds one lamp to each cart, so lamp reads 3 and 4 are the two checkouts.
  MemoryStore.prototype.getProduct = async function (sku) {
    const snapshot = await getProduct.call(this, sku);
    if (sku !== 'lamp') return snapshot;
    let gate = gates.get(this);
    if (!gate) {
      gate = { reads: 0, expired: false, timer: undefined, ...Promise.withResolvers() };
      gates.set(this, gate);
    }
    gate.reads += 1;
    if (gate.reads === 3) {
      mark('armed');
      gate.timer = setTimeout(() => {
        gate.expired = true;
        mark('deadline');
        gate.resolve();
      }, 200);
    } else if (gate.reads === 4) {
      if (gate.expired) mark('late');
      else {
        clearTimeout(gate.timer);
        mark('paired');
        gate.resolve();
      }
    } else return snapshot;
    await gate.promise;
    return snapshot;
  };
}
