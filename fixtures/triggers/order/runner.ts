import { appendFileSync } from 'node:fs';
import { VitestTestRunner } from 'vitest/runners';
import type { RunnerTask, RunnerTestSuite } from 'vitest';

const predecessor = 'stores a selected product';
const selected = 'starts with no items';
const cartSuite = (suite?: RunnerTestSuite) => suite?.name === 'carts' && suite.file.filepath.endsWith('/src/cart.test.ts');

export default class CartRunner extends VitestTestRunner {
  private contaminated = false;

  override async onBeforeRunSuite(suite: RunnerTestSuite) {
    await super.onBeforeRunSuite(suite);
    if (cartSuite(suite)) {
      const rank = (task: RunnerTask) => task.name === predecessor ? 0 : task.name === selected ? 1 : 2;
      suite.tasks.sort((a, b) => rank(a) - rank(b));
    }
  }

  override onAfterRunTask(task: RunnerTask) {
    super.onAfterRunTask(task);
    if (cartSuite(task.suite) && task.name === predecessor && task.result?.state === 'pass') {
      this.contaminated = true;
    }
  }

  override async onBeforeRunTask(task: RunnerTask) {
    await super.onBeforeRunTask(task);
    const markers = process.env.TRIGGER_MARKERS;
    if (markers && this.contaminated && cartSuite(task.suite) && task.name === selected) {
      appendFileSync(markers, 'fired\n');
    }
  }
}
