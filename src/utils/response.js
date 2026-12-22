/**
 * Every response to the frontend has the same shape:
 *   { status: boolean, message: string, data: object }
 */
export function sendResponse(res, httpStatus, status, message, data = {}) {
  return res.status(httpStatus).json({ status, message, data });
}
