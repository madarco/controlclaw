/**
 * How a page says whether it has read the agent box yet.
 *
 * A control-plane read is a round trip to the box over the internet, and a box that is asleep,
 * mid-update or behind a dropped connection does not answer at all — it waits out the caller's
 * timeout (12s for the channel and model reads, 15s for the update and tailnet ones). A server
 * render that waits for one holds the whole page back for that long, for data the client asks for
 * again seconds later anyway.
 *
 * So the pages render from the database and leave the live read `deferred`; the client asks the box
 * itself and swaps in `ok` or `unreachable`. Keeping the three apart is the point: "not asked yet"
 * is a spinner, "asked and got nothing" is a sentence and a Try again, and a single boolean cannot
 * tell you which one you are looking at.
 */
import type { BoxRead } from "@controlclaw/console-ui/lib/channel-states";

export type { BoxRead };

/**
 * Loader option. `readBox: false` answers from the database alone and reports `deferred`; the
 * default reads the box, which is what every RPC handler wants — it IS the client catching up.
 */
export type BoxReadOptions = { readBox?: boolean };
