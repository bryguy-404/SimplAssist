import { reportServerError, reportServerErrorResponse } from "./serverErrors.server";

/**
 * Wraps a route handler so staff hear about it when the handler crashes, or
 * when it keeps answering with a server error it handled itself.
 *
 * The handler's behaviour is unchanged: the same response is returned and the
 * same error is re-thrown.
 *
 *   export const POST = withErrorReporting("stripe-webhook", async (request) => { ... });
 */
export function withErrorReporting<Args extends unknown[], Result extends Response>(
  source: string,
  handler: (...args: Args) => Promise<Result> | Result
): (...args: Args) => Promise<Result> {
  return async (...args: Args): Promise<Result> => {
    const request = args[0] instanceof Request ? args[0] : null;
    const where = () => {
      if (!request) return {};
      let route: string | undefined;
      try {
        route = new URL(request.url).pathname;
      } catch {
        route = undefined;
      }
      return { route, method: request.method };
    };
    try {
      const response = await handler(...args);
      if (response.status >= 500) {
        reportServerErrorResponse({ source, status: response.status, ...where() });
      }
      return response;
    } catch (error) {
      reportServerError(error, { source, ...where() });
      throw error;
    }
  };
}
