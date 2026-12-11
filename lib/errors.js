// The one error type wl reports to people: a message and an exit code, never a stack.
export class WlError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'WlError';
    this.exitCode = exitCode;
  }
}
