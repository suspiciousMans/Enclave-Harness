// Entry for the analysis worker process when the engine runs under Node (tests, `npm run enclave`).
// The compiled engine starts itself with `__analyze` instead.
import { analysisWorkerMain } from "./analysis.js";
await analysisWorkerMain();
