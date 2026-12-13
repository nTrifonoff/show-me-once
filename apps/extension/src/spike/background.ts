// Service worker entry of the spike build only (vite.extension.config.ts, mode "spike"): the
// production worker plus the M0 spike page's handlers on the same gate.
import { spikeServices } from "../background.js";
import { registerSpikePage } from "./worker.js";

registerSpikePage(spikeServices);
