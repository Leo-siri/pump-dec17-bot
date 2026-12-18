// Entrypoint: hand the sprint strategy to the vendored make.fun replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const strategy = new SprintStrategy();
await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
