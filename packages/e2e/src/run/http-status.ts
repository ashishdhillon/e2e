/** Whether an HTTP status is a success, 200 to 299: what `WebResponse.ok` holds and `toBeOK` passes on. */
export function isOkStatus(status: number): boolean {
  return status >= 200 && status <= 299;
}
