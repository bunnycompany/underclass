/** One handler for raw readline Ctrl+C and process SIGINT. The second press
 * must never await the same uncooperative tool as the first one. */
export function createInterruptHandler(options: {
  isBusy(): boolean;
  abort(): Promise<unknown>;
  exit(): void;
  notify(message: string): void;
}): () => void {
  let abortPending = false;
  let exiting = false;
  return () => {
    if (exiting) return;
    if (abortPending || !options.isBusy()) {
      exiting = true;
      options.exit();
      return;
    }
    abortPending = true;
    options.notify("^C — cancelling turn; press Ctrl+C again to exit. Completed edits are kept.");
    void Promise.resolve().then(() => options.abort()).then(() => {
      abortPending = false;
    }, (error) => {
      options.notify(`Cancellation failed: ${error instanceof Error ? error.message : String(error)}; Ctrl+C again exits.`);
    });
  };
}
