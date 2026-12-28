import { normalizeOptions } from "./lib/config.js";
import { createStatusServer } from "./lib/status-server.js";

let activeServer = null;

/**
 * OpenCode-compatible entry required by Magpie so magpie.page.service can
 * proxy the local IQTest status board cleanly in both desktop and web modes.
 */
export default async function magpieIqtestService(_input, rawOptions) {
  const options = normalizeOptions(rawOptions);
  if (activeServer) {
    await activeServer.close();
    activeServer = null;
  }
  const instance = createStatusServer({ options });
  const res = await instance.start(options.boardPort);
  if (res.started || res.pending) {
    activeServer = instance;
  }
  return {};
}
