// Entry point: the shim speaks agent-fun/bars-replay/v1 on stdin/stdout, the strategy decides.
import { runBars } from './vendor/makefun-bars.ts';
import { strategy } from './strategy.ts';

// The angle: keep 40% of the cash dry so a trend core and a dip sleeve can fight over the same position.
await runBars({ onBatch: strategy });
