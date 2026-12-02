# Bugs found during the Rust port

Baseline: `42d545dd741ae1e29be2885df5d54f96c52f872e` (0.5.0).

The supplied archive reports reproducing these inherited bugs before fixing
them, after its parity checkpoint `b75008c`. This repository adopts those fixes
without taking the archive's version bump; Release Please owns the next version.

| ID  | Input                                                                  | Expected output                                                       | Original actual output                                               | Status                                         |
| --- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| B1  | Current owner sends a newer heartbeat; its PID is missing              | Reject heartbeat; durably remove that owner and schedule status clear | Returns `dead`, but keeps the owner and old status until maintenance | Fixed; rollback, retry and fencing tested      |
| B2  | Fresh heartbeat, matching PID, `disconnectedAt: 0`                     | `stale`                                                               | `live`; zero is treated as no disconnect                             | Fixed; zero-time disconnect and restart tested |
| B3  | Coordinator spawn emits asynchronous `ENOENT`                          | Pi stays running; later delivery can retry                            | Unhandled `error` event escapes both clients                         | Fixed; both clients recover on later delivery  |
| B4  | Status command ignores `SIGTERM`                                       | Return `timed-out` after the two-second deadline                      | Still pending at 2,504 ms; resolves only after external `SIGKILL`    | Fixed; hard kill and bounded completion tested |
| B5  | Three malformed lines followed by a valid lifecycle frame in one chunk | Close after line three; discard the remaining frame                   | Socket is destroyed, but the following valid frame is still accepted | Fixed; decoder and production I/O loop tested  |

- B1/B2: compared directly with the unchanged JavaScript lifecycle oracle.
- B3: the lifecycle and producer clients reproduced the escaping asynchronous error.
- B4: original `runCmux` and Rust both reproduced the unbounded wait; test cleanup killed the child.
- B5: original socket data loop and Rust parity decoder continue through the current chunk.
- Final lifecycle differential suite: 580 unchanged comparisons and 5 explicit
  original-bug-to-corrected-output checks; the JavaScript oracle remains unchanged.
- Lifecycle porting discrepancies were corrected before the checkpoint: Unicode
  tie ordering, in-flight shutdown persistence, reply bursts and incomplete UTF-8
  length accounting.

Producer updates are accepted and retained in coordinator memory, but not yet
displayed. These lifecycle fixes do not add producer display output.
